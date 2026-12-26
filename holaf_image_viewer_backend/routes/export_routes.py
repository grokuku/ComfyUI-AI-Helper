# === Holaf Utilities - Image Viewer API Routes (Export) ===
import asyncio
import os
import json
import traceback
import uuid
import shutil
import subprocess

import aiofiles
from aiohttp import web
from PIL import Image 
import folder_paths # ComfyUI global

# Imports from sibling/parent modules
from .. import logic
from .. import edit_renderer
from .. import path_validation
from ... import holaf_utils


# ─────────────────────────────────────────────────────────────────────────────
# FORMATS D'EXPORT — PARITÉ STRICTE avec le dialogue d'export de l'UI
# ─────────────────────────────────────────────────────────────────────────────
# Source de vérité UI : js/image_viewer/image_viewer_actions.js
# (_showExportOptionsDialog) n'offre un format QUE pour les types présents dans
# la sélection — png/jpg/webp/tiff si une image, mp4/gif si une vidéo, wav/mp3 si
# un audio. La whitelist ci-dessous doit donc être l'UNION EXACTE de ces trois
# familles, chacune adossée à un producteur RÉEL :
#   * images → Pillow (éditions appliquées puis save) ;
#   * vidéo  → logic.transcode_video_with_edits (ffmpeg) ;
#   * audio  → copie si le format est déjà le bon, sinon ffmpeg
#              (libmp3lame pour mp3, PCM par défaut pour wav).
#
# BUG corrigé : 'wav' et 'mp3' manquaient dans cette whitelist alors que l'UI
# les proposait ET que le transcodage savait les produire → export_format=mp3
# (ou wav) rendait « 400 Invalid export format », rendant l'export audio
# impossible depuis l'interface. Verrouillé par
# tests/test_export_audio_formats.py (qui compare aussi cette liste aux radios
# réelles du dialogue, dans les deux sens).
#
# PHASE F — ALIGNEMENT AVEC L'EXPORT DU WEB (AI-Helper) : `webp` manquait ici
# alors que la route d'export du web le sert depuis toujours (et que Pillow sait
# l'écrire). Les deux hôtes exposent désormais la MÊME union d'images
# (png/jpg/webp/tiff) ; la cohérence inter-dépôts est épinglée par
# /projects/AI-Helper/backend/tests/test_export_format_parity_cross_host.py.
EXPORT_IMAGE_FORMATS = ('png', 'jpg', 'webp', 'tiff')
EXPORT_VIDEO_FORMATS = ('mp4', 'gif')
EXPORT_AUDIO_FORMATS = ('wav', 'mp3')
EXPORT_FORMATS = EXPORT_IMAGE_FORMATS + EXPORT_VIDEO_FORMATS + EXPORT_AUDIO_FORMATS

# Formats d'IMAGE qui refusent tout autre type de média au lieu de se replier.
#
# Règle : les formats HISTORIQUES (png/jpg/tiff) gardent leur repli documenté
# (une vidéo exportée « en png » produit un mp4, un audio un wav) — comportement
# verrouillé par tests/test_export_audio_formats.py. `webp`, ajouté en PHASE F,
# n'a JAMAIS été accepté sur une vidéo/un audio : lui donner silencieusement un
# mp4 serait un changement de contrat déguisé, donc un 400 explicite (même
# politique que le web, qui refuse tout format image sur ces types).
STRICT_IMAGE_FORMATS = ('webp',)

# ─────────────────────────────────────────────────────────────────────────────
# CODECS PILLOW — même philosophie que l'export du web (AI-Helper)
# ─────────────────────────────────────────────────────────────────────────────
# Un build de Pillow sans libwebp ne sait pas ÉCRIRE de WEBP : sans contrôle
# préalable, `save()` lèverait PAR ITEM et l'utilisateur recevrait un export
# « ok » avec des fichiers manquants noyés dans `errors`. On vérifie donc le
# codec UNE fois, avant la boucle, et on refuse la requête en 503 explicite :
# jamais de fichier tronqué, jamais de lot partiel inexpliqué.
# PNG n'a aucun codec optionnel (zlib est interne) ; TIFF s'appuie sur 'libtiff'
# (le nom de feature n'est PAS 'tiff' : features.check('tiff') est inconnu de
# Pillow et lèverait un UserWarning).
_PILLOW_CODEC_FEATURE = {'jpg': 'jpg', 'webp': 'webp', 'tiff': 'libtiff'}


def export_codec_available(export_format):
    """Le Pillow INSTALLÉ sait-il ÉCRIRE ``export_format`` ?

    Détection DYNAMIQUE (aucun cache), comme côté web : installer un Pillow
    compilé avec libwebp prend effet sans redémarrer ComfyUI. Un format sans
    codec optionnel (png) est toujours disponible.
    """
    feature = _PILLOW_CODEC_FEATURE.get(export_format)
    if feature is None:
        return True
    try:
        from PIL import features
        return bool(features.check(feature))
    except Exception:
        return False


def effective_export_format(export_format, file_ext_lower):
    """Extension RÉELLEMENT produite pour ce média (règle historique, unique).

    Vidéo → mp4/gif, sinon REPLI mp4 ; audio → wav/mp3, sinon REPLI wav ;
    image → le format demandé (Pillow). Les replis sont le comportement
    historique conservé tel quel : une vidéo exportée « en png » produit un mp4,
    un audio exporté « en png » produit un wav.

    ``webp`` ne PARTICIPE PAS à ces replis : il ne figure ni dans
    ``EXPORT_VIDEO_FORMATS`` ni dans ``EXPORT_AUDIO_FORMATS``, et
    ``export_format_mismatch`` refuse la requête (400) avant d'arriver ici —
    sans quoi une vidéo exportée « en webp » produirait un mp4 que l'utilisateur
    n'a pas demandé. Pour une IMAGE, il est rendu tel quel (Pillow écrit WEBP).
    """
    if file_ext_lower in logic.VIDEO_FORMATS:
        return export_format if export_format in EXPORT_VIDEO_FORMATS else 'mp4'
    if file_ext_lower in logic.AUDIO_FORMATS:
        return export_format if export_format in EXPORT_AUDIO_FORMATS else 'wav'
    return export_format


def export_format_mismatch(export_format, paths_canon):
    """Premier chemin dont le TYPE ne peut pas honorer ``export_format``.

    Retourne ``(chemin, type)`` du premier conflit — ``type`` valant 'image',
    'video' ou 'audio' — ou ``(None, None)`` si tout est cohérent.

    Deux familles de refus :

    * une IMAGE n'a AUCUN repli : demander mp4/gif/wav/mp3 sur une image ne
      produirait rien (Pillow lèverait par item) → refus explicite en amont ;
    * un format de ``STRICT_IMAGE_FORMATS`` (webp) sur une VIDÉO/un AUDIO →
      refus explicite : ce format n'a pas de repli et n'en a jamais eu (cf. la
      constante). Les formats historiques restent, eux, tolérants (repli
      mp4/wav documenté).
    """
    for path_canon in paths_canon or ():
        ext = os.path.splitext(str(path_canon))[1].lower()
        if ext in logic.VIDEO_FORMATS or ext in logic.AUDIO_FORMATS:
            if export_format in STRICT_IMAGE_FORMATS:
                kind = 'video' if ext in logic.VIDEO_FORMATS else 'audio'
                return str(path_canon), kind
            continue
        if export_format not in EXPORT_IMAGE_FORMATS:
            return str(path_canon), 'image'
    return None, None


# --- API Route Handlers ---
async def prepare_export_route(request: web.Request):
    try:
        data = await request.json()
        paths_canon = data.get("paths_canon", [])
        export_format = data.get("export_format", "png").lower()
        include_meta = data.get("include_meta", False)
        meta_method = data.get("meta_method", "embed")
        export_options = data.get("export_options", {})

        if not paths_canon:
            return web.json_response({"status": "error", "message": "No images selected for export."}, status=400)
        
        # Whitelist = union EXACTE des formats de l'UI (cf. tête de fichier).
        if export_format not in EXPORT_FORMATS:
            return web.json_response({"status": "error", "message": f"Invalid export format: {export_format}"}, status=400)

        # Cohérence format ↔ TYPE de média : une IMAGE n'a aucun repli possible,
        # donc un format audio/vidéo sur une image ne produirait aucun fichier.
        # (Vidéo/audio restent tolérants pour les formats historiques : leurs
        # replis mp4/wav existent ; un format STRICT, lui, est refusé.)
        mismatched_path, mismatched_kind = export_format_mismatch(export_format, paths_canon)
        if mismatched_path is not None:
            if mismatched_kind == 'image':
                message = (
                    f"Export format '{export_format}' is not compatible with the image file "
                    f"'{mismatched_path}' (image formats: {', '.join(EXPORT_IMAGE_FORMATS)})."
                )
            else:
                message = (
                    f"Export format '{export_format}' does not apply to the {mismatched_kind} file "
                    f"'{mismatched_path}' (image formats: {', '.join(EXPORT_IMAGE_FORMATS)})."
                )
            return web.json_response({"status": "error", "message": message}, status=400)

        # Codec réellement présent dans CE build Pillow ? (dégradation propre : un
        # déploiement sans libwebp rend un 503 explicite, pas un lot partiel.)
        # On ne vérifie que si la sélection contient au moins UNE image : une
        # vidéo/un audio ne passe jamais par Pillow (repli mp4/wav).
        has_image_path = False
        for path_canon in paths_canon:
            ext = os.path.splitext(str(path_canon))[1].lower()
            if ext not in logic.VIDEO_FORMATS and ext not in logic.AUDIO_FORMATS:
                has_image_path = True
                break
        if has_image_path and not export_codec_available(export_format):
            return web.json_response({
                "status": "error",
                "message": (
                    f"Export format '{export_format}' is not available on this Pillow build "
                    f"(codec '{_PILLOW_CODEC_FEATURE.get(export_format, export_format)}' missing). "
                    "No file was produced."
                ),
            }, status=503)

        export_id = str(uuid.uuid4())
        export_dir = os.path.join(holaf_utils.TEMP_EXPORT_DIR, export_id)
        os.makedirs(export_dir, exist_ok=True)
        
        output_dir = folder_paths.get_output_directory()
        manifest = []
        errors = []
        
        loop = asyncio.get_running_loop()

        for path_canon in paths_canon:
            try:
                source_abs_path = path_validation.validate_output_path(output_dir, path_canon)
            except ValueError as path_err:
                errors.append({"path": path_canon, "error": str(path_err)})
                continue

            if not os.path.isfile(source_abs_path):
                errors.append({"path": path_canon, "error": "File not found on disk."})
                continue
            
            # Robust filename extraction (independent of OS separators in path_canon)
            original_filename = os.path.basename(source_abs_path)
            
            # Subfolder structure relative to export dir
            subfolder_rel = os.path.dirname(path_canon.replace('/', os.sep))
            dest_subfolder_abs_path = os.path.join(export_dir, subfolder_rel)
            os.makedirs(dest_subfolder_abs_path, exist_ok=True)
            
            base_name, original_ext = os.path.splitext(original_filename)
            file_ext_lower = original_ext.lower()

            # ── VERSION ÉDITÉE miniPaint (PRIORITÉ 1) ───────────────────────
            # `edit/<base>_edited.<ext>` REMPLACE le fichier source de l'export
            # (le nom de sortie reste celui de l'ORIGINAL). Le sidecar `.edt`
            # est alors IGNORÉ : son rendu ne correspond plus au travail
            # enregistré. `edit_renderer.render_edits_pil` reste l'UNIQUE
            # renderer du `.edt` (épinglé par tests/test_edit_renderer_p1.py).
            edited_abs_path = logic.find_edited_edition_path(source_abs_path)
            image_source_abs_path = edited_abs_path or source_abs_path
            
            # --- DETECTION DU TYPE ---
            is_video = file_ext_lower in logic.VIDEO_FORMATS
            is_audio = file_ext_lower in logic.AUDIO_FORMATS
            
            # --- Format Override Logic (règle UNIQUE : effective_export_format) ---
            target_ext = effective_export_format(export_format, file_ext_lower)

            dest_filename = f"{base_name}.{target_ext}"
            dest_abs_path = os.path.join(dest_subfolder_abs_path, dest_filename)

            try:
                prompt_data, workflow_data = None, None
                
                # Metadata logic
                effective_meta_method = meta_method
                # Videos or non-PNG images often fall back to sidecar
                if include_meta and effective_meta_method == 'embed' and (is_video or export_format != 'png'):
                    effective_meta_method = 'sidecar'
                
                if include_meta:
                    metadata = await loop.run_in_executor(None, logic._extract_image_metadata_blocking, source_abs_path)
                    if metadata and not metadata.get("error"):
                        prompt_data = metadata.get("prompt")
                        workflow_data = metadata.get("workflow")
                
                # --- CHECK FOR EDITS ---
                edit_data = None

                # Construct paths relative to the source file location
                source_dir = os.path.dirname(source_abs_path)

                # New Structure: /path/to/image_folder/edit/image.edt
                edit_file_new = os.path.join(source_dir, "edit", f"{base_name}.edt")
                # Legacy Structure: /path/to/image_folder/image.edt
                edit_file_legacy = os.path.join(source_dir, f"{base_name}.edt")

                target_edit_path = None
                # Version éditée présente → le `.edt` n'est pas chargé.
                if edited_abs_path is None:
                    if os.path.isfile(edit_file_new): target_edit_path = edit_file_new
                    elif os.path.isfile(edit_file_legacy): target_edit_path = edit_file_legacy
                
                if target_edit_path and os.path.getsize(target_edit_path) > 0:
                    try:
                        with open(target_edit_path, 'r', encoding='utf-8') as f: 
                            edit_data = json.load(f)
                            # print(f"🔵 [Holaf-Export] Found edits for {original_filename}")
                    except Exception as e:
                        print(f"🟡 [Holaf-Export] Warning: Could not read edit file {target_edit_path}: {e}")
                        errors.append({"path": path_canon, "error": f"Failed to load edits: {e}"})

                # --- EXPORT PROCESSING ---
                if is_video:
                    # Video Export (Transcoding)
                    edit_summary = "no edits" if not edit_data else f"{len(edit_data.get('controls', []))} controls"
                    print(f"🔵 [Holaf-Export] Video: {original_filename} | edits={edit_summary} | format={target_ext} | options={export_options}")
                    await loop.run_in_executor(
                        None, 
                        logic.transcode_video_with_edits, 
                        source_abs_path, 
                        dest_abs_path, 
                        edit_data if edit_data else {},
                        target_ext,
                        export_options  # Pass quality settings (CRF, preset, gif_fps)
                    )
                elif is_audio:
                    # Audio Export (Copy or Transcode)
                    if file_ext_lower == f'.{target_ext}':
                        # Same format: simple copy
                        shutil.copy2(source_abs_path, dest_abs_path)
                    else:
                        # Transcode via ffmpeg
                        ffmpeg = logic.get_ffmpeg_path()
                        if not ffmpeg:
                            raise RuntimeError("ffmpeg not found, cannot transcode audio.")
                        cmd = [ffmpeg, '-y', '-i', source_abs_path]
                        if target_ext == 'mp3':
                            bitrate = export_options.get('mp3_bitrate', 192)
                            cmd.extend(['-codec:a', 'libmp3lame', '-b:a', f'{bitrate}k'])
                        # WAV: default PCM, no extra args needed
                        cmd.append(dest_abs_path)
                        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                        stdout, stderr = proc.communicate(timeout=60)
                        if proc.returncode != 0:
                            raise RuntimeError(f"FFmpeg audio transcode failed: {stderr.decode('utf-8')}")
                else:
                    # Image Export (Pillow)
                    # Source = version éditée si elle existe, sinon l'original.
                    with Image.open(image_source_abs_path) as img:
                        img_to_save = img.copy()
                        if edit_data:
                            # Rendu par la brique (renderer unique) : même
                            # adaptateur que la vignette (edit_renderer).
                            img_to_save = edit_renderer.render_edits_pil(
                                img_to_save, edit_data,
                                logic._load_edit_mask(edit_data, source_abs_path),
                            )
                        save_params = {}

                        if export_format == 'png' and include_meta and effective_meta_method == 'embed':
                            png_info = logic.PngImagePlugin.PngInfo()
                            if prompt_data: png_info.add_text("prompt", json.dumps(prompt_data))
                            if workflow_data: png_info.add_text("workflow", json.dumps(workflow_data))
                            if png_info.chunks: save_params['pnginfo'] = png_info
                        
                        if export_format == 'jpg':
                            if img_to_save.mode in ['RGBA', 'P', 'LA']: img_to_save = img_to_save.convert('RGB')
                            save_params['quality'] = export_options.get('jpg_quality', 95)
                        elif export_format == 'webp':
                            # WEBP : format AVEC PERTE, comme JPEG → même réglage
                            # de qualité, exposé par le dialogue d'export (clé
                            # `jpg_quality` partagée par les deux formats à
                            # perte ; `quality` est le nom Pillow). Pillow n'écrit
                            # du WEBP qu'en RGB/RGBA : les modes à palette ou à
                            # alpha isolé (P, LA) sont convertis sans perte.
                            if img_to_save.mode not in ('RGB', 'RGBA'):
                                has_alpha = 'A' in img_to_save.getbands()
                                img_to_save = img_to_save.convert('RGBA' if has_alpha else 'RGB')
                            save_params['quality'] = export_options.get('jpg_quality', 95)
                        elif export_format == 'tiff':
                            save_params['compression'] = 'tiff_lzw'

                        img_to_save.save(dest_abs_path, format='JPEG' if export_format == 'jpg' else export_format.upper(), **save_params)
                
                # --- MANIFEST ---
                # Use forward slashes for manifest paths (web compatibility)
                rel_path = os.path.join(subfolder_rel, dest_filename).replace(os.sep, '/')
                manifest.append({'path': rel_path, 'size': os.path.getsize(dest_abs_path)})
                
                # Sidecar Metadata
                if include_meta and effective_meta_method == 'sidecar':
                    if prompt_data:
                        txt_path = os.path.join(dest_subfolder_abs_path, f"{base_name}.txt")
                        async with aiofiles.open(txt_path, 'w', encoding='utf-8') as f: await f.write(prompt_data)
                        txt_rel_path = os.path.join(subfolder_rel, f"{base_name}.txt").replace(os.sep, '/')
                        manifest.append({'path': txt_rel_path, 'size': os.path.getsize(txt_path)})
                    if workflow_data:
                        json_path = os.path.join(dest_subfolder_abs_path, f"{base_name}.json")
                        async with aiofiles.open(json_path, 'w', encoding='utf-8') as f: await f.write(json.dumps(workflow_data, indent=2))
                        json_rel_path = os.path.join(subfolder_rel, f"{base_name}.json").replace(os.sep, '/')
                        manifest.append({'path': json_rel_path, 'size': os.path.getsize(json_path)})
                
            except Exception as e:
                errors.append({"path": path_canon, "error": f"Failed to process: {str(e)}"})
                traceback.print_exc()

        manifest_path = os.path.join(export_dir, 'manifest.json')
        with open(manifest_path, 'w', encoding='utf-8') as f: json.dump(manifest, f)
        
        return web.json_response({ "status": "ok", "export_id": export_id, "errors": errors })
    except Exception as e:
        traceback.print_exc()
        return web.json_response({"status": "error", "message": str(e)}, status=500)

async def download_export_chunk_route(request: web.Request):
    try:
        export_id = holaf_utils.sanitize_upload_id(request.query.get("export_id"))
        file_path_rel = request.query.get("file_path")

        if not export_id or not file_path_rel:
            return web.Response(status=400, text="Missing parameters.")

        # Validate client-controlled chunk parameters (bounds + type safety)
        try:
            chunk_index = int(request.query.get("chunk_index"))
            chunk_size = int(request.query.get("chunk_size"))
        except (TypeError, ValueError):
            return web.Response(status=400, text="Invalid chunk parameters.")
        if chunk_index < 0:
            return web.Response(status=400, text="Invalid chunk_index.")
        if chunk_size <= 0 or chunk_size > 64 * 1024 * 1024:
            return web.Response(status=400, text="Invalid chunk_size.")

        # Robust containment check (realpath + commonpath, aligned with path_validation.py)
        base_export_dir = os.path.realpath(holaf_utils.TEMP_EXPORT_DIR)
        target_file_abs = os.path.realpath(os.path.join(base_export_dir, export_id, file_path_rel))

        try:
            common = os.path.commonpath([target_file_abs, base_export_dir])
        except ValueError:
            return web.Response(status=403, text="Access forbidden.")
        if common != base_export_dir:
            return web.Response(status=403, text="Access forbidden.")
        if not os.path.isfile(target_file_abs):
            return web.Response(status=404, text="Export file not found.")

        offset = chunk_index * chunk_size
        chunk_data = await holaf_utils.read_file_chunk(target_file_abs, offset, chunk_size)
        if chunk_data is None: raise IOError("File could not be read.")
        return web.Response(body=chunk_data, content_type='application/octet-stream')

    except Exception as e:
        print(f"🔴 [IV-Export] Error downloading chunk: {e}"); traceback.print_exc()
        return web.Response(status=500, text=str(e))
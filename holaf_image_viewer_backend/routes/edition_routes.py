# === Holaf Utilities - Image Viewer API Routes (Version éditée miniPaint) ===
"""Routes de la VERSION ÉDITÉE par l'outil externe (miniPaint 5.0.1).

POURQUOI CE FICHIER SÉPARÉ (et pas ``edit_routes.py``) : ``edit_routes.py``
porte l'ancien éditeur à sidecar ``.edt`` (vidéo + effets CSS). Ses routes
restent EN SERVICE (vidéo, ``.edt`` hérités) et ``tests/test_thumbnail_invalidation.py``
lit sa SOURCE (il exige la chaîne ``logic.thumb_hash_for_path(safe_path)``) :
on n'y touche pas. La version éditée miniPaint a son propre fichier, son propre
stockage et son propre contrat.

CE QUE FAIT LA VERSION ÉDITÉE (contrat, miroir du site web AI-Helper
``backend/routes/media.py`` — routes ``/edition`` et ``/project``) :

  * ``POST   /holaf/images/edition`` → enregistre l'image rendue par l'outil
    dans ``edit/<base>_edited.<ext>`` À CÔTÉ du média (le dossier ``edit/``
    déjà réservé aux sidecars), ÉCRITURE ATOMIQUE (fichier temporaire du même
    dossier + ``os.replace``). Le projet à calques éventuel (part ``project``)
    va dans ``edit/<base>_project.json`` ; ABSENT sur une ré-édition → l'ancien
    projet est EFFACÉ (il ne correspondrait plus au rendu). La base passe à
    ``has_edition = 1``, ``edit_rev = edit_rev + 1``, ``thumbnail_status = 0``,
    ``thumbnail_priority_score = 2000`` et la vignette est régénérée tout de
    suite (comme ``save_edits_route``).
  * ``DELETE /holaf/images/edition`` → « Réinitialiser les modifications » :
    supprime ``edit/<base>_edited.<ext>`` ET ``edit/<base>_project.json``,
    remet ``has_edition = 0``, ``edit_rev = edit_rev + 1`` et régénère la
    vignette (elle repasse alors au rendu ``.edt`` s'il existe, sinon à
    l'original).
  * ``GET    /holaf/images/project`` → sert le projet à calques JSON
    (``no-store``), 404 s'il n'y en a pas.

L'ORIGINAL N'EST JAMAIS ÉCRASÉ : ni son fichier, ni sa taille, ni son mtime ne
bougent. Il reste servi par ``GET /holaf/images/full`` dès qu'aucune version
éditée n'existe, et « Réinitialiser » y revient complètement.

ORDRE DE PRIORITÉ D'AFFICHAGE (vignette, ``/full``, export) :
    version éditée  >  rendu du sidecar ``.edt``  >  original
"""

import json
import os
import time
import traceback

from aiohttp import web
import folder_paths  # ComfyUI global

from ... import holaf_database
from ... import holaf_utils
from .. import logic
from .. import path_validation

#: Plafond de l'image éditée reçue (miroir du plafond serveur web : 2 Gio,
#: borne basse ici car la route charge l'image en mémoire pour la valider).
EDITION_MAX_BYTES = 512 * 1024 * 1024

#: Plafond du PROJET À CALQUES (miroir de ``AIH_EDITION_PROJECT_MAX`` : 64 Mio).
EDITION_PROJECT_MAX_BYTES = 64 * 1024 * 1024

#: Extensions acceptées pour la version éditée → type MIME (Pillow lit les 3).
EDITION_EXT_BY_MIME = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
}

#: Extensions normalisées acceptées (``.jpeg`` → ``.jpg``).
EDITION_EXTS = (".png", ".jpg", ".webp")


def _edition_error(message, code, status=400):
    """Réponse d'erreur JSON homogène (message lisible + code stable)."""
    return web.json_response({"status": "error", "error": message, "code": code}, status=status)


def _normalize_ext(ext):
    """Normalise une extension (``.JPEG`` → ``.jpg``) ; ``''`` si non reconnue."""
    ext = str(ext or "").strip().lower()
    if not ext:
        return ""
    if not ext.startswith("."):
        ext = "." + ext
    if ext == ".jpeg":
        ext = ".jpg"
    return ext if ext in EDITION_EXTS else ""


def _resolve_ext(ext_field, filename, mime):
    """Extension retenue : champ ``ext`` → nom de fichier → type MIME."""
    for candidate in (ext_field, os.path.splitext(filename or "")[1]):
        ext = _normalize_ext(candidate)
        if ext:
            return ext
    return EDITION_EXT_BY_MIME.get(str(mime or "").lower(), "")


def _resolve_target(output_dir, path_canon):
    """Valide ``path_canon`` et rend ``(safe_path, abs_path)`` ; lève ValueError.

    Mêmes gardes que les autres routes média : refus EXPLICITE de la traversée
    AVANT assainissement (``sanitize_path_canon`` supprimerait ``..`` au lieu dele
    refuser), puis confinement ``realpath``/``commonpath`` sous ``output_dir``.
    """
    if not path_canon:
        raise ValueError("'path_canon' is required")
    path_validation.validate_output_path(output_dir, path_canon)
    safe_path = holaf_utils.sanitize_path_canon(path_canon)
    if safe_path != path_canon:
        raise ValueError("Invalid path specified")
    abs_path = path_validation.validate_output_path(output_dir, safe_path)
    return safe_path, abs_path


def _atomic_write(abs_target, data):
    """Écrit ``data`` (bytes) dans ``abs_target`` ATOMIQUEMENT.

    Un fichier temporaire du MÊME dossier reçoit les octets, puis ``os.replace``
    (atomique sur un même système de fichiers) le met en place : une coupure
    ou une erreur d'écriture ne laisse JAMAIS un ``_edited`` tronqué servi par
    la vignette ou ``/full``. Le temporaire est toujours nettoyé en cas d'échec.
    """
    directory = os.path.dirname(abs_target)
    os.makedirs(directory, exist_ok=True)
    tmp_path = f"{abs_target}.tmp.{os.getpid()}.{time.time_ns()}"
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(data)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass  # fsync indisponible (certains FS réseau) : l'écriture reste valide
        os.replace(tmp_path, abs_target)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise


async def _read_part(part, max_bytes):
    """Lit une part multipart en respectant un plafond ; lève ``ValueError``."""
    chunks = []
    total = 0
    while True:
        buf = await part.read_chunk(262144)
        if not buf:
            break
        total += len(buf)
        if total > max_bytes:
            raise ValueError("too_large")
        chunks.append(buf)
    return b"".join(chunks)


async def _regenerate_thumbnail(safe_path, original_abs_path, edit_data=None):
    """Régénère la vignette du média (synchrone, comme ``save_edits_route``).

    Échec NON fatal : la vignette sera reprise par le worker (statut remis à 0
    par l'appelant).
    """
    import asyncio

    path_hash = logic.thumb_hash_for_path(safe_path)
    thumb_path_abs = os.path.join(holaf_utils.THUMBNAIL_CACHE_DIR, f"{path_hash}.jpg")
    try:
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(
            None,
            logic._create_thumbnail_blocking,
            original_abs_path,
            thumb_path_abs,
            safe_path,
            edit_data,
        )
    except Exception as e_thumb:  # pragma: no cover - défense
        print(f"🟡 [Holaf-Edition] Thumbnail regeneration failed (non-fatal): {e_thumb}")


async def save_edition_route(request: web.Request):
    """``POST /holaf/images/edition`` — enregistre la VERSION ÉDITÉE (miniPaint).

    Corps ``multipart/form-data`` :

      * ``path_canon`` (formulaire ou query) : le média visé (OBLIGATOIRE) ;
      * ``data`` (fichier image, OBLIGATOIRE) : le rendu de l'outil ;
      * ``ext`` (optionnel) : ``.png`` | ``.jpg`` | ``.webp`` — à défaut, déduite
        du nom du fichier envoyé puis du type MIME ;
      * ``project`` (fichier JSON, OPTIONNEL) : projet à calques miniPaint
        (``miniPaint.export({type:'JSON'})``) ; ABSENT → l'ancien projet est
        effacé.

    Réponse 200 : ``{"status": "ok", "has_edition": 1, "edit_rev": <n>,
    "edited": true, "project": <bool>}``.
    """
    conn = None
    current_exception = None
    try:
        output_dir = folder_paths.get_output_directory()
        try:
            reader = await request.multipart()
        except Exception:
            return _edition_error(
                "Requête multipart attendue (image + champs)", "edition_bad_request"
            )

        path_canon = request.query.get("path_canon")
        data_bytes = None
        ext_field = ""
        project_bytes = None
        data_name = ""
        data_mime = ""

        while True:
            part = await reader.next()
            if part is None:
                break
            name = part.name or ""
            if name == "data":
                data_name = part.filename or ""
                data_mime = part.headers.get("Content-Type", "")
                try:
                    data_bytes = await _read_part(part, EDITION_MAX_BYTES)
                except ValueError:
                    return _edition_error(
                        "Image trop volumineuse pour la version éditée",
                        "edition_too_large",
                        413,
                    )
            elif name == "project":
                try:
                    project_bytes = await _read_part(part, EDITION_PROJECT_MAX_BYTES)
                except ValueError:
                    return _edition_error(
                        "Projet à calques trop volumineux",
                        "edition_project_too_large",
                        413,
                    )
            elif name == "path_canon":
                path_canon = (await part.text()).strip() or path_canon
            elif name == "ext":
                ext_field = (await part.text()).strip()
            else:
                # Part inconnue : vidée pour ne pas bloquer le parseur.
                try:
                    await _read_part(part, 1024 * 1024)
                except ValueError:
                    pass

        if not path_canon:
            return _edition_error("'path_canon' est requis", "edition_bad_request")
        if data_bytes is None:
            return _edition_error(
                "Fichier image requis (champ 'data')", "edition_missing_file"
            )
        if not data_bytes:
            return _edition_error("Image vide : rien à enregistrer", "edition_missing_file")

        try:
            safe_path, original_abs_path = _resolve_target(output_dir, path_canon)
        except ValueError as path_err:
            return _edition_error(str(path_err), "edition_forbidden_path", 403)

        if not os.path.isfile(original_abs_path):
            return _edition_error("Original image not found", "edition_original_missing", 404)

        ext = _resolve_ext(ext_field, data_name, data_mime)
        if not ext:
            return _edition_error(
                "Extension invalide pour la version éditée (attendu : .png, .jpg ou .webp)",
                "edition_ext_invalid",
            )

        # ── Intégrité de l'image AVANT toute écriture (garde Pillow) ────────
        try:
            from PIL import Image
            from io import BytesIO

            with Image.open(BytesIO(data_bytes)) as probe:
                probe.load()
                if probe.width <= 0 or probe.height <= 0:
                    raise ValueError("dimensions invalides")
        except Exception:
            return _edition_error(
                "Le fichier envoyé n'est pas une image lisible", "edition_invalid_image"
            )

        # ── Projet à calques : validé AVANT d'écrire (un projet illisible est
        #    refusé sans avoir touché à la version éditée existante) ─────────
        project_doc = None
        if project_bytes:
            try:
                project_doc = json.loads(project_bytes.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                project_doc = None
            if not isinstance(project_doc, dict) or not isinstance(project_doc.get("layers"), list):
                return _edition_error(
                    "Le fichier « project » n'est pas un projet à calques miniPaint "
                    "lisible (JSON avec un tableau « layers »)",
                    "edition_project_invalid",
                )

        # ── Écritures ATOMIQUES (jamais l'original, jamais un fichier tronqué) ──
        edited_abs_path = logic.get_edited_edition_path(original_abs_path, ext)
        try:
            _atomic_write(edited_abs_path, data_bytes)
        except Exception as e_write:
            print(f"🔴 [Holaf-Edition] Écriture de la version éditée impossible: {e_write}")
            return _edition_error(
                "Écriture de la version éditée impossible", "edition_storage_failed", 500
            )

        # Ancienne version d'une AUTRE extension (ex. `_edited.png` puis
        # `_edited.jpg`) : son fichier deviendrait orphelin → on l'efface.
        for other_ext in logic.EDITED_EDITION_EXTS:
            other = logic.get_edited_edition_path(original_abs_path, other_ext)
            if other != edited_abs_path and os.path.isfile(other):
                try:
                    os.remove(other)
                except OSError:
                    pass

        project_abs_path = logic.get_edition_project_path(original_abs_path)
        if project_doc is not None:
            try:
                _atomic_write(project_abs_path, project_bytes)
            except Exception as e_proj:
                print(f"🔴 [Holaf-Edition] Écriture du projet à calques impossible: {e_proj}")
                return _edition_error(
                    "Écriture du projet à calques impossible", "edition_storage_failed", 500
                )
        elif os.path.isfile(project_abs_path):
            # Ré-édition SANS projet : l'ancien ne correspond plus au rendu.
            try:
                os.remove(project_abs_path)
            except OSError:
                pass

        # ── Base : has_edition = 1, edit_rev + 1, vignette à refaire ───────
        new_rev = 0
        try:
            conn = holaf_database.get_db_connection()
            cursor = conn.cursor()
            cursor.execute(
                """
                UPDATE images
                SET has_edition = 1,
                    edit_rev = edit_rev + 1,
                    last_synced_at = ?,
                    thumbnail_status = 0,
                    thumbnail_priority_score = 2000
                WHERE path_canon = ?
                """,
                (time.time(), safe_path),
            )
            cursor.execute("SELECT edit_rev FROM images WHERE path_canon = ?", (safe_path,))
            row = cursor.fetchone()
            if row:
                new_rev = int(row[0] or 0)
            conn.commit()
            holaf_database.close_db_connection()
            conn = None
        except Exception as e_db:
            current_exception = e_db
            print(f"🔴 [Holaf-Edition] Mise à jour de la base impossible: {e_db}")
            return _edition_error(
                "Enregistrement de la version éditée impossible", "edition_storage_failed", 500
            )

        # ── Vignette tout de suite (le worker reprendra sinon) ──────────────
        await _regenerate_thumbnail(safe_path, original_abs_path)

        return web.json_response(
            {
                "status": "ok",
                "message": "Edited version saved",
                "has_edition": 1,
                "edit_rev": new_rev,
                "edited": True,
                "project": project_doc is not None,
            }
        )

    except Exception as e:
        current_exception = e
        traceback.print_exc()
        return _edition_error(str(e), "edition_storage_failed", 500)
    finally:
        if conn:
            holaf_database.close_db_connection(exception=current_exception)


async def delete_edition_route(request: web.Request):
    """``DELETE /holaf/images/edition`` — retour à l'ORIGINAL.

    Supprime ``edit/<base>_edited.<ext>`` ET ``edit/<base>_project.json``,
    remet ``has_edition = 0``, ``edit_rev = edit_rev + 1`` et régénère la
    vignette (rendu ``.edt`` s'il reste un sidecar, sinon original).

    404 ``edition_absent`` s'il n'y a aucune version éditée à supprimer.
    """
    conn = None
    current_exception = None
    try:
        try:
            data = await request.json()
        except Exception:
            data = {}
        path_canon = (data or {}).get("path_canon") or request.query.get("path_canon")
        if not path_canon:
            return _edition_error("'path_canon' is required", "edition_bad_request")

        output_dir = folder_paths.get_output_directory()
        try:
            safe_path, original_abs_path = _resolve_target(output_dir, path_canon)
        except ValueError as path_err:
            return _edition_error(str(path_err), "edition_forbidden_path", 403)

        edited_abs_path = logic.find_edited_edition_path(original_abs_path)
        project_abs_path = logic.get_edition_project_path(original_abs_path)
        has_project_file = os.path.isfile(project_abs_path)

        if edited_abs_path is None and not has_project_file:
            return _edition_error(
                "Aucune version éditée à supprimer", "edition_absent", 404
            )

        removed = False
        for ext in logic.EDITED_EDITION_EXTS:
            candidate = logic.get_edited_edition_path(original_abs_path, ext)
            if os.path.isfile(candidate):
                try:
                    os.remove(candidate)
                    removed = True
                except OSError as e_rm:
                    return _edition_error(
                        f"Suppression de la version éditée impossible: {e_rm}",
                        "edition_storage_failed",
                        500,
                    )
        if has_project_file:
            try:
                os.remove(project_abs_path)
            except OSError:
                pass

        new_rev = 0
        try:
            conn = holaf_database.get_db_connection()
            cursor = conn.cursor()
            cursor.execute(
                """
                UPDATE images
                SET has_edition = 0,
                    edit_rev = edit_rev + 1,
                    last_synced_at = ?,
                    thumbnail_status = 0,
                    thumbnail_priority_score = 2000
                WHERE path_canon = ?
                """,
                (time.time(), safe_path),
            )
            cursor.execute("SELECT edit_rev FROM images WHERE path_canon = ?", (safe_path,))
            row = cursor.fetchone()
            if row:
                new_rev = int(row[0] or 0)
            conn.commit()
            holaf_database.close_db_connection()
            conn = None
        except Exception as e_db:
            current_exception = e_db
            print(f"🔴 [Holaf-Edition] Mise à jour de la base impossible: {e_db}")
            return _edition_error(
                "Suppression de la version éditée impossible", "edition_storage_failed", 500
            )

        await _regenerate_thumbnail(safe_path, original_abs_path)

        return web.json_response(
            {
                "status": "ok",
                "message": "Edited version removed",
                "has_edition": 0,
                "edit_rev": new_rev,
                "removed": bool(removed),
            }
        )

    except Exception as e:
        current_exception = e
        traceback.print_exc()
        return _edition_error(str(e), "edition_storage_failed", 500)
    finally:
        if conn:
            holaf_database.close_db_connection(exception=current_exception)


async def get_edition_project_route(request: web.Request):
    """``GET /holaf/images/project`` — sert le PROJET À CALQUES miniPaint.

    Réponses :

      * 200 → le JSON, ``Content-Type: application/json``, ``Cache-Control: no-store`` ;
      * 404 ``project_absent`` → aucune version éditée, ou une édition sans projet ;
      * 403 → chemin refusé.
    """
    try:
        path_canon = request.query.get("path_canon")
        output_dir = folder_paths.get_output_directory()
        try:
            _safe_path, original_abs_path = _resolve_target(output_dir, path_canon)
        except ValueError as path_err:
            return _edition_error(str(path_err), "edition_forbidden_path", 403)

        project_abs_path = logic.get_edition_project_path(original_abs_path)
        if not os.path.isfile(project_abs_path):
            return _edition_error(
                "Aucun projet à calques n'est enregistré pour ce média.",
                "project_absent",
                404,
            )
        try:
            with open(project_abs_path, "r", encoding="utf-8") as fh:
                doc = json.load(fh)
        except (OSError, ValueError, UnicodeDecodeError) as e_read:
            return _edition_error(
                f"Projet à calques illisible: {e_read}", "project_unavailable", 503
            )
        return web.json_response(
            doc, headers={"Cache-Control": "no-store"}, content_type="application/json"
        )
    except Exception as e:
        traceback.print_exc()
        return _edition_error(str(e), "project_unavailable", 500)

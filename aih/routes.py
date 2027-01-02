# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""routes.py — Routes HTTP AIH du pack fusionné (Phase 2 chantier C).

Ce module porte les ~35 routes inline qui vivaient dans le ``__init__.py``
racine d'AI-Helper (refactorées conformément au PLAN_FUSION.md §3.5 :
suppression du chargement exotique via sys.modules pré-enregistrés,
imports standardisés, préfixes ``/aih/*`` et ``/api/aih/*`` conservés).

Architecture
------------
Un unique point d'entrée : ``register(server_routes)``,
appelé UNE seule fois par le ``__init__.py`` racine de l'extension, juste
après le bootstrap du sous-package ``aih/`` (qui a ajouté la racine du pack
au ``sys.path``, rendant les imports absolus ``from aih import X`` valides).

- ``server_routes`` : l'objet ``server.PromptServer.instance.routes`` (table
  de décorateurs aiohttp) — le même que celui utilisé par toutes les routes
  ``/holaf/*`` d'Utils.

AUCUNE authentification applicative : le pack n'expose ni mot de passe, ni
cookie de session, ni garde de route. L'accès aux routes sensibles (shell,
update, credentials…) est filtré EN AMONT par le reverse-proxy (Caddy
``basic_auth`` ou forward-auth Authentik) placé devant ComfyUI. ⚠️ Ne JAMAIS
exposer le port 8188 directement, sinon cette protection est contournée.

Les groupes sont enregistrés indépendamment : l'échec d'un groupe est
journalisé mais ne prive pas les autres (robustesse héritée de la source).

Groupes (ordre historique des commits du chantier C) :
  1. ``credentials`` : GET/POST /aih/credentials, GET/POST
     /aih/elements/presets, POST /aih/elements/presets/delete,
     GET/POST /aih/openai/keys — chemins de données inchangés
     (``user/default/aih/``).
  2. ``update``      : POST /aih/update — git fetch + reset --hard
     FETCH_HEAD (stratégie d'origine conservée), renvoie ``{updated: bool}``.
     PAS d'auto-restart : le redémarrage post-update est délégué à
     l'endpoint Utils existant POST /holaf/utilities/restart (le frontend
     proposera le redémarrage quand ``updated`` est vrai). L'ancienne route
     POST /aih/restart n'est PAS recréée : le bouton Restart autonome du
     frontend appelle directement /holaf/utilities/restart.
  3. ``blobby``      : POST /aih/blobby/save + GET /aih/blobby/load
     (paramètres du companion, fichier user/default/aih/blobby.json),
     POST /aih/blobby/exec (shell local) et POST /aih/blobby/download
     (récupération d'un fichier http(s) DANS le process du pack, politique
     anti-SSRF et plafonds dans ``aih/web_fetch.py``) — aucun mot de passe
     applicatif : la protection vient du reverse-proxy devant ComfyUI, avec un
     plafond de 15 s sur l'exécution shell et deux barrières produit
     fail-closed (``blobbyShellAccess``, ``blobbyWebDownload``).
  4. ``models``      : /api/aih/models/* (liste locale/distante, check PAR LOT
     d'existence avant upload, upload et download SFTP chunked via paramiko,
     fingerprint head/tail, progression) portés fidèlement depuis l'ancien
     monorepo AI-Helper → ``aih/model_manager.py`` ; /api/aih/custom-nodes*
     depuis l'ancien manager custom-nodes du monorepo →
     ``aih/custom_nodes_manager.py`` (SANS l'auto ``pip install`` post-clone,
     interdit — cf. §3.3).
  5. ``local``       : GET /aih/local/status, /aih/local/api/* (miroirs du
     store SQLite, sync/outbox/conflicts/retry, recherche sémantique,
     embeddings, music3), service statique du frontend site (copié dans
     ``<pack>/aih_frontend/``) sous /aih/local/, et démarrage du moteur de
     synchronisation daemon (comportement d'origine du mode local).
  6. ``minipaint``   : GET /minipaint (302 → /minipaint/), GET /minipaint/
     (index.html du vendor, no-cache) et GET /minipaint/{filename:.*} (fichiers
     du vendor en streaming, confinement realpath, Cache-Control immutable) —
     éditeur miniPaint 5.0.1 servi SAME-ORIGIN depuis ``<pack>/minipaint_vendor/``
     → ``aih/minipaint_routes.py``.
  7. ``node-image``  : GET /aih/node-image/size, GET /aih/node-image/{name},
     POST /aih/node-image, DELETE /aih/node-image/{name} — images de la node
     autonome « AIH Image Canvas » (aucun lien avec la galerie), logique dans
     ``aih/node_image.py``.
  8. ``phone-draw``  : POST /aih/draw-session, GET/DELETE
     /aih/draw-session/{token}, POST /aih/draw/{token} (envoi du PNG),
     POST /aih/draw/{token}/connect, GET /aih/draw/{token}/image — panneau
     « Dessiner sur le téléphone » de la node ``AIHImageCanvas`` (session
     éphémère à jeton, registre dans ``aih/phone_draw.py``, consommée par
     l'APPLICATION native de dessin : il n'y a AUCUNE page web de dessin dans
     le pack). Le TUNNEL INVERSE (``aih/draw_tunnel.py`` : long-poll sortant
     vers AI-Helper) est PERMANENT : il démarre avec le pack
     (``start_draw_tunnel_if_available``) et ne dépend plus des sessions —
     ``POST /aih/draw-session`` ne fait que le RÉVEILLER et
     ``DELETE /aih/draw-session/{token}`` ne l'arrête plus ;
     GET /aih/draw-session/{token} reste une SONDE sans effet de bord.
  9. ``draw-config`` : GET /aih/draw-config → ``{base_url}`` — base du QR de la
     même node : l'URL du serveur AI-Helper déjà configurée pour la source
     « Serveur » de la galerie (``credentials.json``, ``server_url``), pour que
     le QR pointe sur le RELAIS AI-Helper (``{base_url}/api/comfy/draw/{jeton}``)
     au lieu de l'origine de ComfyUI ; vide → le front garde l'origine courante.
 10. ``monitor``     : GET /aih/monitor (instantané unique ``{queue, system, gpu,
     preview, last_runs}``, caches par ressource) et GET /aih/monitor/preview
     (dernière trame de prévisualisation, ``no-store``) — monitoring agrégé
     consommé par l'app compagnon ; logique dans ``aih/monitor.py``. Ces deux
     routes RÉVEILLENT le tunnel inverse (elles sont justement appelées par
     AI-Helper quand le pack n'est joignable que par lui).
 11. ``storage``     : outil « Stockage » (équivalent WinDirStat) — GET
     /aih/storage/roots (racines ``models/`` + ``extra_model_paths.yaml``),
     POST /aih/storage/scan (+ GET /aih/storage/scan/status, POST
     /aih/storage/scan/cancel : scan par THREAD avec progression et cache
     court), POST /aih/storage/delete, POST /aih/storage/move, POST
     /aih/storage/reveal et GET /aih/storage/view (page autonome, même
     mécanisme que GET /holaf/view) — logique dans ``aih/storage.py``.

Non portés volontairement :
  - GET /aih/terminal (WebSocket PTY **sans mot de passe**) : ABANDONNÉ —
    décision « terminal unique Utils » (PLAN_FUSION.md §2.2). Le seul shell
    interactif du pack fusionné reste GET /holaf/terminal (protégé par le
    reverse-proxy, aucun mot de passe applicatif).
  - POST /aih/restart : REMPLACÉ par la réutilisation directe de
    POST /holaf/utilities/restart (rien à créer côté backend).
  - Tout ``pip install`` automatique (INTERDIT, PLAN_FUSION.md §3.3).

Contrat POST /aih/update (pour le chantier D — widgets JS) :
    200 {"status": "ok"|..., "message": str, "log": str, "updated": bool,
         "before": "<sha>", "after": "<sha>"}   (before/after présents selon
                                                    le cas « déjà à jour » /
                                                    mise à jour appliquée)
    500 {"status": "error", "message": str, "log": str, "updated": false}
    Si ``updated`` est vrai, le repo a été reset --hard sur FETCH_HEAD :
    le frontend DOIT proposer un redémarrage via POST /holaf/utilities/restart
    pour charger le nouveau code.
"""

import json
import logging
import os
from datetime import datetime

from aiohttp import web

# Socle léger (pur Python, aucun effet de bord à l'import) : le helper de
# credentials partagé du sous-package aih/ — mêmes fonctions que la source
# (ex ancien helper _credentials du monorepo AI-Helper, renommé aih.credentials au chantier A).
from aih import credentials

# Emplacement des données utilisateur : UNE seule source de vérité
# (holaf_user_paths). Tous les fichiers ci-dessous (presets, clés OpenAI,
# blobby.json, music3) sont résolus par ses accesseurs resolved_*, avec repli
# intégral sur les anciens chemins tant que la migration n'a rien déplacé.
# ⚠️ Le dossier user/default/workflows/ (partagé avec le core ComfyUI via
# /api/userdata) n'est PAS concerné : il reste calculé à part, plus bas.
try:  # import à plat (aih/__init__.py a mis la racine du pack dans sys.path)
    import holaf_user_paths as _user_paths
except ImportError:  # pack importé comme package : import relatif
    from .. import holaf_user_paths as _user_paths

# Racine du pack (routes.py vit dans <pack>/aih/). Utilisée par le groupe
# « local » pour localiser aih_frontend/.
_PACK_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def extension_assets_no_cache_headers(headers, path, extension_name):
    """Force la REVALIDATION HTTP des assets de l'extension servis par ComfyUI.

    ComfyUI sert ``WEB_DIRECTORY`` (ici ``js/``) sous
    ``/extensions/<dossier custom_nodes>/...`` via ``aiohttp.web.static`` :
    la réponse ne portait AUCUN ``Cache-Control``, donc les navigateurs (et
    les proxies) appliquaient une fraîcheur heuristique et pouvaient continuer
    à exécuter un ``.js`` PÉRIMÉ après la mise à jour du pack — c'est la cause
    prouvée des correctifs « livrés » qui semblaient inactifs (ancien
    ``aih_workflow_share.js`` encore exécuté par le navigateur).

    ``no-cache, must-revalidate`` ne supprime pas le cache : il OBLIGE la
    revalidation ETag/Last-Modified à chaque chargement (304 sans corps si le
    fichier n'a pas changé) → jamais de contenu ancien, coût bande passante nul.

    Args:
        headers: en-têtes de la réponse (objet mutable type CIMultiDict).
        path: chemin de la requête (``request.path``).
        extension_name: nom du dossier de l'extension (segment d'URL).

    Returns:
        bool: True si les en-têtes anti-cache ont été posés.
    """
    if headers is None or not path or not extension_name:
        return False
    try:
        raw = str(path)
        # Ceinture de sécurité : un chemin contenant un segment « .. » ne peut
        # jamais viser légitimement un asset de l'extension (aiohttp sert déjà
        # normalisé, mais la fonction pure doit être sûre par elle-même).
        if ".." in [seg for seg in raw.split("/") if seg not in ("", ".")]:
            return False
        prefix = "/extensions/" + str(extension_name).strip("/") + "/"
        if not raw.startswith(prefix):
            return False
        headers["Cache-Control"] = "no-cache, must-revalidate"
        headers["Pragma"] = "no-cache"
        return True
    except Exception:
        return False


# ── Helpers communs ───────────────────────────────────────────────────

def _get_aih_user_dir():
    """Dossier user/default/aih de ComfyUI (identique à la source AI-Helper).

    ⚠️ Emplacement HISTORIQUE conservé pour les miroirs AIH (presets, clés
    OpenAI, blobby.json...). La résolution est déléguée à holaf_user_paths
    (get_user_directory() d'abord : gestion de --user-directory) ; les fichiers
    eux-mêmes sont désormais résolus par les accesseurs resolved_* ci-dessous,
    qui suivent la migration vers user/default/AI-Helper/.
    """
    return _user_paths.legacy_aih_dir()


def _get_presets_path():
    """Chemin du fichier de presets de l'Elements Picker.

    Nouveau : <user>/default/AI-Helper/presets/ (migré) ; repli sur l'ancien
    <user>/default/aih/aih_elements_presets.json tant que rien n'a été migré.
    """
    return _user_paths.resolved_presets()


# ── Workflows sauvegardés (outil « Réparer un workflow ») ──────────────
# Le frontend ComfyUI lit/écrit les workflows via /api/userdata sur le
# préfixe « workflows/ » (cf. comfyui-frontend-src : src/scripts/api.ts
# getUserData/storeUserData/listUserDataFullInfo + comfyWorkflow.basePath).
# Côté disque cela correspond à <ComfyUI>/user/default/workflows/ — on cible
# le MÊME dossier pour garantir en Python la sauvegarde .bak et la validation
# AVANT écriture (ce que /api/userdata ne fait pas).

def _get_workflows_dir():
    """Dossier user/default/workflows des workflows sauvegardés."""
    try:
        import folder_paths
        user_dir = folder_paths.get_user_directory()
        if user_dir:
            return os.path.join(user_dir, "default", "workflows")
    except Exception:
        pass
    try:
        import folder_paths
        base = getattr(folder_paths, "base_path", None)
        if base:
            return os.path.join(base, "user", "default", "workflows")
    except Exception:
        pass
    return os.path.join(_PACK_ROOT, "user_data", "workflows")


def _resolve_workflow_path(workflows_dir, rel_path):
    """Résout un chemin relatif de workflow sous ``workflows_dir``.

    Accepte le préfixe frontend « workflows/ ». REFUSE toute évasion (segment
    « .. », chemin absolu, commonpath hors base) et tout fichier non .json.
    Retourne le chemin absolu, ou None si le chemin est invalide.
    """
    if not rel_path or not isinstance(rel_path, str):
        return None
    rel = rel_path.replace("\\", "/").lstrip("/")
    if rel.startswith("workflows/"):
        rel = rel[len("workflows/"):]
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return None
    if not parts[-1].lower().endswith(".json"):
        return None
    base = os.path.abspath(workflows_dir)
    target = os.path.abspath(os.path.join(base, *parts))
    try:
        if os.path.commonpath([base, target]) != base:
            return None
    except ValueError:
        return None
    return target


def _list_workflow_files(workflows_dir):
    """Liste les fichiers .json sous ``workflows_dir`` (récursif, trié)."""
    items = []
    if not os.path.isdir(workflows_dir):
        return items
    for dirpath, _dirs, files in os.walk(workflows_dir):
        for filename in files:
            if not filename.lower().endswith(".json"):
                continue
            full = os.path.join(dirpath, filename)
            try:
                st = os.stat(full)
            except OSError:
                continue
            rel = os.path.relpath(full, workflows_dir).replace(os.sep, "/")
            items.append({
                "path": rel,
                "name": filename,
                "size": st.st_size,
                "mtime": st.st_mtime,
            })
    items.sort(key=lambda x: x["path"].lower())
    return items


def _parse_workflow_payload(content):
    """Parse le contenu d'un workflow (dict déjà parsé, ou texte JSON).

    Retourne (workflow_dict|None, error_message|None).
    """
    if isinstance(content, dict):
        return content, None
    if not isinstance(content, str):
        return None, "contenu de workflow invalide (ni objet ni texte JSON)"
    try:
        parsed = json.loads(content)
    except Exception as e:
        return None, "JSON invalide : %s" % e
    if not isinstance(parsed, dict):
        return None, "le workflow doit être un objet JSON (racine {…})"
    return parsed, None


def _atomic_write_json(path, data, make_backup=True):
    """Écrit ``data`` en JSON de façon atomique ; sauvegarde .bak si écrasement.

    Retourne le chemin de la sauvegarde créée (ou None). L'écriture passe par
    un fichier temporaire puis os.replace : jamais de fichier à moitié écrit.
    """
    import shutil
    import tempfile
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    backup_path = None
    if make_backup and os.path.isfile(path):
        backup_path = path + ".bak"
        shutil.copy2(path, backup_path)
    fd, tmp = tempfile.mkstemp(prefix=".aih-repair-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return backup_path


class _RecordingRoutes:
    """Proxy mince autour de l'objet ``routes`` du PromptServer.

    Journalise chaque couple (méthode, chemin) au moment du décorateur afin
    d'afficher un récapitulatif au boot et de permettre un test hors ComfyUI
    (un faux objet exposant seulement get/post suffit à ``register()``).
    Les méthodes retournent directement le décorateur aiohttp sous-jacent.
    """

    def __init__(self, target, log):
        self._target = target
        self._log = log

    def get(self, path):
        self._log.append(("GET", path))
        return self._target.get(path)

    def post(self, path):
        self._log.append(("POST", path))
        return self._target.post(path)

    def delete(self, path):
        self._log.append(("DELETE", path))
        return self._target.delete(path)


# ══════════════════════════════════════════════════════════════════════
# GROUPE 1 — Credentials & clés & presets (chemins de données inchangés)
# ══════════════════════════════════════════════════════════════════════

def _register_credentials_group(r):
    """GET/POST /aih/credentials, /aih/elements/presets*, /aih/openai/keys."""

    # ── Credentials (lecture / ecriture du fichier local) ──────────────
    # Le menu AIH → Compte appelle ces routes pour lire/ecrire
    # user/default/aih/credentials.json (api_key + server_url).
    # Les nodes Python lisent ce fichier via aih.credentials.

    @r.get("/aih/credentials")
    async def aih_get_credentials_route(request):
        try:
            creds = credentials._load_aih_credentials(use_cache=False)
            creds_path = credentials.get_credentials_path()
            raw_key = creds.get("api_key", "")
            # Jamais de texte de masquage renvoyé comme clé : la valeur est
            # blanchie et signalée par api_key_masked (l'UI affiche alors un
            # avertissement et invite à ressaisir la vraie clé).
            key_masked = credentials.is_masked_api_key(raw_key)
            return web.json_response({
                "status": "ok",
                "api_key": "" if key_masked else raw_key,
                "api_key_masked": key_masked,
                "server_url": creds.get("server_url", ""),
                "path": creds_path,
                "exists": os.path.isfile(creds_path),
            })
        except Exception as e:
            return web.json_response({
                "status": "error",
                "message": f"Exception: {e}",
            }, status=500)

    @r.post("/aih/credentials")
    async def aih_save_credentials_route(request):
        try:
            data = await request.json()
            api_key = (data.get("api_key") or "").strip()
            server_url = (data.get("server_url") or "").strip()

            # Garde-fou : ne JAMAIS persister un libellé de masquage comme clé
            # (il partirait ensuite en Bearer et serait recollé ailleurs).
            if credentials.is_masked_api_key(api_key):
                return web.json_response({
                    "status": "error",
                    "message": (
                        "Valeur refusée : ce texte ressemble à un libellé de "
                        "masquage, pas à une clé API. Saisis la vraie clé."
                    ),
                }, status=400)

            creds_path = credentials.get_credentials_path()
            os.makedirs(os.path.dirname(creds_path), exist_ok=True)

            # Permissions restrictives (Linux)
            old_umask = None
            if os.name != 'nt':
                old_umask = os.umask(0o077)
            try:
                with open(creds_path, "w", encoding="utf-8") as f:
                    json.dump({
                        "api_key": api_key,
                        "server_url": server_url,
                        "updated_at": datetime.utcnow().isoformat() + "Z",
                    }, f, indent=2)
            finally:
                if old_umask is not None:
                    os.umask(old_umask)

            # Invalider le cache pour que les nodes lisent la nouvelle valeur
            credentials.invalidate_cache()

            # Le TUNNEL INVERSE PERMANENT démarre dès que les credentials
            # existent : sans lui, AI-Helper n'a aucun chemin vers le pack
            # (derrière un NAT, l'URL http privée est refusée) et le
            # monitoring de l'app compagnon tombe en panne hors dessin.
            # Best-effort : jamais bloquant, jamais d'échec de la route.
            try:
                from aih import draw_tunnel

                draw_tunnel.start()
            except Exception:
                logging.info("[AIH-Credentials] réveil du tunnel inverse ignoré")

            return web.json_response({
                "status": "ok",
                "path": creds_path,
                "api_key_len": len(api_key),
            })
        except Exception as e:
            import traceback
            return web.json_response({
                "status": "error",
                "message": f"Exception: {e}",
                "log": traceback.format_exc(),
            }, status=500)

    # ── Elements Presets (sauvegarde locale dans user/default/aih/) ────
    # Les presets de l'Elements Picker sont stockés dans un fichier JSON
    # local pour ne pas saturer le workflow ni être partagés avec d'autres.

    @r.get("/aih/elements/presets")
    async def aih_get_elements_presets(request):
        """Liste tous les presets sauvegardés."""
        try:
            presets_path = _get_presets_path()
            if os.path.isfile(presets_path):
                with open(presets_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                return web.json_response({"status": "ok", "presets": data.get("presets", [])})
            return web.json_response({"status": "ok", "presets": []})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    @r.post("/aih/elements/presets")
    async def aih_save_elements_preset(request):
        """Sauvegarde ou met à jour un preset, ou action cleanup."""
        try:
            body = await request.json()

            # ── Action cleanup : vide le fichier local (après migration distante) ──
            if body.get("action") == "cleanup":
                presets_path = _get_presets_path()
                if os.path.isfile(presets_path):
                    with open(presets_path, "w", encoding="utf-8") as f:
                        json.dump({"presets": []}, f)
                return web.json_response({"status": "ok", "cleaned": True})

            name = body.get("name", "").strip()
            preset_data = body.get("data", {})
            if not name:
                return web.json_response({"status": "error", "message": "Name required"}, status=400)

            presets_path = _get_presets_path()
            os.makedirs(os.path.dirname(presets_path), exist_ok=True)

            # Lire les presets existants
            presets = []
            if os.path.isfile(presets_path):
                with open(presets_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    presets = data.get("presets", [])

            # Chercher si un preset avec ce nom existe déjà (update)
            existing_idx = None
            for i, p in enumerate(presets):
                if p.get("name") == name:
                    existing_idx = i
                    break

            preset_obj = {
                "name": name,
                "data": preset_data,
                "updated_at": datetime.utcnow().isoformat() + "Z",
            }

            if existing_idx is not None:
                presets[existing_idx] = preset_obj
            else:
                presets.append(preset_obj)

            with open(presets_path, "w", encoding="utf-8") as f:
                json.dump({"presets": presets}, f, indent=2, ensure_ascii=False)

            return web.json_response({"status": "ok", "name": name, "count": len(presets)})
        except Exception as e:
            import traceback
            return web.json_response({"status": "error", "message": str(e), "log": traceback.format_exc()}, status=500)

    @r.post("/aih/elements/presets/delete")
    async def aih_delete_elements_preset(request):
        """Supprime un preset par son nom."""
        try:
            body = await request.json()
            name = body.get("name", "").strip()
            if not name:
                return web.json_response({"status": "error", "message": "Name required"}, status=400)

            presets_path = _get_presets_path()
            if not os.path.isfile(presets_path):
                return web.json_response({"status": "ok", "deleted": False})

            with open(presets_path, "r", encoding="utf-8") as f:
                data = json.load(f)
                presets = data.get("presets", [])

            new_presets = [p for p in presets if p.get("name") != name]

            with open(presets_path, "w", encoding="utf-8") as f:
                json.dump({"presets": new_presets}, f, indent=2, ensure_ascii=False)

            return web.json_response({"status": "ok", "deleted": len(presets) != len(new_presets)})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    # ── OpenAI API Keys (stockage local par base_url) ──────────────────

    @r.get("/aih/openai/keys")
    async def aih_get_openai_keys(request):
        """Retourne les clés API stockées, optionnellement filtrées par base_url."""
        try:
            keys_path = _user_paths.resolved_openai_keys()
            data = {}
            if os.path.isfile(keys_path):
                with open(keys_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
            # Filtrer par base_url si demandé
            base_url = request.query.get("base_url", "").rstrip("/")
            if base_url:
                return web.json_response({"status": "ok", "key": data.get(base_url, "")})
            return web.json_response({"status": "ok", "keys": data})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    @r.post("/aih/openai/keys")
    async def aih_save_openai_key(request):
        """Sauvegarde une clé API pour un base_url donné."""
        try:
            body = await request.json()
            base_url = (body.get("base_url") or "").strip().rstrip("/")
            api_key = (body.get("api_key") or "").strip()
            if not base_url:
                return web.json_response({"status": "error", "message": "base_url required"}, status=400)

            keys_path = _user_paths.resolved_openai_keys()
            os.makedirs(os.path.dirname(keys_path), exist_ok=True)

            # Lire les clés existantes
            data = {}
            if os.path.isfile(keys_path):
                with open(keys_path, "r", encoding="utf-8") as f:
                    data = json.load(f)

            if api_key:
                data[base_url] = api_key
            elif base_url in data:
                del data[base_url]  # Supprimer si clé vide

            with open(keys_path, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2, ensure_ascii=False)

            return web.json_response({"status": "ok", "base_url": base_url})
        except Exception as e:
            return web.json_response({"status": "error", "message": str(e)}, status=500)


# ══════════════════════════════════════════════════════════════════════
# GROUPE 2 — Update (POST /aih/update, SANS auto-restart)

def _register_update_group(r):
    """POST /aih/update — git fetch + reset --hard FETCH_HEAD.

    Contrat pour le chantier D (widgets JS) :
        200 {"status": str, "message": str, "log": str, "updated": bool,
             "before"?: sha, "after"?: sha}
        500 {"status": "error", ..., "updated": false}
    Si ``updated`` est vrai : le repo local a été mis à jour sur disque mais
    le code chargé en mémoire est l'ancien. Le frontend doit PROPOSER un
    redémarrage et appeler l'endpoint Utils existant
    POST /holaf/utilities/restart — cette route ne redémarre JAMAIS seule
    (l'auto os.execv de la source AI-Helper a été retiré volontairement,
    cf. aih/update_manager.py). L'ancienne POST /aih/restart n'est pas
    recréée : le bouton Restart autonome appelle directement
    /holaf/utilities/restart.
    """
    from aih import update_manager as _update_manager

    @r.post("/aih/update")
    async def aih_update_route(request):
        try:
            result = _update_manager.update_repo()
            return web.json_response(result)
        except Exception as e:
            import traceback
            return web.json_response({
                "status": "error",
                "message": f"Exception: {e}",
                "log": traceback.format_exc(),
                "updated": False,
            }, status=500)



# GROUPE 3 — Blobby Companion (settings + exec SÉCURISÉ)

def _get_blobby_file():
    """Chemin des paramètres du companion.

    Nouveau : <user>/default/AI-Helper/config/blobby.json (migré) ; repli sur
    l'ancien <user>/default/aih/blobby.json tant que rien n'a été migré.
    Porté du blobby companion de l'ancien monorepo AI-Helper, avec migration
    paresseuse depuis l'ancien user/default/aih_blobby.json (faite par
    holaf_user_paths, qui liste cet emplacement en dernier recours).
    Calculé à la volée pour rester testable hors ComfyUI.
    """
    blobby_file = _user_paths.resolved_blobby()

    # Migration paresseuse depuis l'ancien emplacement plat
    # (user/default/aih_blobby.json) : le helper le liste en dernier recours, on
    # le consolide ici vers l'emplacement canonique résolu, pour ne pas laisser
    # deux fichiers divergents.
    try:
        import folder_paths
        user_dir = folder_paths.get_user_directory()
    except Exception:
        user_dir = None
    if user_dir:
        try:
            old_blobby = os.path.join(user_dir, "default", "aih_blobby.json")
            target = blobby_file
            if os.path.abspath(target) == os.path.abspath(old_blobby):
                target = os.path.join(user_dir, "default", "aih", "blobby.json")
            if os.path.isfile(old_blobby) and not os.path.isfile(target):
                import shutil
                os.makedirs(os.path.dirname(target), exist_ok=True)
                shutil.move(old_blobby, target)
                logging.info(f"[Blobby] Migrated {old_blobby} → {target}")
                blobby_file = target
        except Exception as e:
            logging.warning(f"[Blobby] Migration failed: {e}")
    return blobby_file


def _blobby_shell_access_enabled():
    """True seulement si l'accès shell a été explicitement autorisé (blobby.json).

    Barrière serveur de POST /aih/blobby/exec : la clé ``blobbyShellAccess``
    est publiée par le companion (POST /aih/blobby/save, clé→valeur) et lue
    ici. Fail-closed : fichier absent/corrompu, clé absente ou fausse ⇒
    refus d'exécution (défaut = désactivé, sécurité).
    """
    try:
        blobby_file = _get_blobby_file()
        if not os.path.isfile(blobby_file):
            return False
        with open(blobby_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data.get("blobbyShellAccess") is True
    except Exception as e:
        logging.warning(f"[Blobby] shell access state unreadable: {e}")
        return False


def _blobby_settings():
    """Contenu de blobby.json sous forme de dict — LECTURE DÉFENSIVE.

    Fichier absent, illisible, corrompu ou non-objet ⇒ ``{}`` : les réglages
    prennent alors leurs valeurs par défaut (fail-safe). Un fichier qui contient
    DÉJÀ d'autres clés (apparence, personnalité, historique du chat…) reste
    exploité tel quel : aucune clé inconnue n'est rejetée, aucune n'est
    requise. Aucune exception ne remonte.
    """
    try:
        blobby_file = _get_blobby_file()
        if not os.path.isfile(blobby_file):
            return {}
        with open(blobby_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception as e:
        logging.warning(f"[Blobby] settings unreadable: {e}")
        return {}


def _blobby_web_download_enabled():
    """True seulement si le téléchargement web a été explicitement autorisé.

    Barrière serveur de POST /aih/blobby/download, calquée À L'IDENTIQUE sur
    ``_blobby_shell_access_enabled`` : même fichier (``blobby.json``), lu AU
    MOMENT DE L'APPEL (jamais mis en cache au chargement du module), strict
    ``is True`` (``"true"``, ``1``, ``"on"`` sont refusés), défaut faux,
    exception ⇒ faux + log.

    ⚠️ Barrière PRODUIT, pas frontière de sécurité : le pack n'a AUCUNE
    authentification applicative (protection en amont par le reverse-proxy) et
    ``POST /aih/blobby/save`` accepte n'importe quelle clé. La mitigation réelle
    est structurelle (destination en enum serveur, nom dérivé du hash, politique
    anti-SSRF de ``aih/web_fetch.py``, plafonds durs).
    """
    try:
        return _blobby_settings().get("blobbyWebDownload") is True
    except Exception as e:
        logging.warning(f"[Blobby] web download state unreadable: {e}")
        return False


# Destination = ENUM SERVEUR (jamais un chemin fourni par le client).
BLOBBY_DOWNLOAD_DIR_LABELS = ("input", "downloads")

# Statut HTTP par code d'échec du téléchargement (jamais de 500 pour un refus
# de barrière ; ``write_failed`` est le seul cas d'erreur locale inattendue).
_BLOBBY_DOWNLOAD_STATUS = {
    "invalid_args": 400,
    "invalid_url": 400,
    "scheme_forbidden": 400,
    "web_forbidden": 403,
    "web_blocked_url": 403,
    "too_large": 413,
    "unsupported_encoding": 415,
    "empty_body": 422,
    "dns_failed": 502,
    "too_many_redirects": 502,
    "fetch_error": 502,
    "http_error": 502,
    "fetch_timeout": 504,
    "quota_exceeded": 507,
    "disk_full": 507,
    "write_failed": 500,
}


# ── FENÊTRE DÉPORTÉE DU CHAT BLOBBY ──────────────────────────────────────
# Page servie par le pack (MÊME ORIGINE que ComfyUI) et ouverte par
# ``window.open`` depuis le panneau : c'est une UI de chat COMPLÈTE (saisie,
# pastilles d'outils, markdown, cases shell/web/téléchargement/connaissance),
# mais c'est l'onglet ComfyUI qui EXÉCUTE — il garde ``window.app``/LiteGraph
# (indispensable aux outils), le pont réseau, le flux NDJSON, la boucle
# d'outils et l'historique. Les deux fenêtres échangent par ``BroadcastChannel``.
#
# PARTAGE STRICT (aucune duplication) :
#   * CSS     : la popup n'a AUCUNE règle ``.blobby-*`` (seulement la trame de
#               page). La feuille du chat lui est envoyée par le canal
#               (``_blobbyChatCssText``, source unique côté panneau) ;
#   * renderer: la popup n'a AUCUN parseur markdown ; elle reçoit le HTML DÉJÀ
#               rendu (et DÉJÀ échappé) par le panneau ;
#   * logique : la popup n'exécute aucun outil, aucun appel réseau, aucun envoi
#               direct — elle transmet des gestes (``send``/``flag``/``undo``).
#
# SÉCURITÉ : le pack n'a AUCUNE authentification applicative (barrière Caddy +
# Authentik). Cette page ne sert AUCUNE donnée (contenu statique) : elle ne lit
# aucun fichier, ne rend aucun secret, n'ouvre aucune route. Tout ce qu'elle
# affiche vient d'un onglet de MÊME ORIGINE, inséré via un ``<template>``
# (inerte : aucun script exécuté). Rien n'est archivé côté serveur.
BLOBBY_MIRROR_HTML = """<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Blobby — chat</title>
<style>
  /* TRAME DE PAGE UNIQUEMENT : aucune règle du chat ici. La feuille du chat
     (pastilles, bulles, lignes d'action) arrive par le canal — c'est la MÊME
     que celle du panneau, donc les deux fenêtres rendent identiquement. */
  html, body { height: 100%; margin: 0; }
  body {
    background: #1a1a1e; color: #e2e8f0; display: flex; flex-direction: column;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 13px;
  }
  #bar {
    display: flex; align-items: center; gap: 8px; padding: 6px 10px;
    background: #242428; border-bottom: 1px solid #333; flex-shrink: 0;
  }
  #bar .title { font-weight: 600; color: #94a3b8; font-size: 12px; }
  #state { margin-left: auto; font-size: 11px; color: #f59e0b; white-space: nowrap; }
  #chat { flex: 1; display: flex; flex-direction: column; min-height: 0; }
  #msgs { flex: 1; overflow-y: auto; }
  #foot { padding: 6px 10px; border-top: 1px solid #333; color: #64748b;
          font-size: 11px; flex-shrink: 0; }
</style>
</head>
<body>
<div id="bar"><span class="title">Blobby</span><span id="state"></span></div>
<div id="chat">
  <div id="modeBar"></div>
  <div id="msgs"></div>
  <div id="activity"></div>
  <div id="inputArea"></div>
</div>
<div id="foot"></div>
<script>
(function () {
  "use strict";
  // Parité FR/EN stricte, aucun emoji. La page est autonome : elle porte ses
  // propres libellés de TRAME ; les libellés du chat (bouton d'envoi, cases,
  // compteur) arrivent du panneau, déjà traduits — une seule source.
  var I18N = {
    fr: {
      waiting: "En attente de l'onglet ComfyUI…",
      connected: "Connecté à l'onglet ComfyUI",
      detached: "Chat fermé dans ComfyUI",
      unsupported: "Ce navigateur ne permet pas la fenêtre déportée (BroadcastChannel absent).",
      foot: "Connecté à l'onglet ComfyUI : même chat, même saisie. Fermer cet onglet ou l'onglet ComfyUI arrête la session.",
      footDetached: "Session arrêtée : le chat a été fermé dans ComfyUI. Rouvrez-le là-bas pour reprendre.",
      title: "Blobby — chat"
    },
    en: {
      waiting: "Waiting for the ComfyUI tab…",
      connected: "Connected to the ComfyUI tab",
      detached: "Chat closed in ComfyUI",
      unsupported: "This browser cannot open the detached window (no BroadcastChannel).",
      foot: "Connected to the ComfyUI tab: same chat, same input. Closing this window or the ComfyUI tab ends the session.",
      footDetached: "Session ended: the chat was closed in ComfyUI. Reopen it there to resume.",
      title: "Blobby — chat"
    }
  };
  // Langue : celle du NAVIGATEUR au départ, puis celle du PANNEAU dès que le
  // premier instantané arrive (`applyLang`) — même interface, même langue que
  // dans ComfyUI, sans dupliquer les dictionnaires du chat.
  var lang = (String(navigator.language || "fr").toLowerCase().indexOf("en") === 0) ? "en" : "fr";
  var S = I18N[lang];
  var phase = "waiting";

  var doc = document;
  var box = doc.getElementById("msgs");
  var modeBox = doc.getElementById("modeBar");
  var activityBox = doc.getElementById("activity");
  var inputBox = doc.getElementById("inputArea");
  var stateEl = doc.getElementById("state");
  var footEl = doc.getElementById("foot");
  chrome();

  var ch = null;
  function post(msg) { try { if (ch) ch.postMessage(msg); } catch (e) { /* canal ferme */ } }

  // Chrome de la page (titre, état, bandeau) : UN seul endroit, donc la langue
  // du panneau suffit à tout retraduire d'un coup.
  function chrome() {
    document.documentElement.lang = lang;
    document.title = S.title;
    stateEl.textContent = S[phase] || S.waiting;
    stateEl.style.color = (phase === "connected") ? "#4ade80" : (phase === "waiting" ? "#f59e0b" : "#f87171");
    footEl.textContent = (phase === "detached") ? S.footDetached : (phase === "unsupported" ? "" : S.foot);
  }
  function setPhase(next) { phase = next; chrome(); }
  function connected() { setPhase("connected"); }
  function detached() { setPhase("detached"); }
  // Langue imposée par le panneau (fr|en) : on ne suit pas la locale du système.
  function applyLang(code) {
    var next = String(code || "").toLowerCase();
    if (next !== "fr" && next !== "en") return;
    lang = next;
    S = I18N[lang];
    chrome();
  }

  // ── Insertion du rendu PARTAGÉ ─────────────────────────────────────────
  // Le HTML vient du renderer du panneau (texte échappé, balises générées par
  // lui seul). On le parse dans un <template> : INERTE, aucun script ne
  // s'exécute. Aucun parseur markdown, aucune requête, aucun fetch ici.
  function nodeFrom(html) {
    if (typeof html !== "string" || !html) return null;
    var tpl = doc.createElement("template");
    tpl.innerHTML = html;
    return tpl.content ? tpl.content.firstElementChild : null;
  }

  // Feuille du chat : MÊME texte que celui injecté dans le panneau.
  function applySheet(css) {
    var el = doc.getElementById("blobby-chat-css");
    if (!el) {
      el = doc.createElement("style");
      el.id = "blobby-chat-css";
      (doc.head || doc.documentElement).appendChild(el);
    }
    if (typeof css === "string" && css && el.textContent !== css) el.textContent = css;
  }

  // Placement d'une ligne : le PANNEAU décide si la pastille ouvre une rangée
  // (`row`), rejoint la rangée courante (`chip`) ou reste une ligne (`plain`).
  // Aucune règle de regroupement n'est recopiée ici.
  function place(html, role, append, text) {
    var node = nodeFrom(html);
    if (!node) {
      // Repli DÉFENSIF : message sans HTML (protocole partiel) → texte brut.
      // Jamais interprété (textContent), donc jamais une seconde source de rendu
      // pour un message normal (celui-ci porte toujours son HTML déjà rendu).
      var raw = (typeof text === "string") ? text : "";
      if (!raw) return null;
      node = doc.createElement("div");
      node.className = "blobby-msg";
      node.setAttribute("data-role", role || "blobby");
      node.textContent = raw;
    }
    if (role === "action") {
      var row = null;
      if (append === "chip") {
        var last = box.lastElementChild;
        if (last && last.classList && last.classList.contains("blobby-action-row")) row = last;
      }
      if (!row) {
        row = doc.createElement("div");
        row.className = "blobby-action-row";
        box.appendChild(row);
      }
      row.appendChild(node);
    } else {
      box.appendChild(node);
    }
    box.scrollTop = box.scrollHeight;
    return node;
  }

  function swap(host, html) {
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    var node = nodeFrom(html);
    if (node) host.appendChild(node);
  }

  function replaceLastChip(html) {
    var chips = box.querySelectorAll('.blobby-msg[data-role="action"]');
    var last = chips.length ? chips[chips.length - 1] : null;
    var node = nodeFrom(html);
    if (!node) return;
    if (last && last.parentNode) last.parentNode.replaceChild(node, last);
    else place(html, "action", "chip");
    box.scrollTop = box.scrollHeight;
  }

  // Bulle de flux : le panneau la publie au rythme DÉJÀ borné (120 ms), jamais
  // par jeton. Elle est retirée par un envoi vide.
  function setStream(html) {
    var el = doc.getElementById("blobby-chat-stream");
    if (!html) {
      if (el && el.parentNode) el.parentNode.removeChild(el);
      return;
    }
    var node = nodeFrom(html);
    if (!node) return;
    node.id = "blobby-chat-stream";
    if (el && el.parentNode) el.parentNode.replaceChild(node, el);
    else box.appendChild(node);
    box.scrollTop = box.scrollHeight;
  }

  // État du tour : libellé du bouton (➤ / ⏹, traduit par le panneau) + barre
  // d'activité + compteur de contexte, tous copiés du panneau.
  function setRunState(data) {
    // Bouton d'envoi : résolu par sa classe/id (le tray de pièces jointes peut
    // placer d'autres boutons avant lui dans la zone de saisie).
    var btn = inputBox.querySelector("#blobby-chat-send, button.blobby-chat-send")
      || inputBox.querySelector("button");
    if (btn) {
      if (data.sendLabel) btn.textContent = data.sendLabel;
      if (data.sendTitle) {
        btn.title = data.sendTitle;
        btn.setAttribute("aria-label", data.sendTitle);
      }
      btn.classList.toggle("blobby-chat-stop", !!data.busy);
      btn.style.background = data.busy ? "#b91c1c" : "var(--aih-accent, #D8700D)";
    }
    if (data.activity !== undefined) swap(activityBox, data.activity);
  }

  function setForm(data) {
    if (data.modeBar !== undefined) swap(modeBox, data.modeBar);
    if (data.inputArea !== undefined) swap(inputBox, data.inputArea);
    if (data.activity !== undefined) swap(activityBox, data.activity);
  }

  function renderSnapshot(data) {
    applyLang(data.lang);
    applySheet(data.css);
    if (data.containerStyle) box.style.cssText = String(data.containerStyle);
    setForm({ modeBar: data.modeBar, inputArea: data.inputArea, activity: data.activity });
    setRunState({ busy: data.busy, sendLabel: data.sendLabel, sendTitle: data.sendTitle });
    while (box.firstChild) box.removeChild(box.firstChild);
    var items = data.items || [];
    for (var i = 0; i < items.length; i++) {
      // Chaque entrée est le nœud du panneau (rangée de pastilles ou ligne) :
      // on l'ajoute tel quel, déjà rendu et déjà placé.
      var node = nodeFrom(items[i].html);
      if (node) box.appendChild(node);
    }
    box.scrollTop = box.scrollHeight;
    connected();
  }

  // ── Saisie : mêmes gestes que dans le panneau (Entrée envoie, Maj+Entrée
  //    fait un retour à la ligne, composition IME jamais envoyée). Le champ
  //    est un TEXTAREA (zone de saisie portée par la brique HolafChatComposer
  //    côté panneau) : on ne filtre donc plus sur `INPUT` seul.
  var FIELD_SELECTOR = "textarea, input.blobby-chat-input";
  function field() { return inputBox.querySelector(FIELD_SELECTOR); }

  function submit(input) {
    var text = input ? String(input.value || "").trim() : "";
    if (!text) return;
    input.value = "";
    // On n'affiche RIEN localement : le panneau ajoute la bulle et la republie
    // (une seule source de vérité, donc aucun doublon possible).
    post({ type: "send", text: text });
  }

  inputBox.addEventListener("keydown", function (ev) {
    var el = ev.target;
    if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return;
    if (ev.key !== "Enter") return;
    // Composition IME en cours : la touche valide la composition, elle
    // n'envoie jamais (même règle que le panneau, cf. resolveSubmitKey).
    if (ev.isComposing || ev.keyCode === 229) return;
    // Maj+Entrée = retour à la ligne (comportement natif du textarea).
    if (ev.shiftKey) return;
    if (ev.preventDefault) ev.preventDefault();
    submit(el);
  });
  inputBox.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn) return;
    submit(field());
  });

  // Cases / sélecteur de mode : on ne décide RIEN ici, on renvoie le geste.
  modeBox.addEventListener("change", function (ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var flag = el.getAttribute("data-bl-flag");
    if (!flag) return;
    post({ type: "flag", flag: flag, value: (el.type === "checkbox") ? !!el.checked : String(el.value) });
  });

  // Pastilles : repli/dépliage = un ATTRIBUT (le CSS partagé fait le rendu) et
  // le bouton « Annuler » est relayé au panneau (la pile undo vit là-bas).
  function toggleChip(chip) {
    if (!chip) return;
    var on = chip.getAttribute("data-expanded") !== "1";
    if (on) chip.setAttribute("data-expanded", "1");
    else chip.removeAttribute("data-expanded");
    chip.setAttribute("aria-expanded", on ? "true" : "false");
  }
  box.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var undo = t.closest("button[data-undo-id]");
    if (undo) {
      post({ type: "undo", id: undo.getAttribute("data-undo-id") });
      return;
    }
    if (t.closest("button")) return;
    toggleChip(t.closest('.blobby-msg[data-role="action"]'));
  });
  box.addEventListener("keydown", function (ev) {
    if (ev.key !== "Enter" && ev.key !== " " && ev.key !== "Spacebar") return;
    var t = ev.target;
    if (!t || t.getAttribute("role") !== "button") return;
    if (ev.preventDefault) ev.preventDefault();
    toggleChip(t);
  });

  if (typeof BroadcastChannel === "undefined") {
    setPhase("unsupported");
    return;
  }
  ch = new BroadcastChannel("aih-blobby-chat-mirror");
  ch.onmessage = function (ev) {
    var data = ev && ev.data;
    if (!data || typeof data !== "object") return;
    switch (data.type) {
      case "snapshot": renderSnapshot(data); break;
      case "message":
        place(data.html, data.role, data.append, data.text);
        connected();
        break;
      case "replace": replaceLastChip(data.html); connected(); break;
      case "form": setForm(data); break;
      case "state": setRunState(data); break;
      case "stream": setStream(data.html); break;
      case "detached": detached(); break;
      default: break;
    }
  };
  // Handshake : signale au panneau qu'on écoute (BroadcastChannel ne rejoue
  // rien pour un abonné tardif). C'est AUSSI le chemin de RECONNEXION : après
  // un rechargement, la popup récupère feuille + contrôles + fil, puis peut
  // envoyer aussitôt.
  post({ type: "hello" });
  window.addEventListener("beforeunload", function () {
    post({ type: "bye" });
    try { ch.close(); } catch (e) { /* ignore */ }
  });
})();
</script>
</body>
</html>
"""


def _blobby_bounded_bytes(value, default, ceiling):
    """Entier d'octets borné (réglage falsifié ⇒ défaut, jamais l'infini)."""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    if number <= 0:
        return default
    return max(1024 * 1024, min(number, ceiling))


def _blobby_download_settings():
    """(label, max_bytes, max_total_bytes) — réglages de blobby.json bornés."""
    from aih import web_fetch as _web_fetch

    data = _blobby_settings()
    label = data.get("blobbyDownloadDir")
    if label not in BLOBBY_DOWNLOAD_DIR_LABELS:
        label = "input"  # défaut : chargeable par LoadImage
    max_bytes = _blobby_bounded_bytes(
        data.get("blobbyDownloadMaxBytes"),
        _web_fetch.DEFAULT_MAX_BYTES, _web_fetch.MAX_BYTES_CEILING,
    )
    max_total = _blobby_bounded_bytes(
        data.get("blobbyDownloadMaxTotalBytes"),
        _web_fetch.DEFAULT_MAX_TOTAL_BYTES, _web_fetch.MAX_TOTAL_CEILING,
    )
    if max_bytes > max_total:
        max_bytes = max_total
    return label, max_bytes, max_total


def _blobby_download_directory(label):
    """Chemin ABSOLU du dossier cible, dérivé du LABEL serveur uniquement.

    - ``input``     : ``folder_paths.get_input_directory()`` — le fichier devient
      immédiatement chargeable (``LoadImage``), convention déjà éprouvée par
      ``nodes/holaf_pinterest_random_image.py`` ;
    - ``downloads`` : ``<racine utilisateur>/downloads`` — archive propre, non
      chargeable, hors du système de migration (``holaf_user_paths`` n'est pas
      modifié : aucun ``downloads/`` dans ``layout_dirs``).

    Aucun chemin client n'entre ici : le label a déjà été validé contre l'enum.
    """
    if label == "downloads":
        base = _user_paths.get_user_root()
        target = os.path.join(base, "downloads")
    else:
        import folder_paths

        target = folder_paths.get_input_directory()
    if not target:
        raise RuntimeError(f"dossier de téléchargement introuvable (label '{label}')")
    return os.path.abspath(target)


def _register_blobby_group(r):
    """Routes du Blobby Companion.

    - POST /aih/blobby/save + GET /aih/blobby/load : stockage JSON clé→valeur
      des paramètres du companion (fichier local).
    - POST /aih/blobby/exec : exécution shell locale (plafond dur de 15 s),
      REFUSÉE tant que l'accès shell n'est pas explicitement autorisé
      (`blobbyShellAccess` dans blobby.json). AUCUN mot de passe applicatif :
      la protection est assurée par le reverse-proxy (Caddy basic_auth /
      Authentik) devant ComfyUI.
    - POST /aih/blobby/download : téléchargement d'un fichier EXÉCUTÉ DANS LE
      PROCESS du pack (le fichier atterrit là où ComfyUI peut l'utiliser, sans
      double transfert), REFUSÉ tant que `blobbyWebDownload` n'est pas
      explicitement vrai. Destination = ENUM SERVEUR (`input` par défaut ou
      `downloads`) : aucun chemin fourni par le client. Politique anti-SSRF et
      plafonds dans ``aih/web_fetch.py``.
    - GET /aih/blobby/mirror : page AUTONOME (miroir en LECTURE SEULE) ouverte
      par ``window.open`` depuis le panneau de chat ; elle reçoit les messages
      du panneau par ``BroadcastChannel`` (même origine). Aucune donnée
      persistée, aucun accès fichier, aucune duplication de la logique de chat.
    """

    @r.get("/aih/blobby/mirror")
    async def aih_blobby_mirror_route(request):
        """Miroir du chat dans une fenêtre du navigateur (lecture seule).

        Contenu STATIQUE : aucune donnée utilisateur n'est servie ici (elle
        arrive ensuite par ``BroadcastChannel``, donc uniquement depuis un
        onglet de même origine). ``charset=utf-8`` explicite : la page est en
        UTF-8 et sans lui un navigateur mal initialisé décoderait les accents
        en latin-1 (même famille de bug que le flux LLM).
        """
        return web.Response(
            text=BLOBBY_MIRROR_HTML,
            content_type="text/html",
            charset="utf-8",
            headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex"},
        )


    @r.post("/aih/blobby/save")
    async def aih_blobby_save_route(request):
        try:
            body = await request.json()
            key = body.get("key")
            data = body.get("data")
            if not key:
                return web.json_response({"error": "key required"}, status=400)
            blobby_file = _get_blobby_file()
            all_data = {}
            if os.path.isfile(blobby_file):
                with open(blobby_file, "r", encoding="utf-8") as f:
                    all_data = json.load(f)
            all_data[key] = data
            os.makedirs(os.path.dirname(blobby_file), exist_ok=True)
            with open(blobby_file, "w", encoding="utf-8") as f:
                json.dump(all_data, f, indent=2, ensure_ascii=False)
            return web.json_response({"status": "ok"})
        except Exception as e:
            logging.error(f"[Blobby] save error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/blobby/load")
    async def aih_blobby_load_route(request):
        try:
            key = request.query.get("key")
            if not key:
                return web.json_response({"error": "key required"}, status=400)
            blobby_file = _get_blobby_file()
            all_data = {}
            if os.path.isfile(blobby_file):
                with open(blobby_file, "r", encoding="utf-8") as f:
                    all_data = json.load(f)
            return web.json_response({"data": all_data.get(key, None)})
        except Exception as e:
            logging.error(f"[Blobby] load error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    # ── Blobby Exec (commandes shell locales) — plafond 15 s ────────────

    @r.post("/aih/blobby/exec")
    async def aih_blobby_exec_route(request):
        """Exécute une commande shell locale sur la machine ComfyUI."""
        import subprocess as _sp
        try:
            data = await request.json()
            action = (data.get("action") or "").strip()

            if action == "shell":
                # Barrière serveur (3ᵉ) : refus tant que l'accès shell n'est pas
                # explicitement autorisé (état persisté), y compris en appel
                # direct de la route. Défaut = désactivé (fail-closed).
                if not _blobby_shell_access_enabled():
                    return web.json_response(
                        {"ok": False, "error": "shell_forbidden",
                         "output": "⛔ Accès au shell non autorisé (case « Autoriser l'accès au shell » décochée)."},
                        status=403,
                    )
                cmd = (data.get("command") or "").strip()
                if not cmd:
                    return web.json_response({"ok": False, "output": "⚠️ Commande vide"}, status=400)
                # Limiter la durée des commandes shell.
                # Utiliser /bin/bash si disponible (boucles for, etc.)
                shell = os.environ.get('SHELL', '/bin/sh')
                if os.path.exists('/bin/bash'):
                    shell = '/bin/bash'
                try:
                    proc = _sp.run(cmd, shell=True, executable=shell,
                                   capture_output=True, text=True, timeout=15)
                    out = proc.stdout.strip()
                    if proc.stderr:
                        out += "\n" + proc.stderr.strip()
                    if proc.returncode != 0:
                        out += f"\n❌ Code: {proc.returncode}"
                    if not out:
                        out = "✅ Commande exécutée (pas de sortie)"
                    return web.json_response({"ok": True, "output": out})
                except _sp.TimeoutExpired:
                    return web.json_response({"ok": False, "output": "⏱️ Commande trop longue (>15s)"})
                except Exception as e:
                    return web.json_response({"ok": False, "output": f"❌ Erreur: {e}"})

            return web.json_response({"ok": False, "output": f"Action '{action}' inconnue"}, status=400)

        except Exception as e:
            import traceback
            return web.json_response(
                {"ok": False, "output": f"❌ Erreur: {e}", "log": traceback.format_exc()},
                status=500,
            )

    # ── Blobby Download (récupération de fichier) — barrière + SSRF ───────

    @r.post("/aih/blobby/download")
    async def aih_blobby_download_route(request):
        """Télécharge une URL http(s) dans un dossier IMPOSÉ par le serveur.

        ORDRE PROUVÉ (test_blobby_download.py) :
          1. barrière ``_blobby_web_download_enabled()`` — refus 403
             ``web_forbidden`` AVANT toute lecture d'argument, toute résolution
             DNS et toute connexion (zéro ``getaddrinfo``, zéro socket) ;
          2. validation des arguments (``url`` requise, ``name`` préfixe
             décoratif optionnel ; NI ``directory`` NI ``max_bytes``) ;
          3. réglages (``blobby.json``, lecture défensive) ;
          4. DNS + contrôle SSRF + flux + écriture atomique (``aih/web_fetch.py``).

        Contrat de succès : ``{ok, name, dir, size, mime, sha256, final_url,
        dedup}`` — ``dir`` est un LABEL (``input``|``downloads``), jamais un
        chemin absolu. Tout échec est un couple ``{ok:false, code, error}`` avec
        un statut HTTP cohérent ; ``http_error`` ajoute ``status`` (statut
        distant). Aucune trace technique n'est renvoyée au client.
        """
        from aih import web_fetch as _web_fetch

        # 1. BARRIÈRE SERVEUR — fail-closed, lue à l'appel, avant tout réseau.
        if not _blobby_web_download_enabled():
            return web.json_response(
                {"ok": False, "code": "web_forbidden",
                 "error": "Téléchargement web non autorisé (case « Accès web "
                          "(téléchargement de fichiers) » décochée)."},
                status=403,
            )

        # 2. Arguments : url requise, name = préfixe décoratif, RIEN d'autre.
        try:
            body = await request.json()
        except Exception:
            body = None
        if not isinstance(body, dict):
            return web.json_response(
                {"ok": False, "code": "invalid_args",
                 "error": "corps JSON objet requis"},
                status=400,
            )
        for forbidden in ("directory", "dir", "path", "dest", "target",
                          "max_bytes", "max_total_bytes"):
            if forbidden in body:
                # Aucun chemin ni plafond ne vient du client : la destination
                # est un enum serveur, les plafonds des réglages serveur.
                return web.json_response(
                    {"ok": False, "code": "invalid_args",
                     "error": f"champ interdit : {forbidden}"},
                    status=400,
                )
        raw_url = body.get("url")
        if not isinstance(raw_url, str) or not raw_url.strip():
            return web.json_response(
                {"ok": False, "code": "invalid_args", "error": "url requise"},
                status=400,
            )
        name_prefix = _web_fetch.sanitize_name_prefix(body.get("name"))

        # 3. Réglages (lecture défensive du fichier du companion).
        try:
            dir_label, max_bytes, max_total = _blobby_download_settings()
            directory = _blobby_download_directory(dir_label)
        except Exception as e:
            logging.error(f"[Blobby] download directory unavailable: {e}")
            return web.json_response(
                {"ok": False, "code": "write_failed",
                 "error": "dossier de téléchargement indisponible"},
                status=500,
            )

        # 4. DNS, politique SSRF, flux, écriture atomique, quotas.
        try:
            result = await _web_fetch.fetch_to_directory(
                raw_url.strip(), directory,
                max_bytes=max_bytes, max_total_bytes=max_total,
                name_prefix=name_prefix,
            )
        except _web_fetch.WebFetchError as e:
            payload = {"ok": False, "code": e.code, "error": e.message}
            if e.code == "http_error" and e.status is not None:
                payload["status"] = e.status
            return web.json_response(
                payload, status=_BLOBBY_DOWNLOAD_STATUS.get(e.code, 502)
            )
        except Exception as e:
            logging.error(f"[Blobby] download error: {e}")
            return web.json_response(
                {"ok": False, "code": "fetch_error", "error": "téléchargement impossible"},
                status=502,
            )

        # Trace = LOG uniquement (URL, hash, taille, IP épinglée) : pas
        # d'inscription en base, aucun en-tête ni contenu journalisé.
        logging.info(
            "[Blobby] download ok url=%s sha256=%s size=%d ip=%s",
            result.url, result.sha256, result.size, result.pinned_ip,
        )
        return web.json_response({
            "ok": True,
            "name": result.name,
            "dir": dir_label,
            "size": result.size,
            "mime": result.mime,
            "sha256": result.sha256,
            "final_url": _web_fetch.sanitize_final_url(result.final_url),
            "dedup": result.dedup,
        })



# GROUPE 4bis — Repair Workflow (analyse & réparation JSON, déterministe)

def _register_repair_group(r):
    """Routes de l'outil « Réparer un workflow » (cœur métier en Python).

    - GET  /aih/repair/workflows : liste les workflows sauvegardés
      (user/default/workflows, même arborescence que /api/userdata).
    - POST /aih/repair/analyze   : analyse GROUPÉE (une entrée par type de
      problème) de sources collées (JSON) et/ou de fichiers sélectionnés ;
      gère la racine ET les subgraphs, les deux formats de ``links``.
    - POST /aih/repair/apply     : applique UNIQUEMENT les problèmes cochés.
      ``mode=preview`` renvoie le JSON réparé (pour Copier / Enregistrer sous),
      ``mode=overwrite`` écrase le fichier d'origine (sauvegarde .bak) et
      ``mode=save_as`` écrit une copie. L'écriture est REFUSÉE si la validation
      détecte de NOUVELLES incohérences (liens pendants / slots inexistants).

    Aucune authentification applicative (décision produit) : la protection est
    assurée par le reverse-proxy devant ComfyUI.
    """
    from aih import repair_workflow as _rw

    def _known_class_defs():
        """Définitions de classes depuis les nodes enregistrés (ou {} hors runtime)."""
        try:
            return _rw.build_class_defs_from_nodes() or None
        except Exception:
            return None

    def _collect_sources(body, workflows_dir):
        """Normalise le corps de requête en sources chargeables.

        Accepte ``sources`` (liste) et/ou les raccourcis ``workflow`` (collé)
        et ``paths`` (fichiers). Retourne (sources, erreurs) où chaque source
        = {id, kind, path, name, workflow, valid, validation_errors}.
        """
        sources = []
        errors = []
        raw_sources = body.get("sources")
        if not isinstance(raw_sources, list):
            raw_sources = []
            if "workflow" in body or "content" in body:
                raw_sources.append({"id": "pasted", "kind": "pasted",
                                    "content": body.get("workflow", body.get("content"))})
            for p in (body.get("paths") or []):
                raw_sources.append({"id": "file:%s" % p, "kind": "file", "path": p})

        for src in raw_sources:
            if not isinstance(src, dict):
                continue
            kind = src.get("kind") or ("file" if src.get("path") else "pasted")
            sid = src.get("id") or (("file:%s" % src.get("path")) if src.get("path") else "pasted")
            name = src.get("name")
            path_label = None
            content = src.get("content", src.get("workflow"))
            if kind == "file":
                resolved = _resolve_workflow_path(workflows_dir, src.get("path"))
                if resolved is None:
                    errors.append({"id": sid, "error": "invalid_path",
                                   "message": "chemin de workflow refusé : %s" % src.get("path")})
                    continue
                if not os.path.isfile(resolved):
                    errors.append({"id": sid, "error": "not_found",
                                   "message": "workflow introuvable : %s" % src.get("path")})
                    continue
                try:
                    with open(resolved, "r", encoding="utf-8") as f:
                        content = f.read()
                except Exception as e:
                    errors.append({"id": sid, "error": "read_failed",
                                   "message": "lecture impossible : %s" % e})
                    continue
                if not name:
                    name = os.path.basename(resolved)
                path_label = src.get("path")
            workflow, parse_err = _parse_workflow_payload(content)
            if parse_err:
                errors.append({"id": sid, "error": "invalid_json", "message": parse_err})
                continue
            sources.append({
                "id": sid,
                "kind": kind,
                "path": path_label,
                "name": name or ("JSON collé" if kind == "pasted" else sid),
                "workflow": workflow,
            })
        return sources, errors

    @r.get("/aih/repair/workflows")
    async def aih_repair_list_workflows_route(request):
        try:
            return web.json_response({"workflows": _list_workflow_files(_get_workflows_dir())})
        except Exception as e:
            logging.error(f"[Repair] list workflows error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/aih/repair/analyze")
    async def aih_repair_analyze_route(request):
        try:
            try:
                body = await request.json()
            except Exception:
                return web.json_response({"error": "corps JSON requis"}, status=400)
            sources, errors = _collect_sources(body, _get_workflows_dir())
            class_defs = _known_class_defs()

            def _analyze_sync():
                loaded = []
                for src in sources:
                    validation = _rw.validate_workflow(src["workflow"])
                    loaded.append({**src, "valid": not validation,
                                   "validation_errors": validation})
                analysis = _rw.analyze_sources(loaded, class_defs=class_defs)
                analysis["errors"] = errors
                return analysis

            # Analyse CPU/I-O offloadée dans un thread : ne bloque pas l'UI.
            import asyncio
            analysis = await asyncio.get_running_loop().run_in_executor(None, _analyze_sync)
            return web.json_response(analysis)
        except Exception as e:
            logging.error(f"[Repair] analyze error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/aih/repair/apply")
    async def aih_repair_apply_route(request):
        try:
            try:
                body = await request.json()
            except Exception:
                return web.json_response({"error": "corps JSON requis"}, status=400)
            sources, errors = _collect_sources(body, _get_workflows_dir())
            selected = body.get("selected") or []
            if not isinstance(selected, list):
                return web.json_response({"error": "selected doit être une liste"}, status=400)
            mode = body.get("mode") or "preview"
            if mode not in ("preview", "overwrite", "save_as"):
                return web.json_response({"error": "mode inconnu : %s" % mode}, status=400)
            save_as = body.get("save_as")
            class_defs = _known_class_defs()
            workflows_dir = _get_workflows_dir()

            def _apply_sync():
                results = []
                for src in sources:
                    repaired, report = _rw.apply_repairs(
                        src["workflow"], selected, class_defs=class_defs
                    )
                    entry = {
                        "id": src["id"],
                        "kind": src["kind"],
                        "name": src["name"],
                        "path": src["path"],
                        "summary": _rw.repair_summary(report),
                        "report": report,
                        "diff": _rw.diff_workflows(src["workflow"], repaired),
                        "valid": not report["new_validation_errors"],
                        "validation_errors": report["validation_after"],
                    }
                    if mode == "preview":
                        entry["repaired"] = repaired
                        results.append(entry)
                        continue

                    # Écriture : JAMAIS si la validation échoue sur une NOUVELLE erreur.
                    if report["new_validation_errors"]:
                        entry["written"] = False
                        entry["error"] = "validation_failed"
                        entry["message"] = (
                            "Réparation refusée : la validation a détecté %d nouvelle(s) "
                            "incohérence(s) — le fichier n'a PAS été modifié."
                            % len(report["new_validation_errors"])
                        )
                        results.append(entry)
                        continue

                    if mode == "overwrite":
                        if not src.get("path"):
                            entry["written"] = False
                            entry["error"] = "not_a_file"
                            entry["message"] = "Écraser n'est possible que pour un workflow sauvegardé."
                            results.append(entry)
                            continue
                        dest = _resolve_workflow_path(workflows_dir, src["path"])
                    else:  # save_as
                        target_name = src.get("save_as") or save_as
                        if not target_name:
                            entry["written"] = False
                            entry["error"] = "missing_name"
                            entry["message"] = "Nom de fichier manquant pour « Enregistrer sous »."
                            results.append(entry)
                            continue
                        dest = _resolve_workflow_path(workflows_dir, target_name)
                    if dest is None:
                        entry["written"] = False
                        entry["error"] = "invalid_path"
                        entry["message"] = "Destination invalide (doit être un .json sous workflows/)."
                        results.append(entry)
                        continue
                    backup = _atomic_write_json(dest, repaired, make_backup=True)
                    entry["written"] = True
                    entry["dest"] = os.path.relpath(dest, workflows_dir).replace(os.sep, "/")
                    entry["backup"] = (
                        os.path.relpath(backup, workflows_dir).replace(os.sep, "/")
                        if backup else None
                    )
                    results.append(entry)
                return results

            # Réparation + écritures offloadées dans un thread : ne bloque pas l'UI.
            import asyncio
            results = await asyncio.get_running_loop().run_in_executor(None, _apply_sync)
            return web.json_response({
                "mode": mode,
                "selected": selected,
                "results": results,
                "errors": errors,
            })
        except Exception as e:
            logging.error(f"[Repair] apply error: {e}")
            return web.json_response({"error": str(e)}, status=500)


# GROUPE 4 — Models SFTP chunked + fingerprint & Custom Nodes

def _register_models_group(r):
    """Routes /api/aih/models/* (via aih.model_manager) et /api/aih/custom-nodes*
    (via aih.custom_nodes_manager). Contrats identiques à la source AI-Helper ;
    les transferts SFTP (paramiko) et HTTP sont lancés dans un executor pour ne
    jamais bloquer l'event loop aiohttp."""

    from aih import model_manager as _model_mgr
    from aih import custom_nodes_manager as _custom_nodes_mgr

    # ── Custom nodes (workflow sharing : liste + install) ──────────────

    @r.get("/api/aih/custom-nodes")
    async def aih_list_custom_nodes(request):
        try:
            nodes = _custom_nodes_mgr._get_installed_custom_nodes()
            return web.json_response({"nodes": nodes})
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] custom-nodes error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/api/aih/custom-nodes/install")
    async def aih_install_node(request):
        try:
            body = await request.json()
            git_url = body.get("git_url", "").strip()
            name = body.get("name", "").strip()
            if not git_url:
                return web.json_response({"error": "git_url required"}, status=400)
            import asyncio as _aio
            import functools as _ft
            loop = _aio.get_event_loop()
            result = await loop.run_in_executor(
                None, _ft.partial(_custom_nodes_mgr._install_custom_node, git_url, name)
            )
            status = 200 if result["success"] else 400
            return web.json_response(result, status=status)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] install-node error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    # ── Models : listes locale / distante ──────────────────────────────

    @r.get("/api/aih/models/list")
    async def aih_list_models(request):
        try:
            import asyncio as _aio
            import functools as _ft
            loop = _aio.get_event_loop()
            models = await loop.run_in_executor(None, _model_mgr.list_local_models)
            return web.json_response(models)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] models-list error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/api/aih/models/remote")
    async def aih_list_remote_models(request):
        """Proxy : liste les modèles distants depuis le backend AIH."""
        try:
            page = int(request.query.get('page', 1))
            limit = int(request.query.get('limit', 50))
            type_filter = request.query.get('type', '') or None
            search = request.query.get('search', '') or None
            sort = request.query.get('sort', 'created_at')
            order = request.query.get('order', 'desc')
        except (ValueError, TypeError):
            return web.json_response({'error': 'Paramètres invalides'}, status=400)

        import asyncio as _aio
        import functools as _ft
        loop = _aio.get_event_loop()
        data = await loop.run_in_executor(
            None, _ft.partial(
                _model_mgr.list_remote_models,
                page, limit, type_filter, search, sort, order
            )
        )
        return web.json_response(data)

    @r.get("/api/aih/models/local")
    async def aih_list_local_models(request):
        """Liste les modèles locaux (scan du dossier models/ de ComfyUI)."""
        try:
            type_filter = request.query.get('type', '') or None
            search = request.query.get('search', '') or None
        except (ValueError, TypeError):
            return web.json_response({'error': 'Paramètres invalides'}, status=400)

        import asyncio as _aio
        import functools as _ft
        loop = _aio.get_event_loop()
        models = await loop.run_in_executor(
            None, _ft.partial(
                _model_mgr.list_local_models,
                type_filter=type_filter, search=search
            )
        )
        return web.json_response({'items': models, 'total': len(models)})

    # ── Models : check d'existence AVANT upload + upload (chunked/SFTP) ─

    @r.post("/api/aih/models/check")
    async def aih_check_models(request):
        """Check PAR LOT d'existence serveur AVANT upload (modale pré-upload).

        Corps : {"items": [{"path": chemin local, "type": type ComfyUI}, ...]}
        Réponse 200 : {"ok": bool, "error": str|null, "items": [...]} — contrat
        exact dans ``aih.model_manager.check_models_on_server``. Un ``ok=false``
        (serveur non configuré / injoignable) n'est PAS une erreur bloquante :
        le front retombe sur l'upload normal (dédup serveur), mais distingue
        désormais les fichiers ignorés d'un vrai transfert.
        """
        try:
            body = await request.json()
            items = body.get("items", [])
            if not isinstance(items, list) or not items:
                return web.json_response(
                    {"ok": False, "error": "items (liste non vide) requis", "items": []},
                    status=400,
                )
            if len(items) > 200:
                return web.json_response(
                    {"ok": False, "error": "Maximum 200 items par requête", "items": []},
                    status=400,
                )
            import asyncio as _aio
            import functools as _ft
            loop = _aio.get_event_loop()
            result = await loop.run_in_executor(
                None, _ft.partial(_model_mgr.check_models_on_server, items)
            )
            return web.json_response(result)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] check-models error: {e}")
            return web.json_response({"ok": False, "error": str(e), "items": []}, status=500)

    @r.post("/api/aih/models/upload")
    async def aih_upload_model(request):
        try:
            body = await request.json()
            filepath = body.get("path", "")
            file_type = body.get("type", "model")
            # Écrasement EXPLICITE choisi dans la modale de pré-upload :
            # le drapeau est transmis tel quel à model_manager, qui saute alors
            # la déduplication (coché = les octets sont réellement renvoyés).
            overwrite = bool(body.get("overwrite", False))
            if not filepath or not os.path.isfile(filepath):
                return web.json_response({"error": "path required and must exist"}, status=400)
            # Lancer l'upload dans un thread pour ne pas bloquer l'event loop
            import asyncio as _aio
            import functools as _ft
            loop = _aio.get_event_loop()
            result = await loop.run_in_executor(
                None, _ft.partial(_model_mgr.upload_model_to_server, filepath, file_type,
                                  overwrite=overwrite)
            )
            status = 200 if result["success"] else 400
            return web.json_response(result, status=status)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] upload-model error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/api/aih/models/upload/progress")
    async def aih_upload_progress(request):
        try:
            filepath = request.query.get("path", "")
            if not filepath:
                return web.json_response({"error": "path required"}, status=400)
            p = _model_mgr.get_upload_progress(filepath)
            if p is None:
                return web.json_response(None, status=200)
            return web.json_response(p)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] upload-progress error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    # ── Models : fingerprint (déduplication head/tail) ─────────────────

    @r.post("/api/aih/models/fingerprint")
    async def aih_fingerprint_model(request):
        try:
            body = await request.json()
            filepath = body.get("path", "")
            if not filepath or not os.path.isfile(filepath):
                return web.json_response({"error": "path required and must exist"}, status=400)
            fp = _model_mgr._compute_fingerprint(filepath)
            if fp:
                return web.json_response(fp)
            return web.json_response({"error": "fingerprint failed"}, status=500)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] fingerprint error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    # ── Models : download (SFTP direct ou HTTP fallback) + progression ──

    @r.get("/api/aih/models/download/progress")
    async def aih_download_progress(request):
        try:
            upload_id = request.query.get("upload_id", "")
            if not upload_id:
                return web.json_response({"error": "upload_id required"}, status=400)
            p = _model_mgr.get_download_progress(upload_id)
            if p is None:
                return web.json_response(None, status=200)
            return web.json_response(p)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] download-progress error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/api/aih/models/download")
    async def aih_download_model(request):
        try:
            body = await request.json()
            upload_id = body.get("upload_id", "")
            filename = body.get("filename", "")
            file_type = body.get("type", "model")
            dest_path = body.get("dest_path", None)
            if not upload_id or not filename:
                return web.json_response({"error": "upload_id and filename required"}, status=400)
            import asyncio as _aio
            import functools as _ft
            loop = _aio.get_event_loop()
            result = await loop.run_in_executor(
                None, _ft.partial(_model_mgr.download_model_from_server, upload_id, filename, file_type, dest_path)
            )
            status = 200 if result["success"] else 400
            return web.json_response(result, status=status)
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] download-model error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/api/aih/models/download/cancel")
    async def aih_cancel_download(request):
        """Annule le download en cours pour ``upload_id`` (cooperatif).

        Le transfert est en cours dans l'executor : cette route ne fait que
        poser un drapeau consulte par la boucle de streaming (HTTP ou callback
        SFTP). Le handler du download abandonne alors, supprime le ``.part`` et
        repond ``{success: false, cancelled: true, error: 'Téléchargement
        annulé'}``. Idempotente : un id inconnu repond ok sans effet.
        """
        try:
            body = await request.json()
            upload_id = body.get("upload_id", "")
            if not upload_id:
                return web.json_response({"error": "upload_id required"}, status=400)
            _model_mgr.request_download_cancel(upload_id)
            return web.json_response({"ok": True})
        except Exception as e:
            import logging as _log
            _log.exception(f"[AIH] download-cancel error: {e}")
            return web.json_response({"error": str(e)}, status=500)



# GROUPE 5 — Mode miroir local (status, /aih/local/api/*, embeddings, music3,
# frontend statique) + démarrage du moteur de synchronisation.

def _load_local_modules():
    """Importe store, sync_engine et embedding_engine du socle aih/.

    Imports absolus standard (le bootstrap sys.path du __init__.py racine
    garantit un module unique pack-wide). Défensif : chaque import est
    indépendant, un échec laisse None et le groupe « local » dégrade son
    comportement (comme la source AI-Helper qui chargeait ces modules par
    importlib avec fallback None).
    """
    store_mod = sync_mod = emb_mod = None
    try:
        from aih import store as store_mod
    except Exception as e:
        logging.warning(f"[AIH-Routes] store indisponible : {e}")
    try:
        from aih import sync_engine as sync_mod
    except Exception as e:
        logging.warning(f"[AIH-Routes] sync_engine indisponible : {e}")
    try:
        from aih import embedding_engine as emb_mod
    except Exception as e:
        logging.warning(f"[AIH-Routes] embedding_engine indisponible : {e}")
    return store_mod, sync_mod, emb_mod


def _register_local_group(r):
    """Routes /aih/local/* — mode miroir local complet.

    Portage fidèle des routes inline d'AI-Helper :
      - GET /aih/local/status                     état store+sync (jamais d'exception)
      - GET /aih/local/api/music3/manifest        manifest.json local
      - GET /aih/local/api/music3/reference/{..}  contenu texte d'une référence
      - GET /aih/local/api/search/semantic        recherche sémantique keywords
      - GET|POST /aih/local/api/embeddings/*      état/build/progression
      - GET /aih/local/                           frontend site (index.html)
      - GET /aih/local/css/{..} | js/{..} | favicon{..}  assets statiques
      - GET /api/... non : /aih/local/api/{sections,subsections,stats,keywords,
            filters,elements-presets,styles,prompts/templates}   lecture miroirs
      - GET /aih/local/api/sync/{outbox,conflicts,retry}          outbox/conflits

    Le moteur de synchronisation daemon (sync_engine.start_sync_engine) est
    démarré par register() après ce groupe, reproduisant le comportement de
    fin de chargement de la source (idempotent ; sans api_key il ne fait
    qu'ignorer les cycles).
    """
    _store, _sync, _emb = _load_local_modules()
    if _store is None:
        logging.warning("[AIH-Routes] Groupe 'local' ignoré : store SQLite indisponible.")
        return

    # ── Route statut local (store SQLite + sync engine) ────────────────
    # GET /aih/local/status → état du mode local. La route doit être robuste
    # et ne JAMAIS bloquer l'event loop : lectures avec timeout court,
    # try/except large, valeurs par défaut si le store échoue.

    @r.get("/aih/local/status")
    async def aih_local_status_route(request):
        """État du mode local (store + sync engine + music3).

        Quand sync_engine.get_sync_status() est dispo, on fusionne son JSON
        (server_reachable, last_sync, pending_sync, conflicts, store_version,
        music3_last_updated) avec le contrat historique de la route (mode,
        etc.). Sinon fallback sur le store direct. Ne lève JAMAIS.
        """
        conn = None
        try:
            status = {}
            if _sync is not None and hasattr(_sync, "get_sync_status"):
                status = _sync.get_sync_status() or {}

            if not status:
                # Fallback store direct (sync_engine absent ou à vide).
                conn = _store.get_conn()
                # Timeout court : la base peut être verrouillée par le thread
                # de sync — on ne veut pas bloquer ici.
                conn.execute("PRAGMA busy_timeout=1000")
                _store.init_store(conn)

                last_updated = _store.get_meta(conn, "sync.last_updated")
                reachable_raw = _store.get_meta(conn, "sync.server_reachable")
                schema_raw = _store.get_meta(conn, "schema_version")

                store_version = 1
                if schema_raw:
                    try:
                        store_version = int(str(schema_raw).strip())
                    except (ValueError, TypeError):
                        store_version = 1

                if reachable_raw is not None:
                    server_reachable = str(reachable_raw).strip().lower() in (
                        "1", "true", "ok", "yes", "reachable"
                    )
                else:
                    # Pas de flag explicite : une sync réussie implique que
                    # le serveur était joignable à ce moment-là.
                    server_reachable = bool(last_updated)

                status = {
                    "server_reachable": server_reachable,
                    "last_sync": last_updated or None,
                    "pending_sync": 0,
                    "conflicts": 0,
                    "store_version": store_version,
                    "music3_last_updated": None,
                }

            # Fusion avec le contrat JSON historique de la route.
            return web.json_response({
                "mode": "local",
                "server_reachable": bool(status.get("server_reachable", False)),
                "last_sync": status.get("last_sync") or None,
                "pending_sync": int(status.get("pending_sync") or 0),
                "conflicts": int(status.get("conflicts") or 0),
                "store_version": int(status.get("store_version") or 1),
                "music3_last_updated": status.get("music3_last_updated") or None,
            })
        except Exception as e:
            # Ne jamais casser la route : retour d'un état minimal.
            return web.json_response({
                "mode": "local",
                "server_reachable": False,
                "last_sync": None,
                "pending_sync": 0,
                "conflicts": 0,
                "store_version": 1,
                "error": str(e),
            })
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    # ── Routes lecture locale music3 (miroir écrit par sync_engine) ────

    def _music3_paths():
        """Retourne (music3_dir, refs_dir) ou (None, None) si indispo.

        ⚠️ Emplacement HISTORIQUE conservé (PLAN_FUSION.md §3.9) : les refs
        music3 vivent sous user/default/aihelper/data/music3/ (layout pré-aih/
        d'AI-Helper), PAS sous user/default/aih/. holaf_user_paths résout
        désormais ce dossier (nouvelle racine après migration, ancien
        emplacement sinon) : la migration des données music3 est ainsi suivie.
        """
        try:
            music3_dir = _user_paths.resolved_music3_dir()
            return music3_dir, os.path.join(music3_dir, "references")
        except Exception:
            return None, None

    @r.get("/aih/local/api/music3/manifest")
    async def aih_music3_manifest_route(request):
        """JSON du manifest local music3, ou 404 si absent."""
        try:
            music3_dir, _refs = _music3_paths()
            if not music3_dir:
                return web.json_response({"error": "not found"}, status=404)
            manifest_path = os.path.join(music3_dir, "manifest.json")
            if not os.path.isfile(manifest_path):
                return web.json_response({"error": "not found"}, status=404)
            with open(manifest_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return web.json_response(data)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/local/api/music3/reference/{path:.*}")
    async def aih_music3_reference_route(request):
        """Contenu texte d'une référence music3 locale (anti path-traversal).

        Le chemin résolu doit rester sous base.resolve() (sinon 403), et le
        fichier doit exister (sinon 404). mimetype text/plain.
        """
        from pathlib import Path as _Path
        try:
            relpath = request.match_info.get("path", "")
            _music3_dir, refs_dir = _music3_paths()
            if not refs_dir:
                return web.json_response({"error": "not found"}, status=404)
            base = _Path(refs_dir).resolve()
            target = (base / relpath).resolve()
            # Anti path-traversal : le fichier doit rester sous refs_dir.
            if os.path.commonpath([str(base), str(target)]) != str(base):
                return web.json_response({"error": "forbidden"}, status=403)
            if not target.is_file():
                return web.json_response({"error": "not found"}, status=404)
            with open(target, "r", encoding="utf-8") as f:
                content = f.read()
            return web.Response(text=content, content_type="text/plain")
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    # ── Recherche sémantique locale (embedding_engine) ──────────────────

    def _embedding_rows(rows):
        """Rows [{"id", "text"}] pour compute_all depuis le miroir keywords."""
        out = []
        for row in rows:
            if row.get("id") is None:
                continue
            text = " ".join(
                filter(None, [row.get("keyword"), row.get("description")])
            ).strip()
            out.append({"id": row.get("id"), "text": text})
        return out

    def _keyword_result(row, score):
        """Dictionnaire résultat ({id, keyword, description, ..., score})."""
        return {
            "id": row.get("id"),
            "keyword": row.get("keyword") or "",
            "description": row.get("description") or "",
            "section_title": row.get("section_title") or "",
            "subsection_title": row.get("subsection_title") or "",
            "nsfw": int(row.get("nsfw") or 0),
            "score": round(float(score or 0.0), 4),
        }

    def _building_flag(raw):
        return str(raw or "").strip().lower() in ("1", "true", "ok", "yes")

    def _start_embedding_build(emb_rows):
        """Lance compute_all('keyword', emb_rows) en thread daemon.

        Marque meta 'embedding.building'='1' et enregistre la progression dans
        meta 'embedding.progress' (JSON {done,total}). Retourne le nombre de
        rows à traiter (0 si le moteur est indisponible).
        """
        import threading as _threading
        if _emb is None:
            return 0
        emb_rows = [row for row in (emb_rows or []) if row.get("id") is not None]
        total = len(emb_rows)
        if total == 0:
            return 0

        def _write_progress(conn, done, total_):
            _store.set_meta(
                conn, "embedding.progress",
                json.dumps({"done": int(done), "total": int(total_)}),
            )

        def _progress_cb(done, total_):
            try:
                conn = _store.get_conn()
                try:
                    _write_progress(conn, done, total_)
                finally:
                    conn.close()
            except Exception:
                pass

        def _worker():
            done = 0
            try:
                done = _emb.compute_all("keyword", emb_rows, progress_cb=_progress_cb) or 0
            except Exception:
                done = 0
            finally:
                # Toujours lever le flag building + progress final.
                try:
                    conn = _store.get_conn()
                    try:
                        _store.set_meta(conn, "embedding.building", "0")
                        _write_progress(conn, done, total)
                    finally:
                        conn.close()
                except Exception:
                    pass

        # Statut "building" immédiat (avant le démarrage du thread).
        try:
            conn = _store.get_conn()
            try:
                _store.set_meta(conn, "embedding.building", "1")
                _write_progress(conn, 0, total)
            finally:
                conn.close()
        except Exception:
            pass

        t = threading.Thread(target=_worker, name="aih-embedding-build", daemon=True)
        t.start()
        return total

    @r.get("/aih/local/api/search/semantic")
    async def aih_local_search_semantic_route(request):
        """Recherche sémantique locale dans le miroir keywords.

        q obligatoire (400 si vide). Moteur prêt → embedding_engine.search()
        avec lazy build en arrière-plan ; sinon fallback LIKE SQL (score 0).
        Filtres nsfw / section appliqués après coup, tri par score desc.
        """
        try:
            q = (request.query.get("q") or "").strip()
            if not q:
                return web.json_response({"error": "q required"}, status=400)
            try:
                limit = int(request.query.get("limit", 50))
            except (TypeError, ValueError):
                return web.json_response({"error": "limit invalide"}, status=400)
            if limit < 0:
                limit = 50
            nsfw = (request.query.get("nsfw") or "").strip()
            section = (request.query.get("section") or "").strip()
            try:
                min_score = float(
                    request.query.get("min_confidence")
                    or request.query.get("confidence")
                    or 0
                )
            except (TypeError, ValueError):
                return web.json_response({"error": "confidence invalide"}, status=400)

            conn = _store.get_conn()
            try:
                rows = _store.list_mirror(conn, "keywords", {})
            finally:
                conn.close()

            by_id = {}
            for row in rows:
                try:
                    by_id[int(row.get("id"))] = row
                except (TypeError, ValueError):
                    continue

            results = []
            eng_ready = bool(
                _emb is not None and getattr(_emb, "is_ready", lambda: False)()
            )

            if eng_ready:
                hits = _emb.search("keyword", q, limit, min_score)
                if not hits:
                    # Build paresseux : aucun embedding pour ce fingerprint ?
                    fp = _emb.get_fingerprint()
                    conn = _store.get_conn()
                    try:
                        count = conn.execute(
                            "SELECT COUNT(*) AS c FROM local_embeddings "
                            "WHERE entity_type = 'keyword' "
                            "AND model_fingerprint = ?",
                            (fp,),
                        ).fetchone()["c"]
                    finally:
                        conn.close()
                    emb_rows = _embedding_rows(rows)
                    if int(count or 0) == 0 and emb_rows:
                        _start_embedding_build(emb_rows)
                        return web.json_response({"building": True, "results": []})
                for h in hits:
                    row = by_id.get(h.get("id"))
                    if row is None:
                        continue
                    results.append(_keyword_result(row, h.get("score")))
            else:
                # Fallback : recherche LIKE simple sur le store, score 0.
                like = q.lower()
                for row in rows:
                    hay = " ".join(
                        str(row.get(k) or "")
                        for k in ("keyword", "description", "section_title", "subsection_title")
                    ).lower()
                    if like in hay:
                        results.append(_keyword_result(row, 0.0))

            # Filtres nsfw / section (si fournis).
            if nsfw in ("0", "1"):
                target = int(nsfw)
                results = [x for x in results if int(x.get("nsfw") or 0) == target]
            if section:
                sections = [s.strip() for s in section.split(",") if s.strip()]
                if sections:
                    results = [
                        x for x in results
                        if str(x.get("section_title") or "").strip() in sections
                        or str(by_id.get(x.get("id"), {}).get("section_id") or "").strip() in sections
                    ]

            results.sort(key=lambda x: x.get("score") or 0, reverse=True)
            return web.json_response(results[:limit])
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/local/api/embeddings/status")
    async def aih_local_embeddings_status_route(request):
        """État du moteur d'embeddings local (config meta + compteur)."""
        try:
            conn = _store.get_conn()
            try:
                total = conn.execute(
                    "SELECT COUNT(*) AS c FROM local_embeddings"
                ).fetchone()["c"]
                cfg_raw = _store.get_meta(conn, "embedding.config")
                building_raw = _store.get_meta(conn, "embedding.building", "0")
            finally:
                conn.close()
            cfg = {}
            if cfg_raw:
                try:
                    cfg = json.loads(cfg_raw)
                except (TypeError, ValueError):
                    cfg = {}
            ready = False
            if _emb is not None:
                try:
                    ready = bool(_emb.is_ready())
                except Exception:
                    ready = False
            return web.json_response({
                "source": cfg.get("source") if cfg else None,
                "model_name": cfg.get("model_name") if cfg else None,
                "dim": int(cfg.get("dim") or 0) if cfg else 0,
                "fingerprint": cfg.get("fingerprint") if cfg else None,
                "ready": ready,
                "total": int(total or 0),
                "building": _building_flag(building_raw),
            })
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/aih/local/api/embeddings/build")
    async def aih_local_embeddings_build_route(request):
        """Lance compute_all('keyword', rows) en thread daemon (non bloquant)."""
        try:
            conn = _store.get_conn()
            try:
                rows = _store.list_mirror(conn, "keywords", {})
            finally:
                conn.close()
            total = _start_embedding_build(_embedding_rows(rows))
            return web.json_response({"started": True, "total": total})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/local/api/embeddings/progress")
    async def aih_local_embeddings_progress_route(request):
        """Progression du build en cours (meta embedding.progress)."""
        try:
            conn = _store.get_conn()
            try:
                building_raw = _store.get_meta(conn, "embedding.building", "0")
                prog_raw = _store.get_meta(conn, "embedding.progress")
            finally:
                conn.close()
            building = _building_flag(building_raw)
            done = 0
            total = 0
            if prog_raw:
                try:
                    prog = json.loads(prog_raw)
                    done = int(prog.get("done") or 0)
                    total = int(prog.get("total") or 0)
                except (TypeError, ValueError):
                    pass
            return web.json_response({
                "building": building,
                "done": done,
                "total": total,
            })
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    # ── Frontend local (routes statiques /aih/local/*) ─────────────────
    # Le site frontend (copié dans <pack>/aih_frontend/) est servi depuis
    # ComfyUI en mode local : index + assets css/js + favicon. Anti
    # path-traversal via realpath containment. Même logique de réécriture
    # que la source : le backend Flask servait le site à la racine (assets
    # en absolu /css/... et /js/...) → on préfixe à la volée pour index.html.
    # Aucun autre chemin absolu codé n'existe dans les assets (vérifié :
    # seuls /css/app.css et /js/app-*.js sont référencés depuis index.html ;
    # les appels API du JS basculent sur /aih/local/api en mode local).

    _frontend_dir = os.path.join(_PACK_ROOT, "aih_frontend")
    _frontend_base = os.path.realpath(_frontend_dir)

    def _frontend_file(relpath):
        """Résout <aih_frontend>/<relpath> (None si absent ou hors base)."""
        from pathlib import Path as _P
        try:
            base = _P(_frontend_base)
            target = (base / relpath).resolve()
            if os.path.commonpath([str(base), str(target)]) != str(base):
                return None
            if not target.is_file():
                return None
            return str(target)
        except Exception:
            return None

    @r.get("/aih/local/")
    async def aih_local_index_route(request):
        """Sert aih_frontend/index.html (assets absolus réécrits en /aih/local/)."""
        try:
            idx = os.path.join(_frontend_dir, "index.html")
            if not os.path.isfile(idx):
                return web.json_response({"error": "not found"}, status=404)
            with open(idx, "r", encoding="utf-8") as f:
                html = f.read()
            # Réécriture identique à la source (backend Flask = racine).
            html = html.replace('href="/css/', 'href="/aih/local/css/')
            html = html.replace('src="/js/', 'src="/aih/local/js/')
            return web.Response(text=html, content_type="text/html")
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/local/css/{path:.*}")
    async def aih_local_css_route(request):
        """Sert un fichier CSS du frontend (mime text/css)."""
        try:
            relpath = request.match_info.get("path", "")
            if not relpath:
                return web.json_response({"error": "not found"}, status=404)
            path = _frontend_file(os.path.join("css", relpath))
            if path is None:
                return web.json_response({"error": "not found"}, status=404)
            with open(path, "r", encoding="utf-8") as f:
                content = f.read()
            return web.Response(text=content, content_type="text/css")
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/local/js/{path:.*}")
    async def aih_local_js_route(request):
        """Sert un fichier JS du frontend (mime application/javascript)."""
        try:
            relpath = request.match_info.get("path", "")
            if not relpath:
                return web.json_response({"error": "not found"}, status=404)
            path = _frontend_file(os.path.join("js", relpath))
            if path is None:
                return web.json_response({"error": "not found"}, status=404)
            with open(path, "r", encoding="utf-8") as f:
                content = f.read()
            return web.Response(text=content, content_type="application/javascript")
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    @r.get("/aih/local/favicon{rest:.*}")
    async def aih_local_favicon_route(request):
        """Sert le favicon du frontend s'il existe (ico/png/svg)."""
        try:
            rest = request.match_info.get("rest", "")
            name = ("favicon" + rest).strip("/") or "favicon.ico"
            path = _frontend_file(name)
            if path is None:
                return web.json_response({"error": "not found"}, status=404)
            with open(path, "rb") as f:
                content = f.read()
            low = name.lower()
            if low.endswith(".png"):
                ctype = "image/png"
            elif low.endswith(".svg"):
                ctype = "image/svg+xml"
            else:
                ctype = "image/x-icon"
            return web.Response(body=content, content_type=ctype)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    # ── Proxy JSON local (lecture du store) ────────────────────────────
    # Endpoints /aih/local/api/* : mêmes contrats JSON que le backend Flask,
    # mais lus depuis les tables miroirs du store SQLite local.

    def _local_conn():
        """Ouvre une connexion store (init_store défensif)."""
        conn = _store.get_conn()
        try:
            _store.init_store(conn)
        except Exception:
            pass
        return conn

    def _local_decode(v):
        """Réhydrate un JSON dict/list stocké en texte (best-effort)."""
        if not isinstance(v, str):
            return v
        s = v.strip()
        if not s or s[0] not in "[{":
            return v
        try:
            d = json.loads(s)
        except (TypeError, ValueError):
            return v
        return d if isinstance(d, (dict, list)) else v

    def _local_decode_row(row):
        return {k: _local_decode(v) for k, v in row.items()}

    @r.get("/aih/local/api/sections")
    async def aih_local_api_sections_route(request):
        """Liste des sections (dédupliquée sur section_id)."""
        conn = None
        try:
            conn = _local_conn()
            seen = {}
            for row in _store.list_mirror(conn, "keywords", {}):
                sid = row.get("section_id")
                if sid is None or str(sid).strip() == "":
                    continue
                sid = str(sid)
                if sid in seen:
                    seen[sid]["total"] = seen[sid]["total"] + 1
                    seen[sid]["nsfw_count"] = seen[sid]["nsfw_count"] + int(row.get("nsfw") or 0)
                else:
                    seen[sid] = {
                        "section_id": sid,
                        "section_title": row.get("section_title") or "",
                        "total": 1,
                        "nsfw_count": int(row.get("nsfw") or 0),
                    }
            items = [seen[k] for k in sorted(seen)]
            return web.json_response(items)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/subsections")
    async def aih_local_api_subsections_route(request):
        """Liste des sous-sections dédupliquées (filtre ?section=)."""
        conn = None
        try:
            section = (request.query.get("section") or "").strip()
            sections = [s.strip() for s in section.split(",") if s.strip()] if section else None
            conn = _local_conn()
            seen = {}
            for row in _store.list_mirror(conn, "keywords", {}):
                sid = row.get("subsection_id")
                if sid is None or str(sid).strip() == "":
                    continue
                if sections and str(row.get("section_id") or "").strip() not in sections:
                    continue
                sid = str(sid)
                if sid in seen:
                    seen[sid]["total"] = seen[sid]["total"] + 1
                else:
                    seen[sid] = {
                        "subsection_id": sid,
                        "subsection_title": row.get("subsection_title") or "",
                        "total": 1,
                    }
            items = [seen[k] for k in sorted(seen)]
            return web.json_response(items)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/stats")
    async def aih_local_api_stats_route(request):
        """Statistiques globales (total / nsfw / public)."""
        conn = None
        try:
            conn = _local_conn()
            rows = _store.list_mirror(conn, "keywords", {})
            total = len(rows)
            nsfw = sum(1 for row in rows if int(row.get("nsfw") or 0) == 1)
            public = sum(1 for row in rows if str(row.get("privacy_status") or "").strip() == "public")
            sections = set(
                str(row.get("section_id") or "").strip()
                for row in rows if row.get("section_id") not in (None, "")
            )
            subsections = set(
                str(row.get("subsection_id") or "").strip()
                for row in rows if row.get("subsection_id") not in (None, "")
            )
            return web.json_response({
                "total": total,
                "nsfw": nsfw,
                "nsfw_total": nsfw,
                "public": public,
                "section_count": len(sections),
                "subsection_count": len(subsections),
                "generated_total": 0,
            })
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/keywords")
    async def aih_local_api_keywords_route(request):
        """Liste des keywords filtrés (q / q_neg / section / subsection / nsfw / limit)."""
        conn = None
        try:
            q = (request.query.get("q") or "").strip().lower()
            q_neg = (request.query.get("q_neg") or "").strip().lower()
            nsfw = (request.query.get("nsfw") or "").strip()
            section = (request.query.get("section") or "").strip()
            subsection = (request.query.get("subsection") or "").strip()
            limit_raw = (request.query.get("limit") or "").strip()
            limit = None
            if limit_raw:
                try:
                    limit = int(limit_raw)
                except (TypeError, ValueError):
                    return web.json_response({"error": "limit invalide"}, status=400)
                if limit < 0:
                    limit = None
            sections = [s.strip() for s in section.split(",") if s.strip()] if section else None
            subsections = [s.strip() for s in subsection.split(",") if s.strip()] if subsection else None

            conn = _local_conn()
            out = []
            for row in _store.list_mirror(conn, "keywords", {}):
                kw = row.get("keyword") or ""
                desc = row.get("description") or ""
                sec_id = str(row.get("section_id") or "").strip()
                sec_title = str(row.get("section_title") or "").strip()
                sub_id = str(row.get("subsection_id") or "").strip()
                sub_title = str(row.get("subsection_title") or "").strip()
                kw_nsfw = int(row.get("nsfw") or 0)
                hay = " ".join([kw, desc, sec_title, sub_title]).lower()
                if q and q not in hay:
                    continue
                if q_neg and q_neg in hay:
                    continue
                if nsfw in ("0", "1") and kw_nsfw != int(nsfw):
                    continue
                if sections and sec_id not in sections and sec_title not in sections:
                    continue
                if subsections and sub_id not in subsections and sub_title not in subsections:
                    continue
                out.append({
                    "id": row.get("id"),
                    "keyword": kw,
                    "description": desc,
                    "section_id": sec_id,
                    "section_title": sec_title,
                    "subsection_id": sub_id,
                    "subsection_title": sub_title,
                    "nsfw": kw_nsfw,
                    "privacy_status": row.get("privacy_status") or "public",
                    "user_id": row.get("user_id"),
                })
            out.sort(key=lambda x: (x["section_id"], x["subsection_id"], x["keyword"]))
            if limit is not None:
                out = out[:limit]
            return web.json_response(out)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/filters")
    async def aih_local_api_filters_route(request):
        """Liste des saved_filters (exclut les deleted)."""
        conn = None
        try:
            conn = _local_conn()
            rows = _store.list_mirror(conn, "saved_filters", {})
            return web.json_response([_local_decode_row(row) for row in rows])
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/elements-presets")
    async def aih_local_api_elements_presets_route(request):
        """Liste des elements_presets."""
        conn = None
        try:
            conn = _local_conn()
            rows = _store.list_mirror(conn, "elements_presets", {})
            return web.json_response([_local_decode_row(row) for row in rows])
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/styles")
    async def aih_local_api_styles_route(request):
        """Liste des styles."""
        conn = None
        try:
            conn = _local_conn()
            rows = _store.list_mirror(conn, "styles", {})
            return web.json_response([_local_decode_row(row) for row in rows])
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/prompts/templates")
    async def aih_local_api_prompts_templates_route(request):
        """Liste des prompt_templates."""
        conn = None
        try:
            conn = _local_conn()
            rows = _store.list_mirror(conn, "prompt_templates", {})
            return web.json_response([_local_decode_row(row) for row in rows])
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    # ── Écritures en attente / conflits (outbox + miroirs) ─────────────
    # GET /aih/local/api/sync/outbox    → ops locales (pending/conflict/error)
    # GET /aih/local/api/sync/conflicts → lignes miroir en conflit
    # GET /aih/local/api/sync/retry     → flush manuel immédiat de l'outbox

    @r.get("/aih/local/api/sync/outbox")
    async def aih_local_sync_outbox_route(request):
        """Liste les écritures locales en attente (outbox, max 200).

        Contrat : {"items": [{id, entity_type, entity_client_id, op, status,
        attempts, last_error, created_at, client_updated_at}], "count": N}.
        Lecture directe de la table outbox via get_conn (pas list_mirror,
        qui ne connaît pas cette table).
        """
        conn = None
        try:
            conn = _local_conn()
            rows = conn.execute(
                "SELECT id, entity_type, entity_client_id, op, status, "
                "attempts, last_error, created_at, client_updated_at "
                "FROM outbox ORDER BY created_at DESC, id DESC LIMIT 200"
            ).fetchall()
            items = [dict(r) for r in rows]
            return web.json_response({"items": items, "count": len(items)})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/sync/conflicts")
    async def aih_local_sync_conflicts_route(request):
        """Liste les lignes miroir en conflit (toutes tables, agrégées).

        Contrat : {"items": [{table, client_id, id, sync_state, updated_at}],
        "count": N}. Chaque table est traitée en try/except : une table
        absente ou sans colonnes n'arrête pas la route.
        """
        conn = None
        try:
            conn = _local_conn()
            items = []
            tables = getattr(_store, "MIRROR_TABLES", ()) or ()
            for table in tables:
                try:
                    rows = conn.execute(
                        f"SELECT client_id, id, sync_state, updated_at "
                        f"FROM {table} WHERE sync_state = 'conflict'"
                    ).fetchall()
                except Exception:
                    continue  # table absente / schéma différent
                for row in rows:
                    items.append({
                        "table": table,
                        "client_id": row["client_id"],
                        "id": row["id"],
                        "sync_state": row["sync_state"],
                        "updated_at": row["updated_at"],
                    })
            return web.json_response({"items": items, "count": len(items)})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @r.get("/aih/local/api/sync/retry")
    async def aih_local_sync_retry_route(request):
        """Force un flush manuel immédiat de l'outbox (sync_engine).

        Appelle sync_engine.flush_outbox(api_url, api_key) dans un executor
        (flush synchrone/urllib → on ne bloque pas l'event loop). Retourne
        {"sent", "applied", "conflicts", "errors"} (+ auth/error).
        """
        try:
            if _sync is None:
                return web.json_response(
                    {"error": "sync_engine indisponible"}, status=500
                )
            api_url = api_key = None
            if hasattr(_sync, "_load_credentials"):
                try:
                    api_url, api_key = _sync._load_credentials()
                except Exception:
                    api_url = api_key = None
            if not api_url or not api_key:
                return web.json_response(
                    {"error": "credentials absentes (api_key / api_url non configurés)"},
                    status=400,
                )
            import asyncio as _aio
            import functools as _ft
            loop = _aio.get_event_loop()
            result = await loop.run_in_executor(
                None,
                _ft.partial(_sync.flush_outbox, api_url, api_key, 200),
            )
            if not isinstance(result, dict):
                result = {"sent": 0, "applied": 0, "conflicts": 0, "errors": 0}
            return web.json_response(result)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)


# GROUPE 6 — Connaissance des modèles (base de connaissance + validateur)

#: Clé de ``blobby.json`` qui active/désactive TOUTE la connaissance modèles.
MODEL_KNOWLEDGE_SETTING_KEY = "blobbyModelKnowledge"

#: Plafond d'entrées rendues par GET /aih/models/knowledge (borne les tokens).
MODEL_KNOWLEDGE_MAX_LIMIT = 200
MODEL_KNOWLEDGE_DEFAULT_LIMIT = 40


def _blobby_model_knowledge_enabled():
    """True par DÉFAUT : la connaissance modèles est activée d'origine.

    Un réglage absent (``blobby.json`` inexistant, jamais touché) vaut ACTIVÉ ;
    seules les valeurs explicitement fausses la coupent (``false``/``0``/
    ``off``/``no``/chaîne vide). Lecture AU MOMENT DE L'APPEL, jamais mise en
    cache : la désactivation prend effet immédiatement (le worker s'arrête).
    """
    try:
        value = _blobby_settings().get(MODEL_KNOWLEDGE_SETTING_KEY, True)
    except Exception as e:
        logging.warning(f"[AIH-Models] knowledge flag unreadable: {e}")
        return True
    if value is None:
        return True
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "0", "off", "no", "")
    return False


def _register_model_knowledge_group(r):
    """Groupe « connaissance des modèles » (base de connaissance + validateur).

    Trois routes, toutes CANTONNÉES dans un executor : la boucle d'événements
    n'attend jamais un accès disque ni une lecture SQLite. Aucune écriture dans
    ``models/`` — le scan est en lecture seule.
    """

    @r.get("/aih/models/knowledge")
    async def aih_models_knowledge_route(request):
        """Liste COMPACTE des connaissances (jamais ``metadata_json``).

        Réponse : ``{items: [{name, type, role, family, channels, vae_hint,
        te_hint}], total, omitted}``. ``limit`` est borné (défaut 40, max 200)
        pour que le résultat reste sous le plafond de troncature de Blobby.
        """
        try:
            type_filter = request.query.get("type", "") or None
            search = request.query.get("q", "") or None
            try:
                limit = int(request.query.get("limit", MODEL_KNOWLEDGE_DEFAULT_LIMIT))
            except (TypeError, ValueError):
                limit = MODEL_KNOWLEDGE_DEFAULT_LIMIT
            limit = max(1, min(limit, MODEL_KNOWLEDGE_MAX_LIMIT))
        except Exception:
            return web.json_response({"error": "Paramètres invalides"}, status=400)

        def _read():
            from aih import model_knowledge as _mk
            import sqlite3
            import holaf_database
            conn = sqlite3.connect(holaf_database.DB_PATH, timeout=30)
            try:
                _mk.ensure_model_knowledge_columns(conn)
                return _mk.fetch_model_knowledge(
                    conn, model_type=type_filter, search=search, limit=limit
                )
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

        try:
            import asyncio as _aio
            loop = _aio.get_event_loop()
            data = await loop.run_in_executor(None, _read)
            return web.json_response(data)
        except Exception as e:
            logging.exception(f"[AIH-Models] knowledge error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/aih/models/validate-stack")
    async def aih_models_validate_stack_route(request):
        """Valide la PILE de modèles d'un graphe (checkpoint / VAE / TE).

        Corps : ``{nodes: [{id, type, widgets|inputs|widgets_values}],
        links?: [...]}``. Réponse : ``{ok, issues, truncated, unverified,
        checked}`` où chaque issue porte ``severity``, ``code``, ``node_id``,
        ``message`` (français, court), ``expected`` et ``actual``.
        """
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        if not isinstance(body, dict) or not isinstance(body.get("nodes"), list):
            return web.json_response({"error": "nodes requis"}, status=400)

        def _validate():
            from aih import stack_validator
            return stack_validator.validate_stack(body)

        try:
            import asyncio as _aio
            loop = _aio.get_event_loop()
            data = await loop.run_in_executor(None, _validate)
            return web.json_response(data)
        except Exception as e:
            logging.exception(f"[AIH-Models] validate-stack error: {e}")
            return web.json_response({"error": str(e)}, status=500)

    @r.post("/aih/models/knowledge/scan")
    async def aih_models_knowledge_scan_route(request):
        """Empile un rescan MANUEL de la connaissance modèles (jamais synchrone).

        Réponse 200 ``{queued: true, worker: bool}`` ; 403 ``knowledge_disabled``
        quand le réglage produit est désactivé (dans ce cas AUCUNE tâche de fond
        ne tourne). La route ne lit aucun fichier de modèle : elle pose un jeton.
        """
        if not _blobby_model_knowledge_enabled():
            return web.json_response(
                {"error": "connaissance des modèles désactivée", "code": "knowledge_disabled"},
                status=403,
            )
        try:
            from aih import model_knowledge_worker as _worker
        except Exception as e:
            logging.exception(f"[AIH-Models] knowledge worker unavailable: {e}")
            return web.json_response(
                {"error": "worker indisponible", "code": "worker_unavailable"},
                status=500,
            )
        thread = _worker.ensure_worker()
        queued = _worker.request_rescan()
        return web.json_response({
            "queued": bool(queued),
            "worker": bool(thread is not None and thread.is_alive()),
        })


def start_sync_engine_if_available():
    """Démarre le moteur de synchronisation daemon (mode miroir local).

    Reproduit le comportement de fin de chargement de la source AI-Helper :
    thread daemon idempotent, cycles run_sync_once() toutes les 300 s, cycle
    simplement ignoré sans api_key. Échec = warning non bloquant.
    """
    try:
        from aih import sync_engine
        sync_engine.start_sync_engine()
        logging.info("[AIH-Routes] Sync engine started (local mirror mode)")
        return True
    except Exception as e:
        logging.warning(f"[AIH-Routes] Sync engine start failed: {e}")
        return False


def start_draw_tunnel_if_available():
    """Démarre le TUNNEL INVERSE PERMANENT dès le chargement du pack.

    Le tunnel (long-poll sortant vers AI-Helper, ``aih/draw_tunnel.py``) ne
    dépend PLUS d'une session de dessin : sans lui, AI-Helper n'a aucun chemin
    vers le pack (derrière un NAT son URL http privée est refusée → 403
    ``host_forbidden``) et le monitoring de l'app compagnon tombait en panne
    hors dessin. Idempotent (une seule tâche, même après un rechargement des
    nodes), JAMAIS bloquant : si les credentials manquent, on ne démarre rien
    et on journalise une fois ; si la boucle du serveur n'existe pas encore,
    un veilleur borné retente.
    """
    try:
        from aih import draw_tunnel
        etat = draw_tunnel.start()
        if etat.get("running"):
            logging.info("[AIH-Routes] Tunnel inverse permanent démarré")
        else:
            logging.info("[AIH-Routes] Tunnel inverse non démarré (%s)",
                         etat.get("reason") or "?")
        return True
    except Exception as e:
        logging.warning(f"[AIH-Routes] Tunnel inverse non démarré : {e}")
        return False



# POINT D'ENTRÉE — appelé une fois par le __init__.py racine
# ══════════════════════════════════════════════════════════════════════

def _register_mcp_group(r):
    """Passerelle MCP (transport + authentification + protocole JSON-RPC).

    Toute la logique vit dans ``aih/mcp_gateway.py`` : ce point d'entrée ne fait
    qu'enregistrer le groupe (POST /mcp, GET /mcp, GET /aih/mcp/status,
    POST /aih/mcp/enabled, POST /aih/mcp/token) sur la table de routes du
    PromptServer. ⚠️ Seule PREMIÈRE authentification applicative du pack :
    jeton Bearer stocké dans ``blobby.json`` (``blobbyMcpToken``).
    """
    from aih import mcp_gateway

    return mcp_gateway.enregistrer_routes(r)


def _register_minipaint_group(r):
    """miniPaint 5.0.1 servi same-origin (éditeur d'images du pack).

    Toute la logique vit dans ``aih/minipaint_routes.py`` : ce point d'entrée ne
    fait qu'enregistrer le groupe (GET /minipaint, GET /minipaint/,
    GET /minipaint/{filename:.*}) sur la table de routes du PromptServer.
    Aucune authentification applicative (même régime que les autres fichiers
    statiques du pack) et aucune route d'écriture (CSRF non concerné).
    """
    from aih import minipaint_routes

    total = minipaint_routes.enregistrer_routes(r)
    minipaint_routes.log_etat()
    return total


def _register_node_image_group(r):
    """Images de la node autonome « AIH Image Canvas » (AIHImageCanvas).

    La node ``AIHImageCanvas`` possède SON image : aucun lien avec la galerie
    du site web AI-Helper, aucun identifiant de média. Les fichiers vivent dans
    ``<user_root>/data/node_images/`` (nom de base seul, ``img_<alnum>.png``) et
    la logique (validation, conversion, résolution cible) vit dans
    ``aih/node_image.py`` — ici il n'y a que le transport HTTP :

      * ``GET  /aih/node-image/size``   → ``{width, height}`` de la résolution
        CIBLE (source unique = ``HolafResolutionPresetV2``) ; enregistré AVANT
        ``/aih/node-image/{name}`` pour ne jamais être capté par le motif ;
      * ``GET  /aih/node-image/{name}`` → l'image, ``Cache-Control: no-store`` ;
        les paramètres ``w``/``h``/``mode`` demandent une conversion À LA VOLÉE
        (l'éditeur s'ouvre TOUJOURS à la résolution cible) ; ``rev`` ne sert
        qu'au cache-busting côté client ;
      * ``POST /aih/node-image``        → multipart ``name`` + ``data`` (+ ``w``,
        ``h``, ``mode``) : validation (nom, magie PNG, dimensions, plafond
        d'octets), conversion SI les dimensions diffèrent de la cible, écriture
        ATOMIQUE, réponse ``{name, rev, width, height, mtime}`` ;
      * ``DELETE /aih/node-image/{name}`` → suppression (200/404).

    Écritures : la seule route POST du groupe est protégée par le middleware
    CSRF global du pack (same-host), comme les autres routes d'écriture.
    """
    from aih import node_image

    def _json_error(message, status):
        """Erreur JSON du groupe : jamais de corps mis en cache."""
        return web.json_response(
            {"error": message}, status=status, headers={"Cache-Control": "no-store"}
        )

    # ── 1. Résolution CIBLE (source unique : le backend) ────────────────
    # ⚠️ Enregistrée AVANT ``/aih/node-image/{name}`` : le motif de chemin
    # capturerait sinon « size » (aiohttp résout dans l'ordre d'enregistrement).
    @r.get("/aih/node-image/size")
    async def aih_node_image_size_route(request):
        """Résolution cible ``{width, height}`` pour les widgets de la node.

        Le front ne recalcule RIEN (aucune 2e source de vérité de la formule) :
        il appelle cette route au changement des widgets (debounce ~150 ms).
        """
        try:
            params = node_image.parse_resolution_params(request.query)
            width, height = node_image.target_size(**params)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-NodeImage] résolution cible indisponible")
            return _json_error(f"résolution cible indisponible : {exc}", 500)
        return web.json_response(
            {"width": width, "height": height},
            headers={"Cache-Control": "no-store"},
        )

    # ── 2. Lecture de l'image (avec conversion à la volée) ──────────────
    @r.get("/aih/node-image/{name}")
    async def aih_node_image_get_route(request):
        """Image de la node : ``image/png``, ``no-store``, 403/404 explicites."""
        name = request.match_info.get("name", "")
        try:
            path = node_image.path_for(name)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        if not os.path.isfile(path):
            return _json_error("image introuvable", 404)

        raw_w = request.query.get("w")
        raw_h = request.query.get("h")
        try:
            if raw_w or raw_h:
                try:
                    width, height = int(raw_w), int(raw_h)
                except (TypeError, ValueError):
                    raise node_image.NodeImageError("w/h invalides")
                mode = node_image.parse_resize_mode(request.query.get("mode"))
                image = node_image.load_image(path)
                image = node_image.convert(image, width, height, mode)
                body = node_image.png_bytes(image)
            else:
                with open(path, "rb") as handle:
                    body = handle.read()
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-NodeImage] lecture impossible : %s", name)
            return _json_error(f"lecture impossible : {exc}", 500)
        return web.Response(
            body=body,
            content_type="image/png",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    # ── 3. Sauvegarde depuis l'éditeur (multipart) ──────────────────────
    @r.post("/aih/node-image")
    async def aih_node_image_post_route(request):
        """Enregistre l'image rendue par l'éditeur, À LA RÉSOLUTION CIBLE.

        Champs multipart : ``name`` (nom de base ``img_<alnum>.png``), ``data``
        (le PNG), et optionnellement ``w``/``h``/``mode`` : quand ils sont
        fournis, l'image est convertie si ses dimensions diffèrent de la cible
        (filet de sécurité si la résolution a changé pendant que la fenêtre
        d'édition était ouverte).
        """
        content_type = (request.content_type or "").lower()
        if not content_type.startswith("multipart/"):
            return _json_error("multipart/form-data attendu", 400)
        limit = node_image.max_bytes()
        fields = {}
        payload = bytearray()
        try:
            reader = await request.multipart()
            while True:
                part = await reader.next()
                if part is None:
                    break
                if part.name == "data":
                    while True:
                        chunk = await part.read_chunk(64 * 1024)
                        if not chunk:
                            break
                        if len(payload) + len(chunk) > limit:
                            raise node_image.ImageTooLarge(
                                f"image trop volumineuse (maximum {limit} octets)"
                            )
                        payload.extend(chunk)
                else:
                    # Champs texte bornés (nom, w, h, mode, rev) : jamais de
                    # lecture non bornée d'un corps fourni par le client.
                    raw = bytearray()
                    while True:
                        chunk = await part.read_chunk(1024)
                        if not chunk:
                            break
                        raw.extend(chunk)
                        if len(raw) > 4096:
                            raise node_image.NodeImageError(
                                f"champ '{part.name}' trop long"
                            )
                    fields[part.name] = raw.decode("utf-8", "replace").strip()
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-NodeImage] corps multipart illisible")
            return _json_error(f"corps multipart illisible : {exc}", 400)

        name = fields.get("name", "")
        try:
            path = node_image.path_for(name)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        if not payload:
            return _json_error("aucune image reçue (champ 'data' vide)", 400)

        try:
            data = bytes(payload)
            node_image.check_png_magic(data)
            image = node_image.load_image_bytes(data)

            # Conversion SI (et seulement si) la cible est fournie ET diffère.
            target_w = fields.get("w") or ""
            target_h = fields.get("h") or ""
            if target_w or target_h:
                try:
                    width, height = int(target_w), int(target_h)
                except (TypeError, ValueError):
                    raise node_image.NodeImageError("w/h invalides")
                mode = node_image.parse_resize_mode(fields.get("mode"))
                if image.size != (width, height):
                    image = node_image.convert(image, width, height, mode)
                    data = node_image.png_bytes(image)

            # Écriture ATOMIQUE (tmp + fsync + os.replace) du fichier validé.
            node_image.write_atomic(path, data)
            info = node_image.stat_info(path)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-NodeImage] écriture impossible : %s", name)
            return _json_error(f"écriture impossible : {exc}", 500)

        return web.json_response(
            {
                "name": name,
                "rev": info["rev"],
                "width": info["width"],
                "height": info["height"],
                "mtime": info["mtime"],
            },
            headers={"Cache-Control": "no-store"},
        )

    # ── 4. Suppression (réinitialisation de la node) ────────────────────
    @r.delete("/aih/node-image/{name}")
    async def aih_node_image_delete_route(request):
        """Supprime l'image de la node (200/404) — jamais d'erreur nue."""
        name = request.match_info.get("name", "")
        try:
            path = node_image.path_for(name)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        try:
            os.remove(path)
        except FileNotFoundError:
            return _json_error("image introuvable", 404)
        except OSError as exc:
            logging.exception("[AIH-NodeImage] suppression impossible : %s", name)
            return _json_error(f"suppression impossible : {exc}", 500)
        return web.json_response(
            {"deleted": True, "name": name}, headers={"Cache-Control": "no-store"}
        )

    return 4


def _register_phone_draw_group(r):
    """Dessin sur smartphone (panneau de la node AIHImageCanvas) : session
    éphémère, connexion, image courante, envoi.

    Le panneau « Dessiner sur le téléphone » de ``AIHImageCanvas`` appaire
    l'APPLICATION native de dessin (``AI-Helper-Companion``) par QR code. Le
    pack ne sert AUCUNE page web de dessin : toutes les réponses de ce groupe
    sont du JSON ou du PNG. Six routes, toutes SAME-ORIGIN et sans
    authentification applicative (contrat ``tests/test_no_password.py``) : le
    jeton EST la clé, et le CSRF same-host du middleware global reste actif :

      * ``POST   /aih/draw-session``        → crée la session éphémère
        (``{name?, mode?, settings?, w?, h?}`` → ``{token, ttl, relay_registered,
        relay_base, relay_error, tunnel, seed, ...}``), ASSOCIE à la session
        l'image courante de la node (``seed`` : le fichier ``image_file`` existe
        déjà → l'app le retouchera au lieu de partir d'un canvas vierge),
        RÉVEILLE le TUNNEL INVERSE PERMANENT (``aih/draw_tunnel.py`` : long-poll
        sortant vers AI-Helper, best-effort, jamais bloquant — il tourne déjà
        depuis le chargement du pack) ET ENREGISTRE le jeton auprès du relais
        AI-Helper (``aih/draw_relay.py``, best-effort) en DÉCLARANT l'état du
        tunnel (``tunnel_ready``/``tunnel_reason``) ;
      * ``GET    /aih/draw-session/{token}`` → état pour le polling de la node
        (``pending`` / ``connected`` / ``expired``) + ``uploads`` (nombre
        d'images déjà reçues) + la cible et les settings — LECTURE SEULE, sans
        aucun effet de bord : c'est la SONDE du mode direct ;
      * ``DELETE /aih/draw-session/{token}`` → jette le jeton (re-clic) et le
        retire du relais (best-effort). ⚠️ N'ARRÊTE PLUS le tunnel inverse :
        il est permanent (le monitoring de l'app passe par lui) ;
      * ``POST   /aih/draw/{token}/connect`` → l'APP se CONNECTE (idempotent) ;
        la session passe ``connected`` et le QR disparaît dans la node ;
      * ``GET    /aih/draw/{token}/image``  → l'IMAGE COURANTE de la session
        (``image/png`` ou ``204`` s'il n'y en a pas encore) ; l'appel CONNECTE
        aussi la session (même chemin que ``/connect``) ;
      * ``POST   /aih/draw/{token}``        → le PNG de l'app (multipart
        ``data``) : le NOM vient de la SESSION (jamais du client), magie PNG,
        plafond d'octets, conversion si les dimensions diffèrent de la cible,
        écriture ATOMIQUE, et la session RESTE VIVANTE (multi-envoi : dessiner
        → envoyer → redessiner → renvoyer, sans nouveau QR code) ;

    Le registre (jetons, TTL borné, purge, borne mémoire) vit dans
    ``aih/phone_draw.py``.
    """
    from aih import draw_relay, draw_tunnel, node_image, phone_draw

    #: Les 6 réglages de résolution (les 5 widgets repris de la v2 + le ratio).
    RESOLUTION_FIELDS = tuple(node_image.RESOLUTION_WIDGETS) + ("aspect_ratio",)

    def _json_error(message, status, extra=None):
        """Erreur JSON du groupe : jamais de corps mis en cache."""
        body = {"error": message}
        if extra:
            body.update(extra)
        return web.json_response(body, status=status, headers={"Cache-Control": "no-store"})

    def _session_json(record):
        """Vue JSON de la session, enrichie de la présence de l'image courante.

        ``has_image`` est calculé par une simple lecture de disque (aucun effet
        de bord) : l'app sait ainsi s'il y a une image à récupérer
        (``GET /aih/draw/{token}/image``) ou si elle part d'un canvas vierge.
        """
        payload = dict(record)
        payload["has_image"] = _current_image_path(record["name"]) is not None
        return payload

    def _current_image_path(name):
        """Chemin du fichier de l'image courante de la session, ou ``None``."""
        try:
            path = node_image.path_for(str(name or "").strip())
        except node_image.NodeImageError:
            return None
        return path if os.path.isfile(path) else None

    # ── 1. Création de la session de dessin ─────────────────────────
    @r.post("/aih/draw-session")
    async def aih_draw_session_create_route(request):
        """Ouvre une session éphémère pour la node (jeton de session réutilisable)."""
        try:
            body = await request.json()
        except Exception:
            return _json_error("corps JSON invalide", 400)
        if not isinstance(body, dict):
            return _json_error("corps JSON invalide", 400)

        raw_settings = body.get("settings")
        try:
            if isinstance(raw_settings, dict) and raw_settings:
                # SOURCE UNIQUE de la cible : les réglages de résolution, jamais
                # un couple w/h dicté par le client (le front n'a pas de formule).
                settings = node_image.parse_resolution_params(raw_settings)
                width, height = node_image.target_size(**settings)
            else:
                settings = node_image.parse_resolution_params({})
                width, height = node_image.parse_target_size(body.get("w"), body.get("h"))
            mode = node_image.parse_resize_mode(body.get("mode"))
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)

        name = str(body.get("name") or "").strip()
        if name:
            try:
                node_image.validate_name(name)
            except node_image.NodeImageError as exc:
                return _json_error(str(exc), exc.code)
        else:
            name = phone_draw.new_name()

        # IMAGE COURANTE de la node associée à la session : si le fichier existe
        # déjà, l'app de dessin le RÉCUPÈRE (``GET /aih/draw/{token}/image``) et
        # part de cette image à retoucher au lieu d'un canvas vierge.
        seed = name if node_image.exists(name) else ""
        record = phone_draw.REGISTRY.create(
            name=name, width=width, height=height, mode=mode, settings=settings,
            seed=seed,
        )
        # TUNNEL INVERSE : la boucle de long-poll sortante vers AI-Helper est
        # PERMANENTE (démarrée au chargement du pack) ; la session ne fait que
        # la RÉVEILLER si elle s'était arrêtée (401/403, credentials corrigés).
        # La création du jeton précède l'enregistrement auprès du relais, qui
        # DÉCLARE ensuite si le tunnel a pu être ouvert. BEST-EFFORT et JAMAIS
        # bloquant : simple création de tâche, aucune exception propagée.
        tunnel_state = {"running": False, "reason": ""}
        try:
            tunnel_state = draw_tunnel.session_started(record["token"]) or tunnel_state
        except Exception:
            logging.warning("[AIH-PhoneDraw] tunnel inverse non démarré (erreur interne)")
        # Enregistrement auprès du RELAIS AI-Helper (config PAR UTILISATEUR) :
        # le jeton est associé au propriétaire du pack, ce qui permet au relais
        # public ``/api/comfy/draw/{jeton}`` de savoir quel pack appeler sans
        # que le téléphone s'authentifie. BEST-EFFORT : un relais absent ou en
        # échec ne doit JAMAIS empêcher l'ouverture de la session — le front
        # retombe alors sur l'URL directe du pack (comportement d'origine).
        relay_registered = False
        relay_error = None
        try:
            report = await draw_relay.register_draw_link_report(
                record["token"], record["expires"], tunnel=tunnel_state
            )
            relay_registered = bool(report.get("ok"))
            if not relay_registered:
                # Motif TRANSMIS à l'UI (code machine + code HTTP + motif du
                # relais) : la note sous le QR dit POURQUOI le lien reste sur
                # l'adresse du pack et QUOI configurer.
                relay_error = {
                    "code": str(report.get("code") or ""),
                    "status": int(report.get("status") or 0),
                    "reason": str(report.get("reason") or ""),
                }
        except Exception:
            logging.exception("[AIH-PhoneDraw] enregistrement auprès du relais impossible")
            relay_registered = False
            relay_error = {"code": draw_relay.FAIL_REFUSED, "status": 0, "reason": ""}
        return web.json_response(
            {
                "token": record["token"],
                "ttl": record["remaining"],
                "expires": record["expires"],
                "name": record["name"],
                "width": record["width"],
                "height": record["height"],
                "mode": record["mode"],
                "settings": record["settings"],
                # Image DÉJÀ présente dans la node (nom de base) : l'app la
                # récupère pour la retoucher ; ``""`` = canvas vierge.
                "seed": record["seed"],
                "has_image": bool(record["seed"]),
                # ``relay_registered`` pilote le CHOIX du QR côté front :
                # vrai = ``{relay_base}/api/comfy/draw/{jeton}``, faux = repli
                # sur l'origine courante (``{origine}/aih/draw/{jeton}``).
                "relay_registered": relay_registered,
                "relay_base": draw_relay.relay_base() if relay_registered else "",
                # ``null`` quand l'enregistrement a réussi ; sinon
                # ``{code, status, reason}`` (voir ``aih/draw_relay.py``).
                "relay_error": relay_error,
                # ÉTAT DU TUNNEL INVERSE (vue publique, aucun secret) :
                # ``{running, reason}``. ``reason`` dit pourquoi la boucle de
                # long-poll n'a pas démarré (``no_api_key``, ``no_loopback``…)
                # — sans lui, un tunnel muet serait totalement silencieux.
                "tunnel": tunnel_state,
            },
            headers={"Cache-Control": "no-store"},
        )

    # ── 2. État de la session (polling de la node) ────────────────────
    @r.get("/aih/draw-session/{token}")
    async def aih_draw_session_get_route(request):
        """État de la session : ``pending`` / ``connected`` / ``expired`` (+ cible).

        LECTURE SEULE, sans AUCUN effet de bord : c'est la SONDE du mode direct
        (l'app compagnon interroge cette route pour savoir si le pack est
        joignable) et le POLLING de la node. ``SessionRegistry.get`` ne fait que
        calculer l'état paresseusement et purger les entrées mortes depuis plus
        que la grâce. ``uploads`` compte les images DÉJÀ reçues : la node
        l'applique dès qu'il augmente (multi-envoi).
        """
        record = phone_draw.REGISTRY.get(request.match_info.get("token", ""))
        if record is None:
            return _json_error("session de dessin introuvable", 404)
        return web.json_response(_session_json(record), headers={"Cache-Control": "no-store"})

    # ── 3. Abandon de la session (re-clic sur la node) ─────────────────
    @r.delete("/aih/draw-session/{token}")
    async def aih_draw_session_delete_route(request):
        """Jette le jeton (200 ; ``deleted`` dit s'il existait encore)."""
        token = request.match_info.get("token", "")
        deleted = phone_draw.REGISTRY.delete(token)
        if deleted:
            # Le lien enregistré côté relais est RETIRÉ (best-effort : jamais
            # bloquant, jamais bloquant la réponse).
            try:
                await draw_relay.unregister_draw_link(token)
            except Exception:
                logging.info("[AIH-PhoneDraw] retrait du relais ignoré")
        # Le tunnel inverse n'est PAS libéré : il est PERMANENT (il porte
        # aussi le monitoring de l'app compagnon hors dessin). La suppression
        # de la session ne retire que le jeton et son lien au relais.
        return web.json_response({"deleted": deleted}, headers={"Cache-Control": "no-store"})

    # ── 4. Connexion de l'app (le QR disparaît dans la node) ──────────
    @r.post("/aih/draw/{token}/connect")
    async def aih_draw_connect_route(request):
        """L'app de dessin se CONNECTE : la session passe ``connected``.

        C'est le seul moyen de connecter la session (le pack ne sert plus de
        page web de dessin) — mais ``GET /aih/draw/{token}/image`` connecte
        AUSSI la session (l'app récupère l'image courante dès l'ouverture : un
        seul aller-retour suffit).

        Idempotent : reconnecter une session déjà connectée rend la même vue.
        """
        token = request.match_info.get("token", "")
        record = phone_draw.REGISTRY.get(token)
        if record is None:
            return _json_error("session de dessin introuvable", 404, {"state": "missing"})
        if record["state"] == phone_draw.STATE_EXPIRED:
            return _json_error(
                "cette session de dessin a expiré", 410, {"state": phone_draw.STATE_EXPIRED}
            )
        connected = phone_draw.REGISTRY.mark_connected(token)
        if connected is None:
            return _json_error(
                "cette session de dessin a expiré", 410, {"state": phone_draw.STATE_EXPIRED}
            )
        return web.json_response(_session_json(connected), headers={"Cache-Control": "no-store"})

    # ── 5. Image courante de la session (retouche) + connexion ────────
    @r.get("/aih/draw/{token}/image")
    async def aih_draw_image_route(request):
        """Image courante de la session (``image/png``) + CONNEXION de la session.

        L'app de dessin appelle cette route dès qu'elle a scanné le QR :

          * elle CONNECTE la session (``mark_connected``, idempotent) → le QR
            disparaît dans la node, la session n'expire plus ;
          * elle rend l'image associée à la session (le fichier ``image_file``
            de la node, ou le dernier dessin reçu), CONVERTIE à la cible et au
            ``resize_mode`` de la session — l'app la retouche au lieu de partir
            d'un canvas vierge.

        Returns:
            ``200`` + PNG (``no-store``) ; ``204`` s'il n'y a encore aucune
            image (canvas vierge) ; ``404`` jeton inconnu ; ``410`` expirée.
        """
        token = request.match_info.get("token", "")
        record = phone_draw.REGISTRY.get(token)
        if record is None:
            return _json_error("session de dessin introuvable", 404, {"state": "missing"})
        if record["state"] == phone_draw.STATE_EXPIRED:
            return _json_error(
                "cette session de dessin a expiré", 410, {"state": phone_draw.STATE_EXPIRED}
            )
        # Connexion : MÊME effet que ``POST …/connect`` (idempotent).
        connected = phone_draw.REGISTRY.mark_connected(token)
        if connected is None:
            return _json_error(
                "cette session de dessin a expiré", 410, {"state": phone_draw.STATE_EXPIRED}
            )
        path = _current_image_path(connected["name"])
        if path is None:
            return web.Response(status=204, headers={"Cache-Control": "no-store"})
        try:
            image = node_image.load_image(path)
            width, height = int(connected["width"]), int(connected["height"])
            if image.size != (width, height):
                image = node_image.convert(image, width, height, connected["mode"])
            body = node_image.png_bytes(image)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-PhoneDraw] image de session illisible")
            return _json_error(f"image de session illisible : {exc}", 500)
        return web.Response(
            body=body,
            content_type="image/png",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    # ── 6. Envoi du dessin (multipart, MULTI-ENVOI) ────────────────────
    @r.post("/aih/draw/{token}")
    async def aih_draw_post_route(request):
        """Reçoit le PNG de l'app et l'écrit sous le nom DE LA SESSION."""
        token = request.match_info.get("token", "")
        record = phone_draw.REGISTRY.get(token)
        if record is None:
            return _json_error("session de dessin introuvable", 404, {"state": "missing"})
        if record["state"] not in (phone_draw.STATE_PENDING, phone_draw.STATE_CONNECTED):
            return _json_error(
                "cette session de dessin a expiré", 410, {"state": phone_draw.STATE_EXPIRED}
            )

        content_type = (request.content_type or "").lower()
        if not content_type.startswith("multipart/"):
            return _json_error("multipart/form-data attendu", 400)
        limit = node_image.max_bytes()
        fields = {}
        payload = bytearray()
        try:
            reader = await request.multipart()
            while True:
                part = await reader.next()
                if part is None:
                    break
                if part.name == "data":
                    while True:
                        chunk = await part.read_chunk(64 * 1024)
                        if not chunk:
                            break
                        if len(payload) + len(chunk) > limit:
                            raise node_image.ImageTooLarge(
                                f"image trop volumineuse (maximum {limit} octets)"
                            )
                        payload.extend(chunk)
                else:
                    # Champs texte bornés (réglages de résolution du dessin) :
                    # jamais de lecture non bornée d'un corps venu du téléphone.
                    raw = bytearray()
                    while True:
                        chunk = await part.read_chunk(1024)
                        if not chunk:
                            break
                        raw.extend(chunk)
                        if len(raw) > 4096:
                            raise node_image.NodeImageError(
                                f"champ '{part.name}' trop long"
                            )
                    fields[part.name] = raw.decode("utf-8", "replace").strip()
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-PhoneDraw] corps multipart illisible")
            return _json_error(f"corps multipart illisible : {exc}", 400)

        # ⚠️ Le NOM vient de la SESSION : un champ « name » envoyé par le client
        # est IGNORÉ (aucun chemin dicté par le téléphone).
        name = record["name"]
        try:
            path = node_image.path_for(name)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        if not payload:
            return _json_error("aucune image reçue (champ 'data' vide)", 400)

        try:
            # Les réglages choisis sur le téléphone font foi (le formulaire de
            # la page les envoie tous) ; sinon la cible de la session.
            if any(key in fields for key in RESOLUTION_FIELDS):
                settings = node_image.parse_resolution_params(fields)
                width, height = node_image.target_size(**settings)
            else:
                settings = dict(record["settings"])
                width, height = int(record["width"]), int(record["height"])
            mode = node_image.parse_resize_mode(fields.get("resize_mode") or record["mode"])

            data = bytes(payload)
            node_image.check_png_magic(data)
            image = node_image.load_image_bytes(data)
            if image.size != (width, height):
                image = node_image.convert(image, width, height, mode)
                data = node_image.png_bytes(image)

            node_image.write_atomic(path, data)
            info = node_image.stat_info(path)
        except node_image.NodeImageError as exc:
            return _json_error(str(exc), exc.code)
        except Exception as exc:
            logging.exception("[AIH-PhoneDraw] écriture impossible : %s", name)
            return _json_error(f"écriture impossible : {exc}", 500)

        done = phone_draw.REGISTRY.record_upload(
            token,
            rev=info["rev"],
            width=info["width"],
            height=info["height"],
            settings=settings,
            mode=mode,
        )
        if done is None:  # course : la session a expiré entre-temps
            return _json_error(
                "cette session de dessin a expiré", 410,
                {"state": phone_draw.STATE_EXPIRED},
            )
        return web.json_response(
            {
                "name": name,
                "rev": info["rev"],
                "uploads": done["uploads"],
                "width": info["width"],
                "height": info["height"],
                "mtime": info["mtime"],
                "mode": mode,
                "settings": settings,
            },
            headers={"Cache-Control": "no-store"},
        )

    return 6


def _register_draw_config_group(r):
    """GET /aih/draw-config — base URL du QR de dessin (AIHImageCanvas).

    Le pack ne sert PLUS de page de dessin : c'est l'application native
    (``AI-Helper-Companion``) qui ouvre le lien du QR. Derrière Authentik,
    l'origine de ComfyUI est injoignable d'un téléphone en 4G : un RELAIS
    AI-Helper existe (``GET {AI-Helper}/api/comfy/draw/{jeton}``) :
    il ne demande aucun compte, le jeton de session est la capacité.

    La base du QR est donc l'URL du serveur AI-Helper **déjà configurée** pour la
    source « Serveur » de la galerie (``credentials.json``, clé ``server_url``) :
    une seule configuration, une seule vérité. Vide = aucun relais configuré →
    le front retombe sur l'origine courante (comportement d'origine).

    Cette route est SAME-ORIGIN et sans authentification, comme toutes les
    routes ``/aih/*`` (contrat ``tests/test_no_password.py``) ; elle ne révèle
    qu'une URL déjà connue du navigateur qui l'appelle.
    """

    @r.get("/aih/draw-config")
    async def aih_draw_config_route(request):
        """Base du QR : ``{"base_url": "https://aih.exemple"}`` (vide = repli)."""
        try:
            creds = credentials._load_aih_credentials(use_cache=False)
            base = str(creds.get("server_url") or "").strip().rstrip("/")
        except Exception:
            logging.exception("[AIH-PhoneDraw] lecture des credentials impossible")
            base = ""
        # Une base qui n'est pas une URL http(s) absolue n'est pas exploitable
        # par le navigateur : on préfère le repli (origine courante) au lien mort.
        if base and not base.lower().startswith(("http://", "https://")):
            base = ""
        return web.json_response(
            {"base_url": base},
            headers={"Cache-Control": "no-store"},
        )

    return 1


def _register_monitor_group(r):
    """Monitoring agrégé pour l'app compagnon (AI-Helper-Companion).

    Deux routes, et rien d'autre :

      * ``GET /aih/monitor`` → l'INSTANTANÉ unique ``{queue, system, gpu,
        preview, last_runs}`` (logique et caches dans ``aih/monitor.py``) :
        une seule requête pour l'app au lieu de multiplier les sondages ;
      * ``GET /aih/monitor/preview`` → la dernière trame de prévisualisation
        (``image/jpeg``/``image/png``/``image/webp``, ``no-store``), ou 404.

    Lecture SEULE (aucune écriture : le middleware CSRF same-host n'a rien à
    filtrer) et aucune authentification applicative — même régime que les
    autres routes ``/aih/*`` (contrat ``tests/test_no_password.py``).

    Le groupe POSE aussi l'espion de prévisualisation sur
    ``PromptServer.instance.send_sync`` (chaînage : le hook du profiler reste
    appelé).

    Les deux routes RÉVEILLENT le tunnel inverse permanent : elles sont
    justement appelées par AI-Helper (relaisées par le tunnel) quand le pack
    n'est joignable que par lui.
    """
    import asyncio

    from aih import draw_tunnel, monitor

    def _json_error(message, status):
        """Erreur JSON du groupe : jamais de corps mis en cache."""
        return web.json_response(
            {"error": message}, status=status, headers={"Cache-Control": "no-store"}
        )

    def _wake_tunnel():
        """Réveille le tunnel inverse s'il dort (no-op s'il tourne déjà)."""
        try:
            draw_tunnel.start()
        except Exception:  # pragma: no cover - défense
            logging.info("[AIH-Monitor] réveil du tunnel inverse ignoré")

    # ── 1. Instantané unique ────────────────────────────────────────────
    @r.get("/aih/monitor")
    async def aih_monitor_route(request):
        """Instantané ``{queue, system, gpu, preview, last_runs}`` (no-store)."""
        _wake_tunnel()
        try:
            # Bloqant (HTTP local + collecte perf) : hors de la boucle d'événements.
            instantane = await asyncio.get_running_loop().run_in_executor(
                None, monitor.instantane
            )
        except Exception as exc:
            logging.warning("[AIH-Monitor] instantané indisponible: %s", exc)
            return _json_error("état de la file d'exécution indisponible", 503)
        return web.json_response(instantane, headers={"Cache-Control": "no-store"})

    # ── 2. Dernière image de prévisualisation ───────────────────────────
    @r.get("/aih/monitor/preview")
    async def aih_monitor_preview_route(request):
        """Dernière trame de preview (octets + type mime), ou 404."""
        _wake_tunnel()
        courante = monitor.preview_courante()
        if courante is None:
            return _json_error("aucune image de prévisualisation", 404)
        octets, type_mime = courante
        return web.Response(
            body=octets,
            status=200,
            content_type=type_mime,
            headers={"Cache-Control": "no-store"},
        )

    # Espion de preview : CHAÎNE le send_sync existant (celui du profiler).
    monitor.installer_hook()
    return 2


def _register_storage_group(r):
    """Outil « Stockage » (équivalent WinDirStat) — délègue à ``aih/storage.py``.

    Le groupe entier (découverte des racines, scan, suppression, déplacement,
    révéler, page autonome) vit dans ``aih/storage.py`` : ce module ne porte
    que le câblage, comme pour ``minipaint``.
    """
    from aih import storage

    return storage.enregistrer_routes(r)


def register(server_routes):
    """Enregistre toutes les routes AIH sur l'objet routes du PromptServer.

    Args:
        server_routes: ``server.PromptServer.instance.routes``.

    Le pack n'applique AUCUNE authentification applicative : l'accès aux
    routes sensibles est filtré en amont par le reverse-proxy.

    Returns:
        int: nombre de routes effectivement enregistrées.
    """
    log = []
    r = _RecordingRoutes(server_routes, log)

    def _safe(name, fn, *args):
        try:
            fn(*args)
            return True
        except Exception:
            logging.exception(f"[AIH-Routes] Échec de l'enregistrement du groupe '{name}'.")
            return False

    print("--- Registering AIH HTTP routes (aih/routes.py) ---")
    _safe("credentials", _register_credentials_group, r)
    _safe("update", _register_update_group, r)
    _safe("blobby", _register_blobby_group, r)
    _safe("repair", _register_repair_group, r)
    _safe("models", _register_models_group, r)
    _safe("model-knowledge", _register_model_knowledge_group, r)
    _safe("mcp", _register_mcp_group, r)
    _safe("minipaint", _register_minipaint_group, r)
    _safe("node-image", _register_node_image_group, r)
    _safe("phone-draw", _register_phone_draw_group, r)
    _safe("draw-config", _register_draw_config_group, r)
    _safe("monitor", _register_monitor_group, r)
    _safe("storage", _register_storage_group, r)
    if _safe("local", _register_local_group, r):
        # Comportement d'origine de la source : le moteur de synchronisation
        # daemon du mode miroir démarre avec le chargement des routes local.
        # Idempotent ; sans api_key configurée les cycles sont simplement ignorés.
        start_sync_engine_if_available()

    # TUNNEL INVERSE PERMANENT : il ne dépend plus d'une session de dessin — il
    # démarre avec le pack (tâche de fond sur la boucle du serveur, jamais
    # bloquant) et porte aussi le monitoring de l'app compagnon.
    start_draw_tunnel_if_available()

    for method, path in log:
        print(f"  • [AIH] {method:<4} {path}")
    print(f"✅ [AIH-Routes] {len(log)} route(s) AIH enregistrée(s).")
    return len(log)




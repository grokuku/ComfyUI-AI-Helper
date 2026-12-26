# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""minipaint_routes.py — miniPaint 5.0.1 servi SAME-ORIGIN par le pack.

Bascule de l'éditeur d'images du pack : le vendor miniPaint (viliusle/miniPaint,
MIT) est copié dans ``<pack>/minipaint_vendor/5.0.1/`` et SERVI ICI, depuis
l'origine de ComfyUI — jamais depuis une origine tierce. L'API JS de l'éditeur
est ``iframe.contentWindow.miniPaint`` (aucun ``postMessage`` en 5.0.1) : elle
n'existe QUE same-origin, et les chemins relatifs du paquet (``dist/…``,
``images/…``) ne se résolvent que si la page est servie sous un préfixe
terminé par ``/`` (d'où la redirection 302 de ``/minipaint`` vers
``/minipaint/``).

Ce que fait ce module (et RIEN de plus) :

  1. ``GET /minipaint``         → 302 ``/minipaint/`` ;
  2. ``GET /minipaint/``        → ``index.html`` du vendor (``no-cache``) ;
  3. ``GET /minipaint/<chemin>`` → fichier du vendor en STREAMING
     (``FileResponse`` : le vendor pèse ~41 Mo, dont un ``.wasm`` de 28 Mo),
     confinement ``realpath`` + ``commonpath`` (aucune sortie du dossier du
     vendor), ``Cache-Control: immutable`` et CSP sur CHAQUE réponse.

SÉCURITÉ — à lire avant de toucher à ce module :

  * la CSP (:data:`MINIPAINT_CSP`) est la MÊME que celle du site web
    AI-Helper (source de vérité : ``backend/routes/minipaint.py``) — elle est
    recopiée ici parce que le pack est un dépôt Séparé, et un test compare les
    deux fichiers pour qu'elles ne divergent JAMAIS ;
  * ``Cache-Control: public, max-age=31536000, immutable`` n'est posé QUE sur
    les fichiers du vendor, JAMAIS sur ``index.html`` ni sur lui-même atteint
    via ``/minipaint/index.html`` : l'entrée HTML suit la montée de version du
    vendor (sinon le navigateur garde l'ancien bundle) ;
  * les routes ne portent PAS ``_login_required`` : même régime que les autres
    fichiers statiques du pack (``/aih/local/*``, ``/extensions/*``). Le
    vendor ne contient AUCUNE donnée utilisateur ; l'accès à ComfyUI est
    filtré en amont par le reverse-proxy ;
  * aucune route d'ÉCRITURE ici : le middleware CSRF global du pack
    (``__init__.py``, POST/PUT/PATCH/DELETE uniquement) n'est pas concerné ;
  * le vendor n'est JAMAIS modifié sur place : ``manifest.json`` porte le
    sha256 de chaque fichier.

Aucune dépendance nouvelle : bibliothèque standard + aiohttp (déjà là).
"""

import logging
import os
from pathlib import Path

from aiohttp import web

# ── Vendor (version PINNÉE) ───────────────────────────────────────────

#: Version de miniPaint effectivement vendorée (``minipaint_vendor/5.0.1``).
MINIPAINT_VERSION = "5.0.1"

#: Racine du pack (ce module vit dans ``<pack>/aih/``). Les tests la remplacent
#: pour simuler un vendor absent : les chemins sont résolus À CHAQUE REQUÊTE
#: (aucun chemin figé à l'import).
_PACK_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

#: Préfixe de montage de l'éditeur (les chemins relatifs du bundle en dépendent).
MINIPAINT_MOUNT = "/minipaint/"

#: En-tête ``Content-Security-Policy`` posé sur TOUTE réponse du vendor.
#:
#: ⚠️ SOURCE DE VÉRITÉ : la constante ``MINIPAINT_CSP`` du module
#: ``backend/routes/minipaint.py`` du site web AI-Helper (dépôt AI-Helper),
#: recopiée ici À L'IDENTIQUE. Toute modification se fait LÀ-BAS d'abord, puis
#: ici (le test ``tests/test_minipaint_routes.py`` compare les deux et rougit
#: en cas de divergence). Ne JAMAIS diverger : la CSP borne le RÉSEAU et les
#: cadres du paquet tiers.
#:
#: ``connect-src`` est la seule directive ouverte vers Internet, et elle
#: n'ouvre QUE ce que miniPaint 5.0.1 appelle réellement : poids de modèles IA
#: (``https://huggingface.co``, qui redirige vers son CDN ``https://*.hf.co``)
#: et recherche d'images Pixabay (``https://pixabay.com``). Le reste
#: (``img-src``, ``worker-src``, ``frame-src 'none'``, ``object-src 'none'``,
#: ``base-uri``, ``form-action``) reste verrouillé. ``'unsafe-inline'`` et
#: ``'unsafe-eval'`` sont imposés par le paquet (script inline de thème dans
#: ``index.html``, bundle webpack + onnxruntime) : c'est du code TIERS, figé
#: par version et vérifié par sha256.
MINIPAINT_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob:; "
    "font-src 'self' data:; "
    "connect-src 'self' https://huggingface.co https://*.hf.co https://pixabay.com; "
    "worker-src 'self' blob:; "
    "frame-src 'none'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'none'"
)

#: ``Cache-Control`` de l'entrée HTML : jamais mise en cache — elle doit suivre
#: une montée de version du vendor, sinon le navigateur garde l'ancien bundle.
MINIPAINT_INDEX_CACHE = "no-cache"

#: ``Cache-Control`` des fichiers du vendor : versionnés → immuables.
MINIPAINT_ASSET_CACHE = "public, max-age=31536000, immutable"

#: Types MIME que la table de Python ne connaît pas (ou mal) : sans eux, un
#: ``.mjs`` du worker onnxruntime sortait en ``application/octet-stream`` et le
#: navigateur refusait de l'exécuter (``nosniff`` est posé).
_MINIPAINT_MIME = {
    ".mjs": "text/javascript",
    ".map": "application/json",
}


# ── Localisation du vendor ────────────────────────────────────────────

def vendor_dir():
    """Dossier de la version épinglée du vendor (``<pack>/minipaint_vendor/5.0.1``)."""
    return os.path.join(_PACK_ROOT, "minipaint_vendor", MINIPAINT_VERSION)


def vendor_present():
    """Le vendor est-il réellement installé (``index.html`` ET ``dist/``) ?

    Détection DYNAMIQUE (aucun cache de module) : déposer une nouvelle version
    du vendor prend effet sans redémarrer le process.
    """
    try:
        base = vendor_dir()
        return (
            os.path.isfile(os.path.join(base, "index.html"))
            and os.path.isdir(os.path.join(base, "dist"))
        )
    except OSError:
        return False


def _vendor_file(relpath):
    """Résout ``<vendor>/<relpath>`` ; ``None`` si absent, hors base ou traversée.

    Le confinement est DOUBLE, volontairement :

      1. refus EXPLICITE de toute traversée avant résolution (``..``, segment
         absolu, barre oblique inversée, octet nul) — un ``..`` n'a aucune
         raison légitime dans un nom de fichier du vendor ;
      2. confinement ``realpath`` + ``os.path.commonpath`` (le motif déjà
         utilisé par le service statique du pack pour ``aih_frontend/``) : il
         couvre ce que le premier test ne voit pas (lien symbolique pointant
         hors du dossier, chemin encodé, casse exotique).
    """
    if not relpath or not isinstance(relpath, str):
        return None
    if "\x00" in relpath or "\\" in relpath or relpath.startswith("/"):
        return None
    if ".." in relpath.split("/"):
        return None
    try:
        base = Path(vendor_dir()).resolve()
        target = (base / relpath).resolve()
        if os.path.commonpath([str(base), str(target)]) != str(base):
            return None
        if not target.is_file():
            return None
        return target
    except (OSError, ValueError):
        return None


# ── Réponses du vendor (une seule porte d'entrée pour les en-têtes) ────

def _vendor_headers(response, cache_control):
    """Pose CSP + cache + durcissement sur une réponse du vendor."""
    response.headers["Content-Security-Policy"] = MINIPAINT_CSP
    response.headers["Cache-Control"] = cache_control
    # Le vendor ne doit jamais être encadré par un tiers, ni laisser le
    # navigateur DEVINER un type MIME (js/css/svg/wasm servis tels quels).
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "same-origin"
    return response


def _not_found(reason=""):
    """404 du vendor — TOUJOURS sous CSP (aucune page d'erreur hors CSP)."""
    message = "Fichier introuvable dans le vendor miniPaint."
    if reason:
        message = f"{message} ({reason})"
    response = web.json_response({"error": message}, status=404)
    return _vendor_headers(response, MINIPAINT_INDEX_CACHE)


def _file_response(target, cache_control):
    """``FileResponse`` (streaming) + en-têtes du vendor."""
    response = web.FileResponse(target)
    # Type MIME explicite quand la table de Python ne répond pas correctement
    # (sinon aiohttp devine lui-même, avec repli ``application/octet-stream``).
    ext = target.suffix.lower()
    if ext in _MINIPAINT_MIME:
        response.content_type = _MINIPAINT_MIME[ext]
    return _vendor_headers(response, cache_control)


def _serve_index():
    """Sert ``index.html`` du vendor (``no-cache`` : il suit la version)."""
    target = _vendor_file("index.html")
    if target is None:
        return _not_found("index.html absent du vendor")
    return _file_response(target, MINIPAINT_INDEX_CACHE)


# ── Routes ────────────────────────────────────────────────────────────

def enregistrer_routes(r):
    """Enregistre le groupe « minipaint » sur ``routes`` (PromptServer).

    Args:
        r: objet ``routes`` du PromptServer (ou ``web.RouteTableDef``).

    Returns:
        int: nombre de routes enregistrées (3).
    """

    @r.get("/minipaint")
    async def minipaint_root_route(request):
        """``/minipaint`` → 302 ``/minipaint/``.

        Sans le « / » final, les chemins RELATIFS du paquet (``dist/bundle.js``,
        ``images/…``) se résoudraient un cran trop haut (``/dist/…``) et la page
        s'afficherait cassée. La redirection n'est pas une commodité : c'est ce
        qui rend l'éditeur utilisable.
        """
        response = web.Response(status=302, headers={"Location": MINIPAINT_MOUNT})
        return _vendor_headers(response, MINIPAINT_INDEX_CACHE)

    @r.get("/minipaint/")
    async def minipaint_index_route(request):
        """Entrée HTML de l'éditeur (``text/html``, ``no-cache``, CSP)."""
        if not vendor_present():
            return _not_found("vendor miniPaint non installé sur ce serveur")
        return _serve_index()

    @r.get("/minipaint/{filename:.*}")
    async def minipaint_asset_route(request):
        """Fichier du vendor (``dist/``, ``images/``, licence) en streaming.

        ``index.html`` atteint par ce chemin garde le cache ``no-cache`` (il ne
        doit JAMAIS devenir immuable) ; tout le reste est versionné → immuable.
        """
        if not vendor_present():
            return _not_found("vendor miniPaint non installé sur ce serveur")
        relpath = request.match_info.get("filename", "") or ""
        if relpath in ("", "index.html"):
            return _serve_index()
        target = _vendor_file(relpath)
        if target is None:
            return _not_found()
        return _file_response(target, MINIPAINT_ASSET_CACHE)

    return 3


# ── Journal de démarrage ──────────────────────────────────────────────

def log_etat():
    """Journalise la présence du vendor au démarrage (une ligne, sans bruit)."""
    try:
        if vendor_present():
            print(f"🟢 [AIH-MiniPaint] vendor {MINIPAINT_VERSION} présent, "
                  f"servi sous {MINIPAINT_MOUNT}")
        else:
            print(f"🟡 [AIH-MiniPaint] vendor {MINIPAINT_VERSION} ABSENT "
                  f"({vendor_dir()}) : {MINIPAINT_MOUNT} répondra 404.")
    except Exception:  # pragma: no cover - défense
        logging.exception("[AIH-MiniPaint] état du vendor illisible")

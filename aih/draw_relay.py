# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""draw_relay.py — enregistrement des jetons de dessin auprès du RELAIS AI-Helper.

La config ComfyUI est PAR UTILISATEUR côté AI-Helper : le relais public
``{AI-Helper}/api/comfy/draw/{jeton}`` doit savoir QUEL pack appeler pour un
jeton donné, sans que le téléphone s'authentifie (le jeton opaque à usage
unique reste la capacité). Au moment où le pack crée une session de dessin
(``POST /aih/draw-session``), il s'ENREGISTRE donc auprès d'AI-Helper avec la
clé API de l'utilisateur (``credentials.json`` — la MÊME que celle des uploads
média) :

    POST   {api_url}/comfy/draw-links   Bearer <api_key>   {"token": …, "expires": …}
    DELETE {api_url}/comfy/draw-links/{jeton}              (retrait, best-effort)

Règles (verrouillées par ``tests/test_phone_canvas.py``) :

  1. **JAMAIS d'exception propagée** : la création de la session de dessin ne
     doit pas dépendre du relais. Tout échec (serveur non configuré, réseau
     coupé, timeout, refus HTTP) rend ``False`` et l'appelant retombe sur
     l'URL directe du pack ;
  2. **timeout court** (``TIMEOUT``) : le relais ne fait jamais attendre
     l'ouverture de session plus de quelques secondes ;
  3. **logs SANS le jeton ni la clé API** : seuls le type d'erreur et le code
     HTTP sont journalisés ;
  4. ce module n'importe ni ``aiohttp`` ni ``torch`` au niveau module : il est
     chargeable seul (tests isolés).
"""

import logging

logger = logging.getLogger("Holaf.DrawRelay")

#: Plafond d'attente d'un appel au relais (secondes).
TIMEOUT = 3.0

#: Chemin, relatif à ``{api_url}`` (qui porte déjà « /api »), des liens de dessin.
DRAW_LINKS_PATH = "/comfy/draw-links"


def _api_credentials():
    """(api_url, api_key) de l'utilisateur (``credentials.json``), ou ("", "")."""
    try:
        from aih import credentials
    except Exception:  # pragma: no cover - import impossible hors pack
        return "", ""
    try:
        return (
            str(credentials.get_api_url() or "").strip().rstrip("/"),
            str(credentials.get_api_key() or "").strip(),
        )
    except Exception:
        logger.warning("[AIH draw relay] lecture des credentials impossible")
        return "", ""


def relay_base():
    """Base du RELAIS (origine du QR, sans « /api ») — ou "" si inexploitable.

    C'est la même base que ``GET /aih/draw-config`` : ``credentials.json``
    (``server_url``). Une base qui n'est pas une URL http(s) absolue est
    ignorée (le front retombe alors sur l'origine courante).
    """
    api_url, _api_key = _api_credentials()
    base = api_url[:-len("/api")] if api_url.endswith("/api") else api_url
    base = base.rstrip("/")
    if not base.lower().startswith(("http://", "https://")):
        return ""
    return base


async def _send(method, url, api_key, payload=None, timeout=TIMEOUT):
    """Requête HTTP JSON vers le relais ; retourne le CODE DE STATUT.

    Lève sur échec réseau / timeout : c'est l'appelant (``register_draw_link``)
    qui décide du repli. Point d'injection unique pour les tests.
    """
    import aiohttp  # import paresseux : module testable sans aiohttp

    headers = {"Authorization": f"Bearer {api_key}"}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    client_timeout = aiohttp.ClientTimeout(total=float(timeout))
    async with aiohttp.ClientSession(timeout=client_timeout) as session:
        async with session.request(method, url, json=payload, headers=headers) as resp:
            return resp.status


async def register_draw_link(token, expires):
    """Enregistre ``token`` (échéance ``expires``, epoch) auprès d'AI-Helper.

    Returns:
        bool: ``True`` si le relais a accepté le lien, ``False`` sinon (aucune
        exception n'est jamais propagée). Un ``False`` signifie pour l'appelant
        « repli sur l'URL directe du pack ».
    """
    token_text = str(token or "").strip()
    if not token_text:
        return False
    try:
        expires_at = int(expires)
    except (TypeError, ValueError):
        logger.warning("[AIH draw relay] enregistrement ignoré : échéance invalide")
        return False
    api_url, api_key = _api_credentials()
    if not api_url or not api_key:
        logger.info(
            "[AIH draw relay] enregistrement ignoré : serveur ou clé AI-Helper non configuré"
        )
        return False
    url = api_url + DRAW_LINKS_PATH
    try:
        status = await _send("POST", url, api_key,
                             {"token": token_text, "expires": expires_at})
    except Exception as exc:
        # ⚠️ Jamais le jeton ni la clé : seulement le type d'erreur.
        logger.warning("[AIH draw relay] relais injoignable (%s)", type(exc).__name__)
        return False
    if 200 <= int(status) < 300:
        logger.info("[AIH draw relay] jeton enregistré auprès du relais (HTTP %s)", status)
        return True
    logger.warning("[AIH draw relay] enregistrement refusé : HTTP %s", status)
    return False


async def unregister_draw_link(token):
    """Retire ``token`` du relais (session annulée/remplacée) — best-effort.

    Returns:
        bool: ``True`` si le relais a acquitté le retrait, ``False`` sinon
        (mêmes règles que :func:`register_draw_link` : jamais d'exception).
    """
    token_text = str(token or "").strip()
    if not token_text:
        return False
    api_url, api_key = _api_credentials()
    if not api_url or not api_key:
        return False
    from urllib.parse import quote

    url = api_url + DRAW_LINKS_PATH + "/" + quote(token_text, safe="")
    try:
        status = await _send("DELETE", url, api_key)
    except Exception as exc:
        logger.info("[AIH draw relay] retrait impossible (%s)", type(exc).__name__)
        return False
    if 200 <= int(status) < 300:
        logger.info("[AIH draw relay] jeton retiré du relais (HTTP %s)", status)
        return True
    logger.info("[AIH draw relay] retrait refusé : HTTP %s", status)
    return False

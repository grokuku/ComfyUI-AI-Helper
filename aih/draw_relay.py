# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""draw_relay.py — enregistrement des jetons de dessin auprès du RELAIS AI-Helper.

La config ComfyUI est PAR UTILISATEUR côté AI-Helper : le relais public
``{AI-Helper}/api/comfy/draw/{jeton}`` doit savoir QUEL pack appeler pour un
jeton donné, sans que le téléphone s'authentifie (le jeton aléatoire reste la
capacité, et la session est MULTI-ENVOI : le même jeton sert jusqu'à
l'expiration ou au retrait par la node). Au moment où le pack crée une session
de dessin (``POST /aih/draw-session``), il s'ENREGISTRE donc auprès d'AI-Helper
avec la clé API de l'utilisateur (``credentials.json`` — la MÊME que celle des
uploads média) :

    POST   {api_url}/comfy/draw-links   Bearer <api_key>   {"token": …, "expires": …}
    DELETE {api_url}/comfy/draw-links/{jeton}              (retrait, best-effort)

Règles (verrouillées par ``tests/test_phone_draw.py``) :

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

Le MOTIF d'un échec est exposé par :func:`register_draw_link_report` (code
machine stable + code HTTP + motif renvoyé par le relais) pour que l'UI dise
POURQUOI le QR retombe sur l'adresse directe du pack. La clé API et le jeton
de session n'apparaissent jamais dans ce motif.

Le corps de ``POST /comfy/draw-links`` porte en outre ``tunnel: true`` et
``pack_id`` : le pack s'ENGAGE à ouvrir le TUNNEL INVERSE (``aih/draw_tunnel.py``)
— le relais n'a donc plus à exiger un pack joignable depuis AI-Helper. Aucun
``lan_bases`` : la découverte LAN est abandonnée, l'app utilise l'URL du pack
déjà configurée côté AI-Helper.
"""

import json
import logging
import os
import re
import uuid
from typing import NamedTuple

logger = logging.getLogger("Holaf.DrawRelay")

#: Plafond d'attente d'un appel au relais (secondes).
TIMEOUT = 3.0

#: Chemin, relatif à ``{api_url}`` (qui porte déjà « /api »), des liens de dessin.
DRAW_LINKS_PATH = "/comfy/draw-links"

#: En-tête qui porte le MOTIF machine d'un refus côté relais AI-Helper.
REASON_HEADER = "X-AIH-Reason"

# ── Codes d'échec (valeurs STABLES, le front les traduit) ───────────────
#: Serveur AI-Helper absent des credentials du pack (``server_url`` vide/invalide).
FAIL_NO_SERVER = "no_server"
#: Clé API absente (ou masquée) dans les credentials du pack.
FAIL_NO_API_KEY = "no_api_key"
#: Échéance de session illisible : rien n'est envoyé au relais.
FAIL_BAD_EXPIRES = "bad_expires"
#: Jeton de session vide : rien n'est envoyé au relais.
FAIL_NO_TOKEN = "no_token"
#: Relais injoignable (réseau coupé, DNS, timeout de :data:`TIMEOUT`).
FAIL_UNREACHABLE = "relay_unreachable"
#: Relais joignable mais sans config ComfyUI pour le compte (HTTP 412).
FAIL_NOT_CONFIGURED = "relay_not_configured"
#: Clé API refusée par le relais (HTTP 401/403).
FAIL_UNAUTHORIZED = "relay_unauthorized"
#: Tout autre refus HTTP (400, 404, 429, 5xx…).
FAIL_REFUSED = "relay_refused"


class RelayResult(NamedTuple):
    """Réponse du relais : code HTTP + motif machine (éventuellement vide)."""

    status: int
    reason: str


#: Nom du fichier qui porte l'identifiant STABLE du pack (à côté des credentials).
PACK_ID_FILENAME = "pack_id"

#: Forme acceptée d'un identifiant de pack (jamais un secret, jamais vide).
_PACK_ID_RE = re.compile(r"\A[A-Za-z0-9_-]{8,64}\Z")

#: Cache par chemin de credentials (évite une lecture disque par cycle de poll).
_PACK_ID_CACHE = {}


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


def api_credentials():
    """(api_url, api_key) du pack — API PUBLIQUE (le tunnel inverse la réutilise).

    Source unique de la résolution des credentials : ``credentials.json`` via
    ``aih.credentials`` (``server_url`` → ``{base}/api``, clé masquée ignorée).
    """
    return _api_credentials()


def pack_id():
    """Identifiant STABLE du pack — généré UNE fois, persisté, jamais un secret.

    Le tunnel inverse s'annonce auprès d'AI-Helper avec cet identifiant
    (``wait`` + ``pack_id`` dans la query du long-poll) : il doit donc survivre
    aux redémarrages de ComfyUI sans jamais dépendre d'une valeur secrète.

    Emplacement : ``pack_id`` à côté de ``credentials.json`` (même dossier
    utilisateur, donc même isolation que les credentials). Un fichier absent
    ou illisible est (re)généré en uuid4 hex et écrit ATOMIQUEMENT ; si
    l'écriture échoue, la valeur reste utilisable pour la vie du process.
    """
    path = ""
    try:
        from aih import credentials

        path = str(credentials.get_credentials_path() or "")
    except Exception:  # pragma: no cover - défense
        path = ""
    key = os.path.abspath(path) if path else ""
    if key in _PACK_ID_CACHE:
        return _PACK_ID_CACHE[key]

    value = ""
    target = os.path.join(os.path.dirname(key), PACK_ID_FILENAME) if key else ""
    if target:
        try:
            with open(target, "r", encoding="utf-8") as handle:
                value = handle.read(128).strip()
        except Exception:
            value = ""
    if not _PACK_ID_RE.match(value or ""):
        value = uuid.uuid4().hex
        if target:
            try:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                tmp = target + ".tmp"
                with open(tmp, "w", encoding="utf-8") as handle:
                    handle.write(value)
                os.replace(tmp, target)
            except Exception:
                logger.info("[AIH draw relay] identifiant de pack non persisté (écriture "
                            "impossible) : il changera au prochain démarrage")
    _PACK_ID_CACHE[key] = value
    return value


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


def _body_reason(text):
    """Motif ``reason`` d'un corps JSON d'erreur du relais (``""`` sinon)."""
    raw = str(text or "").strip()
    if not raw or not raw.startswith("{"):
        return ""
    try:
        data = json.loads(raw)
    except Exception:
        return ""
    if not isinstance(data, dict):
        return ""
    # Motif borné et sans caractère de contrôle : il repart vers l'UI.
    return str(data.get("reason") or "").strip()[:64]


async def _send(method, url, api_key, payload=None, timeout=TIMEOUT):
    """Requête HTTP JSON vers le relais ; retourne un :class:`RelayResult`.

    ``RelayResult.status`` est le code HTTP, ``RelayResult.reason`` le motif
    machine (en-tête ``X-AIH-Reason``, sinon ``reason`` du corps JSON, sinon
    ``""``) — jamais le jeton ni la clé.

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
            status = int(resp.status)
            reason = str(resp.headers.get(REASON_HEADER, "") or "").strip()[:64]
            if not reason and status >= 400:
                try:
                    reason = _body_reason(await resp.text())
                except Exception:
                    reason = ""
            return RelayResult(status, reason)


def _coerce_result(result):
    """``(status, reason)`` depuis un :class:`RelayResult` ou un simple code."""
    if isinstance(result, RelayResult):
        return int(result.status), str(result.reason or "")
    if isinstance(result, (tuple, list)) and result:
        status = int(result[0])
        reason = str(result[1] or "") if len(result) > 1 else ""
        return status, reason
    return int(result), ""


def _report(ok, code="", status=0, reason=""):
    """Rapport normalisé d'un enregistrement (toujours la même forme)."""
    return {
        "ok": bool(ok),
        "code": str(code or ""),
        "status": int(status or 0),
        "reason": str(reason or ""),
    }


async def register_draw_link_report(token, expires, tunnel=None):
    """Enregistre ``token`` auprès d'AI-Helper et rend le MOTIF exact.

    Args:
        token: jeton de session (capacité).
        expires: échéance de la session (epoch).
        tunnel: état PUBLIC du tunnel (``draw_tunnel.DrawTunnel.status()`` :
            ``{running, reason}``) ou ``None`` si inconnu. Quand il est fourni,
            le corps porte ``tunnel_ready`` (le pack a-t-il pu ouvrir sa boucle
            de long-poll ?) et ``tunnel_reason`` (code court du motif) : le
            relais peut alors répondre ``tunnel_not_started`` au lieu d'un 504
            muet, et l'onglet ComfyUI d'AI-Helper affiche POURQUOI.

    Returns:
        dict: ``{"ok": bool, "code": str, "status": int, "reason": str}`` où
        ``code`` ∈ ``FAIL_*`` (vide si ``ok``), ``status`` est le code HTTP
        observé (0 si aucun appel n'est parti) et ``reason`` le motif machine
        renvoyé par le relais (``X-AIH-Reason`` ou ``reason`` du JSON).
        Aucune exception n'est jamais propagée ; ni le jeton ni la clé API
        n'apparaissent dans le rapport.
    """
    token_text = str(token or "").strip()
    if not token_text:
        return _report(False, FAIL_NO_TOKEN)
    try:
        expires_at = int(expires)
    except (TypeError, ValueError):
        logger.warning("[AIH draw relay] enregistrement ignoré : échéance invalide")
        return _report(False, FAIL_BAD_EXPIRES)
    api_url, api_key = _api_credentials()
    if not api_url:
        logger.info(
            "[AIH draw relay] enregistrement ignoré : serveur AI-Helper non configuré"
        )
        return _report(False, FAIL_NO_SERVER)
    if not api_key:
        logger.info(
            "[AIH draw relay] enregistrement ignoré : clé API AI-Helper absente"
        )
        return _report(False, FAIL_NO_API_KEY)
    url = api_url + DRAW_LINKS_PATH
    body = {
        # ``tunnel: true`` = le pack s'ENGAGE à ouvrir le tunnel inverse (le
        # relais n'a donc plus à exiger une URL de pack joignable) ; ``pack_id``
        # identifie le pack qui viendra poller. Aucun ``lan_bases`` : la
        # découverte LAN est abandonnée (l'app utilise l'URL déjà configurée).
        "token": token_text,
        "expires": expires_at,
        "tunnel": True,
        "pack_id": pack_id(),
    }
    ready = tunnel_readiness(tunnel)
    if ready is not None:
        body["tunnel_ready"] = ready
        body["tunnel_reason"] = "" if ready else _tunnel_reason(tunnel)
    try:
        result = await _send("POST", url, api_key, body)
    except Exception as exc:
        # ⚠️ Jamais le jeton ni la clé : seulement le type d'erreur.
        logger.warning("[AIH draw relay] relais injoignable (%s)", type(exc).__name__)
        return _report(False, FAIL_UNREACHABLE)
    try:
        status, reason = _coerce_result(result)
    except (TypeError, ValueError):
        logger.warning("[AIH draw relay] réponse du relais illisible")
        return _report(False, FAIL_REFUSED)
    if 200 <= status < 300:
        logger.info("[AIH draw relay] jeton enregistré auprès du relais (HTTP %s)", status)
        return _report(True, "", status, "")
    logger.warning("[AIH draw relay] enregistrement refusé : HTTP %s%s", status,
                   f" ({reason})" if reason else "")
    if status == 412 or reason == "user_not_configured":
        code = FAIL_NOT_CONFIGURED
    elif status in (401, 403):
        code = FAIL_UNAUTHORIZED
    else:
        code = FAIL_REFUSED
    return _report(False, code, status, reason)


def tunnel_readiness(tunnel):
    """``tunnel_ready`` à déclarer au relais, ou ``None`` si l'état est inconnu.

    Args:
        tunnel: ``{running, reason}`` (``draw_tunnel.DrawTunnel.status()``) ou
            ``None``.

    Returns:
        bool | None: ``True`` si la boucle de long-poll tourne, ``False`` si elle
        n'a pas pu démarrer, ``None`` quand aucun état n'a été fourni (le corps
        n'ajoute alors AUCUN champ : rétro-compatible avec les appelants).
    """
    if not isinstance(tunnel, dict) or "running" not in tunnel:
        return None
    return bool(tunnel.get("running"))


def _tunnel_reason(tunnel):
    """Code court du motif pour lequel le tunnel ne tourne pas (jamais un secret)."""
    if not isinstance(tunnel, dict):
        return ""
    reason = str(tunnel.get("reason") or "").strip()
    return reason[:32] if re.match(r"\A[A-Za-z_][A-Za-z0-9_]*\Z", reason) else ""


async def register_draw_link(token, expires, tunnel=None):
    """Enregistre ``token`` (échéance ``expires``, epoch) auprès d'AI-Helper.

    Args:
        token: jeton de session (capacité).
        expires: échéance de la session (epoch).
        tunnel: état PUBLIC du tunnel (``{running, reason}``), optionnel.

    Returns:
        bool: ``True`` si le relais a accepté le lien, ``False`` sinon (aucune
        exception n'est jamais propagée). Un ``False`` signifie pour l'appelant
        « repli sur l'URL directe du pack » — le MOTIF se lit avec
        :func:`register_draw_link_report`.
    """
    report = await register_draw_link_report(token, expires, tunnel=tunnel)
    return bool(report.get("ok"))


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
        result = await _send("DELETE", url, api_key)
    except Exception as exc:
        logger.info("[AIH draw relay] retrait impossible (%s)", type(exc).__name__)
        return False
    try:
        status, _reason = _coerce_result(result)
    except (TypeError, ValueError):
        return False
    if 200 <= status < 300:
        logger.info("[AIH draw relay] jeton retiré du relais (HTTP %s)", status)
        return True
    logger.info("[AIH draw relay] retrait refusé : HTTP %s", status)
    return False

# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""draw_tunnel.py — TUNNEL INVERSE du dessin (le pack POLL AI-Helper).

Quand le pack ComfyUI est derrière un NAT (AI-Helper ne peut PAS le joindre),
le dessin sur téléphone doit quand même fonctionner. Le pack prend donc
l'INITIATIVE d'une connexion SORTANTE vers AI-Helper et exécute LOCALEMENT les
requêtes que le relais lui confie :

    GET  {api_url}/comfy/tunnel/poll?wait=25&pack_id=<id>   Bearer <api_key>
         → 200 + FRAME de requête, ou 204 (rien à faire), ou 401/403 ;
    POST {api_url}/comfy/tunnel/result                      Bearer <api_key>
         corps = FRAME de résultat → 200.

FRAME de requête :
    {"v": 1, "id": "<uuid4>", "method": "GET"|"POST", "path": "/aih/draw/…",
     "query": {...}, "headers": {"Content-Type": "…"}, "body_b64": "…"|null,
     "deadline_ms": 30000}

FRAME de résultat :
    {"id": "<uuid4>", "status": 200, "headers": {"Content-Type": "…"},
     "body_b64": "…", "error": null}     error ∈ {denied, local_timeout,
                                                 too_large, null}

Règles (verrouillées par ``tests/test_draw_tunnel.py``) :

  1. **LISTE BLANCHE STRICTE** (:data:`WHITELIST`) : la frame est exécutée sur
     la BOUCLE LOCALE du pack (``http://127.0.0.1:<port du PromptServer>``) et
     seulement si son couple (méthode, chemin) y figure, avec des paramètres de
     query bornés à ceux de la route. TOUT LE RESTE est refusé avec
     ``error="denied"`` — notamment ``/aih/blobby/*``, ``/aih/mcp/*``,
     ``/aih/credentials/*``, ``/aih/local/*``, ``/aih/update/*``. Ce n'est PAS
     un proxy générique ;
  2. **aucun en-tête arbitraire** : seul ``Content-Type`` est repris de la
     frame (jamais ``Authorization``, ``Cookie``…) et aucun en-tête de la
     réponse locale n'est relayé hors ``Content-Type`` ;
  3. **bornes** : corps de requête ≤ 12 Mio binaires (16 Mio de base64 dans la
     frame), corps de réponse ≤ 8 Mio, frame de poll ≤ 24 Mio, échéance locale
     1…60 s ;
  4. **aucun secret dans les logs** : ni la clé API, ni le jeton de session, ni
     le corps des frames — seulement des types d'erreur et des codes HTTP ;
  5. **cycle de vie** : la boucle démarre au ``POST /aih/draw-session``, vit
     tant qu'au moins une session existe (+ :data:`GRACE_S` de grâce après la
     disparition de la dernière) et s'arrête sur 401/403, sur credentials
     absents ou sur :func:`stop`. **UN SEUL poll à la fois** (une seule tâche) ;
  6. **repli progressif** : 1 → 2 → 5 → 10 → 30 s (+ jitter) sur erreur
     réseau / 5xx / frame illisible.

Ce module n'importe ni ``aiohttp`` ni ``torch`` au niveau module : il est
chargeable seul (tests isolés).
"""

import asyncio
import base64
import binascii
import json
import logging
import random
import re
import time
import uuid
from typing import NamedTuple

try:  # import à plat (tests) / relatif (package aih)
    from aih import http_body
except ImportError:  # pragma: no cover - package aih
    from .. import http_body  # type: ignore

logger = logging.getLogger("Holaf.DrawTunnel")

# ── Contrat avec AI-Helper (chemins relatifs à ``{api_url}``) ────────────
#: Long-poll des frames de requête (``wait`` en secondes dans la query).
POLL_PATH = "/comfy/tunnel/poll"
#: Dépôt d'une frame de résultat.
RESULT_PATH = "/comfy/tunnel/result"
#: Version du protocole de frame (un champ ``v`` inconnu = frame refusée).
FRAME_VERSION = 1

#: Durée d'attente demandée au long-poll (secondes).
POLL_WAIT_S = 25
#: Marge de temps ajoutée au délai client du long-poll (le serveur tient la
#: requête ``wait`` secondes avant de répondre 204).
POLL_TIMEOUT_MARGIN_S = 10.0
#: Délai maximal d'envoi d'une frame de résultat.
RESULT_TIMEOUT_S = 10.0
#: Micro-pause après un 204 (évite de tourner à vide si le relais ne
#: long-polll pas réellement).
IDLE_S = 0.1
#: Grâce : la boucle survit ``GRACE_S`` secondes à la disparition de la
#: dernière session (le temps qu'une session revienne ou qu'un envoi finisse).
GRACE_S = 60.0

# ── Motifs pour lesquels le tunnel NE TOURNE PAS (valeurs STABLES) ────────
#: Serveur local ComfyUI inconnu (``PromptServer.instance`` absent) : il n'y a
#: personne à servir sur la boucle locale.
REASON_NO_LOOPBACK = "no_loopback"
#: URL du serveur AI-Helper absente des credentials du pack.
REASON_NO_SERVER = "no_server"
#: Clé API AI-Helper absente (ou masquée) dans les credentials du pack.
REASON_NO_API_KEY = "no_api_key"
#: Clé API refusée par AI-Helper (401/403) : la boucle s'est arrêtée.
REASON_API_REFUSED = "api_refused"
#: Plus aucune session de dessin ouverte (la boucle s'est éteinte après la grâce).
REASON_IDLE = "idle"
#: Aucune boucle d'événements disponible pour créer la tâche.
REASON_NO_LOOP = "no_loop"

#: Explication HUMAINE de chaque motif (journal du pack uniquement).
BLOCKER_HELP = {
    REASON_NO_LOOPBACK: "serveur local ComfyUI introuvable",
    REASON_NO_SERVER: "URL du serveur AI-Helper non configurée (Paramètres ▸ AIH · Compte)",
    REASON_NO_API_KEY: "clé API AI-Helper absente (Paramètres ▸ AIH · Compte)",
    REASON_API_REFUSED: "clé API refusée par AI-Helper",
    REASON_IDLE: "plus aucune session de dessin",
    REASON_NO_LOOP: "aucune boucle d'événements",
}
#: Échelle de repli (secondes) sur erreur réseau / 5xx, plafonnée au dernier.
BACKOFF_SECONDS = (1.0, 2.0, 5.0, 10.0, 30.0)
#: Jitter relatif ajouté au repli (0..25 %) pour désynchroniser les packs.
BACKOFF_JITTER_RATIO = 0.25

#: Échéance locale d'exécution d'une frame (ms) — défaut, minimum, maximum.
DEFAULT_DEADLINE_MS = 30000
MIN_DEADLINE_MS = 1000
MAX_DEADLINE_MS = 60000

#: Plafond du corps de RÉPONSE locale encodé dans la frame de résultat.
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
#: Plafond du corps de REQUÊTE, exprimé en OCTETS DÉCODÉS (12 Mio binaires =
#: 16 Mio de base64 dans la frame) — SOURCE UNIQUE de la borne.
MAX_REQUEST_BYTES = 12 * 1024 * 1024
#: Plafond de la chaîne base64 reçue dans la frame, DÉDUIT de
#: :data:`MAX_REQUEST_BYTES` (garde-fou de lecture : on refuse AVANT de décoder).
MAX_BODY_B64_CHARS = ((MAX_REQUEST_BYTES + 2) // 3) * 4
#: Plafond d'une frame de poll lue dans la réponse d'AI-Helper.
MAX_FRAME_BYTES = 24 * 1024 * 1024
#: Plafond d'une valeur de query (les réglages de résolution tiennent en 8 car.).
MAX_QUERY_VALUE = 64
#: Plafond d'une valeur d'en-tête relayée (``Content-Type`` : frontière comprise).
MAX_HEADER_VALUE = 128
#: Plafond de la longueur d'un chemin accepté.
MAX_PATH_LENGTH = 512

# ── Codes d'erreur de la frame de résultat (valeurs STABLES) ────────────
ERROR_DENIED = "denied"
ERROR_LOCAL_TIMEOUT = "local_timeout"
ERROR_TOO_LARGE = "too_large"

#: Code HTTP associé à chaque erreur (rendu tel quel si l'appelant relaie le
#: statut au lieu de traduire le code).
ERROR_STATUS = {
    ERROR_DENIED: 403,
    ERROR_LOCAL_TIMEOUT: 504,
    ERROR_TOO_LARGE: 413,
}

# ── Liste blanche (SOURCE UNIQUE : pas de proxy générique) ──────────────
#: Forme d'un jeton de session (``secrets.token_urlsafe(16)`` = 22 caractères).
TOKEN_PATTERN = r"[A-Za-z0-9_-]{22}"
#: Les 6 réglages de résolution relayés par ``GET /aih/node-image/size``
#: (miroir de ``SIZE_PARAMS`` côté AI-Helper et de ``aih.node_image``).
SIZE_PARAMS = (
    "model_type", "use_hd", "megapixels", "multiple_of", "aspect_ratio", "orientation",
)

#: ``(méthode, motif de chemin, clés de query autorisées)``.
#:
#: * ``POST /aih/draw/<jeton>``          → le PNG de l'app (multipart) ;
#: * ``POST /aih/draw/<jeton>/connect``  → la CONNEXION de l'app (QR retiré) ;
#: * ``GET  /aih/draw/<jeton>/image``    → l'image courante de la session (PNG) ;
#: * ``GET  /aih/node-image/size``       → la résolution cible (query bornée) ;
#: * ``GET  /aih/monitor``               → l'instantané du monitoring ;
#: * ``GET  /aih/monitor/preview``       → la dernière trame de prévisualisation ;
#: * ``GET  /aih/draw-session/<jeton>``  → la SONDE du mode direct (lecture
#:   seule, aucun effet de bord : ``SessionRegistry.get`` n'écrit rien).
#:
#: ⚠️ Le pack ne sert AUCUNE page web de dessin (l'app native de dessin est le
#: seul client) : il n'y a donc AUCUNE route ``GET /aih/draw/<jeton>``.
WHITELIST = (
    ("POST", re.compile(r"\A/aih/draw/%s\Z" % TOKEN_PATTERN), frozenset()),
    ("POST", re.compile(r"\A/aih/draw/%s/connect\Z" % TOKEN_PATTERN), frozenset()),
    ("GET", re.compile(r"\A/aih/draw/%s/image\Z" % TOKEN_PATTERN), frozenset()),
    ("GET", re.compile(r"\A/aih/node-image/size\Z"), frozenset(SIZE_PARAMS)),
    ("GET", re.compile(r"\A/aih/monitor\Z"), frozenset()),
    ("GET", re.compile(r"\A/aih/monitor/preview\Z"), frozenset()),
    ("GET", re.compile(r"\A/aih/draw-session/%s\Z" % TOKEN_PATTERN), frozenset()),
)

#: Identifiant de frame (uuid4 avec tirets, tolérant : 8..64 caractères sûrs).
_ID_RE = re.compile(r"\A[A-Za-z0-9_-]{8,64}\Z")

#: Hôtes de la boucle locale : la requête locale ne sort JAMAIS de la machine.
LOOPBACK_PREFIXES = ("http://127.0.0.1:", "http://[::1]:", "http://localhost:")


class Verdict(NamedTuple):
    """Verdict de la liste blanche : requête normalisée OU erreur + motif."""

    request: dict | None
    error: str | None
    detail: str


# ── Boucle locale du pack ───────────────────────────────────────────────


def loopback_base():
    """Base LOCALE du serveur ComfyUI (``http://127.0.0.1:<port>``) ou ``""``.

    Le port vient de ``PromptServer.instance`` (source unique :
    ``aih.mcp_comfy.port_serveur``) et JAMAIS de la frame reçue. Hors runtime
    ComfyUI (tests, script isolé) il n'y a aucun serveur local : la base est
    VIDE et le tunnel ne démarre pas (personne à servir).
    """
    try:
        from aih import mcp_comfy

        if mcp_comfy._instance_serveur() is None:
            return ""
        return str(mcp_comfy.url_base() or "").rstrip("/")
    except Exception:  # pragma: no cover - défense
        return ""


def _is_loopback(base):
    """Vrai si ``base`` est une origine de boucle locale (jamais un hôte tiers)."""
    text = str(base or "").strip().lower()
    return any(text.startswith(prefix) for prefix in LOOPBACK_PREFIXES)


# ── Validation d'une frame (liste blanche) ──────────────────────────────


def _clean_header_value(value):
    """Valeur d'en-tête relayable (sans CR/LF ni caractère de contrôle), ou ``None``."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > MAX_HEADER_VALUE:
        return None
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text):
        return None
    return text


def _allowed_query_keys(method, path):
    """Clés de query autorisées pour ``(method, path)``, ou ``None`` si refusé."""
    for entry_method, pattern, query_keys in WHITELIST:
        if entry_method == method and pattern.match(path):
            return query_keys
    return None


def check_frame(frame):
    """Valide une frame de requête et rend la requête LOCALE normalisée.

    Returns:
        Verdict: ``request`` est un dict ``{id, method, path, query, headers,
        body, deadline_s}`` prêt à être exécuté, ou ``None`` avec ``error`` ∈
        ``denied`` / ``too_large`` et ``detail`` (motif court pour le log —
        jamais un contenu de la frame).
    """
    if not isinstance(frame, dict):
        return Verdict(None, ERROR_DENIED, "frame illisible")
    if frame.get("v") != FRAME_VERSION:
        return Verdict(None, ERROR_DENIED, "version de frame inconnue")
    frame_id = frame.get("id")
    if not isinstance(frame_id, str) or not _ID_RE.match(frame_id):
        return Verdict(None, ERROR_DENIED, "identifiant de frame invalide")
    raw_method = frame.get("method")
    method = raw_method.upper() if isinstance(raw_method, str) else ""
    path = frame.get("path")
    if not isinstance(path, str) or not path.startswith("/") or len(path) > MAX_PATH_LENGTH:
        return Verdict(None, ERROR_DENIED, "chemin invalide")
    allowed_keys = _allowed_query_keys(method, path)
    if allowed_keys is None:
        return Verdict(None, ERROR_DENIED, "chemin hors de la liste blanche")

    # ── query : uniquement les clés de la route, valeurs bornées ────────
    raw_query = frame.get("query")
    if raw_query is None:
        raw_query = {}
    if not isinstance(raw_query, dict):
        return Verdict(None, ERROR_DENIED, "query invalide")
    query = {}
    for key, value in raw_query.items():
        if not isinstance(key, str) or key not in allowed_keys:
            return Verdict(None, ERROR_DENIED, "paramètre de query hors liste blanche")
        if value is None:
            value = ""
        if not isinstance(value, str) or len(value) > MAX_QUERY_VALUE:
            return Verdict(None, ERROR_DENIED, "valeur de query invalide")
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
            return Verdict(None, ERROR_DENIED, "valeur de query invalide")
        query[key] = value

    # ── en-têtes : Content-Type SEUL (jamais Authorization/Cookie) ───────
    raw_headers = frame.get("headers")
    if raw_headers is None:
        raw_headers = {}
    if not isinstance(raw_headers, dict):
        return Verdict(None, ERROR_DENIED, "en-têtes invalides")
    headers = {}
    for name, value in raw_headers.items():
        if not isinstance(name, str) or name.lower() != "content-type":
            return Verdict(None, ERROR_DENIED, "en-tête hors liste blanche")
        cleaned = _clean_header_value(value)
        if cleaned is None:
            return Verdict(None, ERROR_DENIED, "en-tête invalide")
        headers["Content-Type"] = cleaned

    # ── corps : borné en OCTETS DÉCODÉS (12 Mio binaires = 16 Mio de base64) ──
    raw_body = frame.get("body_b64")
    body = b""
    if raw_body not in (None, ""):
        if not isinstance(raw_body, str):
            return Verdict(None, ERROR_DENIED, "corps de requête invalide")
        if len(raw_body) > MAX_BODY_B64_CHARS:
            return Verdict(None, ERROR_TOO_LARGE, "corps de requête trop volumineux")
        try:
            body = base64.b64decode(raw_body, validate=True)
        except (binascii.Error, ValueError):
            return Verdict(None, ERROR_DENIED, "corps de requête illisible")
        if len(body) > MAX_REQUEST_BYTES:
            return Verdict(None, ERROR_TOO_LARGE, "corps de requête trop volumineux")
    if method == "GET" and body:
        return Verdict(None, ERROR_DENIED, "corps interdit sur un GET")

    # ── échéance locale (bornée) ──────────────────────────────────────────
    raw_deadline = frame.get("deadline_ms", DEFAULT_DEADLINE_MS)
    try:
        deadline_ms = int(raw_deadline)
    except (TypeError, ValueError):
        deadline_ms = DEFAULT_DEADLINE_MS
    deadline_ms = max(MIN_DEADLINE_MS, min(MAX_DEADLINE_MS, deadline_ms))

    return Verdict(
        {
            "id": frame_id,
            "method": method,
            "path": path,
            "query": query,
            "headers": headers,
            "body": body,
            "deadline_ms": deadline_ms,
        },
        None,
        "",
    )


def _frame_identifier(frame):
    """Identifiant de frame utilisable (celui reçu, sinon un uuid4 neuf)."""
    if isinstance(frame, dict):
        value = frame.get("id")
        if isinstance(value, str) and _ID_RE.match(value):
            return value
    return str(uuid.uuid4())


def result_frame(frame_id, status, headers, body, error=None):
    """Construit la frame de RÉSULTAT (contrat commun avec AI-Helper)."""
    return {
        "id": str(frame_id),
        "status": int(status),
        "headers": dict(headers or {}),
        "body_b64": base64.b64encode(body).decode("ascii") if body else "",
        "error": error,
    }


# ── Exécution locale d'une frame ─────────────────────────────────────────


async def execute_frame(frame, base_url=None):
    """Exécute une frame sur la BOUCLE LOCALE du pack et rend sa frame de résultat.

    Args:
        frame: frame de requête décodée (JSON d'AI-Helper).
        base_url: origine locale à utiliser (défaut : :func:`loopback_base`) —
            paramètre d'injection pour les tests uniquement.

    Returns:
        dict: frame de résultat ``{id, status, headers, body_b64, error}``.
        Ne lève jamais : une frame refusée rend ``error="denied"``, une réponse
        trop grosse ``error="too_large"``, une échéance dépassée
        ``error="local_timeout"``.
    """
    frame_id = _frame_identifier(frame)
    verdict = check_frame(frame)
    if verdict.request is None:
        logger.info("[AIH draw tunnel] frame refusée (%s)", verdict.detail)
        return result_frame(frame_id, ERROR_STATUS.get(verdict.error, 403), {},
                            b"", verdict.error)

    base = (loopback_base() if base_url is None else str(base_url)).rstrip("/")
    if not _is_loopback(base):
        logger.info("[AIH draw tunnel] frame non exécutée : boucle locale inconnue")
        return result_frame(frame_id, 503, {}, b"", ERROR_DENIED)

    request_ = verdict.request
    url = base + request_["path"]
    deadline_s = float(request_["deadline_ms"]) / 1000.0
    try:
        import aiohttp  # import paresseux : module testable sans aiohttp
    except Exception:  # pragma: no cover - aiohttp fait partie du pack
        return result_frame(frame_id, 503, {}, b"", ERROR_DENIED)

    timeout = aiohttp.ClientTimeout(total=deadline_s)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.request(
                request_["method"],
                url,
                params=request_["query"] or None,
                headers=request_["headers"] or None,
                data=request_["body"] if request_["method"] == "POST" else None,
                allow_redirects=False,
            ) as resp:
                status = int(resp.status)
                content_type = _clean_header_value(resp.headers.get("Content-Type", ""))
                payload = await _read_all_bounded(resp, MAX_RESPONSE_BYTES)
                if payload is None:
                    logger.info("[AIH draw tunnel] réponse locale trop volumineuse "
                                "(plafond de %d o dépassé)", MAX_RESPONSE_BYTES)
                    return result_frame(frame_id, ERROR_STATUS[ERROR_TOO_LARGE], {},
                                        b"", ERROR_TOO_LARGE)
                headers = {"Content-Type": content_type} if content_type else {}
                return result_frame(frame_id, status, headers, payload, None)
    except asyncio.TimeoutError:
        logger.info("[AIH draw tunnel] requête locale expirée (délai %d ms)",
                    request_["deadline_ms"])
        return result_frame(frame_id, ERROR_STATUS[ERROR_LOCAL_TIMEOUT], {},
                            b"", ERROR_LOCAL_TIMEOUT)
    except Exception as exc:
        # Jamais le corps de la frame ni un secret : seulement le type d'erreur.
        logger.info("[AIH draw tunnel] requête locale impossible (%s)", type(exc).__name__)
        return result_frame(frame_id, 502, {}, b"", ERROR_LOCAL_TIMEOUT)


# ── Repli progressif ────────────────────────────────────────────────────


def backoff_delay(attempt):
    """Délai de repli (secondes) après ``attempt`` échecs consécutifs (1 → 30 s).

    L'échelle :data:`BACKOFF_SECONDS` est plafonnée à sa dernière valeur ; un
    jitter relatif (0…:data:`BACKOFF_JITTER_RATIO`) désynchronise les packs.
    """
    index = max(1, int(attempt)) - 1
    base = float(BACKOFF_SECONDS[min(index, len(BACKOFF_SECONDS) - 1)])
    if BACKOFF_JITTER_RATIO <= 0:
        return base
    return base * (1.0 + random.random() * BACKOFF_JITTER_RATIO)


# ── La boucle de long-poll (UN seul poll à la fois) ──────────────────────


async def _read_all_bounded(resp, limit):
    """Lit TOUT le corps d'une réponse HTTP, borné à ``limit`` octets.

    ⚠️ ``StreamReader.read(n)`` ne rend QUE ce qui est déjà en tampon : sur une
    réponse de plusieurs Mio (une frame de poll qui porte un dessin en base64),
    il rend le premier morceau (~64–128 Kio) et le JSON est tronqué — la frame
    était alors jetée en silence, le relais attendait son résultat jusqu'au
    délai (504 ``tunnel_timeout``). On consomme donc le flux par morceaux
    jusqu'à EOF, en refusant dès que la borne est dépassée.

    L'implémentation est PARTAGÉE (:func:`aih.http_body.read_body_bounded`) avec
    les corps de requête de ``aih/mcp_canvas.py`` et ``aih/mcp_gateway.py``.

    Returns:
        bytes | None: le corps complet, ou ``None`` s'il dépasse ``limit``
        (``Content-Length`` annoncé trop grand, ou compteur dépassé en cours
        de lecture).
    """
    return await http_body.read_body_bounded(resp, limit)


class DrawTunnel:
    """Tunnel inverse : UNE tâche, UN poll à la fois, pilotée par les sessions.

    La boucle est créée par :meth:`session_started` (route ``POST
    /aih/draw-session``) sur la boucle d'événements courante. Elle vit tant
    qu'une session enregistrée existe dans ``aih.phone_draw.REGISTRY``
    (+ :data:`GRACE_S` de grâce), et s'arrête d'elle-même sur 401/403, sur
    credentials absents ou quand il n'y a plus rien à servir.
    """

    def __init__(self, wait=POLL_WAIT_S, grace=GRACE_S):
        self._wait = float(wait)
        self._grace = float(grace)
        self._task = None
        self._sessions = set()
        self._stop_event = None
        self._stopping = False
        self._reason = ""

    # ── Diagnostic (état PUBLIC, aucun secret) ───────────────────────────

    def status(self):
        """État PUBLIC du tunnel : ``{running, reason}`` (jamais un secret).

        ``reason`` dit POURQUOI la boucle ne tourne pas (``no_loopback``,
        ``no_api_key``, ``no_server``, ``api_refused``, ``idle``…), ou ``""``
        quand elle tourne. Sans ce motif, un tunnel qui ne démarre pas est
        totalement SILENCIEUX : la node et AI-Helper ne peuvent que constater
        l'absence de réponse (et répondre un 504 incompréhensible).
        """
        running = self.is_running()
        return {"running": running, "reason": "" if running else self._reason}

    # ── Cycle de vie (appelé par les routes : JAMAIS bloquant) ───────────

    def session_started(self, token):
        """Une session vient d'être créée : (re)démarre la boucle si besoin.

        Appelable même si une tâche précédente s'est arrêtée (erreur, 401/403,
        plus de session) : une tâche morte est recréée, une tâche vivante est
        laissée telle quelle (« un seul poll à la fois »).

        Returns:
            dict: :meth:`status` — ``{running, reason}`` (le motif est renseigné
            quand la boucle n'a PAS pu démarrer).
        """
        token_text = str(token or "").strip()
        if token_text:
            self._sessions.add(token_text)
        self._stopping = False
        blocker = self._start_blocker()
        if blocker:
            self._reason = blocker
            logger.warning(
                "[AIH draw tunnel] tunnel NON démarré (%s) : %s",
                blocker, BLOCKER_HELP.get(blocker, "condition manquante"))
            return self.status()
        self._ensure_task()
        return self.status()

    def session_released(self, token):
        """La session est jetée : la boucle s'éteindra après la grâce."""
        token_text = str(token or "").strip()
        if token_text:
            self._sessions.discard(token_text)

    def is_running(self):
        """Vrai si la boucle tourne (une seule tâche à la fois)."""
        return self._task is not None and not self._task.done()

    async def stop(self):
        """Arrête la boucle tout de suite (annulation) et vide les sessions."""
        self._sessions.clear()
        self._stopping = True
        if self._stop_event is not None:
            self._stop_event.set()
        task = self._task
        self._task = None
        if task is None or task.done():
            return
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass

    def _start_blocker(self):
        """Motif qui EMPÊCHE la boucle de démarrer, ou ``""`` s'il n'y en a pas."""
        if not loopback_base():
            return REASON_NO_LOOPBACK
        try:
            from aih import draw_relay

            api_url, api_key = draw_relay.api_credentials()
        except Exception:  # pragma: no cover - défense
            return REASON_NO_SERVER
        if not api_url:
            return REASON_NO_SERVER
        if not api_key:
            return REASON_NO_API_KEY
        return ""

    def _can_start(self):
        """Y a-t-il un serveur local ET des credentials utilisables ?"""
        return not self._start_blocker()

    def _ensure_task(self):
        """Crée la tâche de la boucle si elle ne tourne pas déjà.

        Returns:
            bool: ``True`` si une tâche tourne (créée ou déjà là).
        """
        if self.is_running():
            return True
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._reason = REASON_NO_LOOP
            return False  # hors boucle d'événements : rien à démarrer
        self._stopping = False
        self._stop_event = asyncio.Event()
        self._task = loop.create_task(self._loop())
        self._reason = ""
        return True

    # ── Session vivante ? ────────────────────────────────────────────────

    def _has_live_session(self):
        """Vrai si au moins une session enregistrée vit encore (purge le reste)."""
        if not self._sessions:
            return False
        try:
            from aih import phone_draw

            registry = phone_draw.REGISTRY
        except Exception:  # pragma: no cover - défense
            return bool(self._sessions)
        for token in list(self._sessions):
            if registry.get(token) is None:
                self._sessions.discard(token)
        return bool(self._sessions)

    async def _sleep(self, delay):
        """Attente interruptible ; rend ``True`` si la boucle doit s'arrêter."""
        if delay <= 0:
            await asyncio.sleep(0)
            return self._stopping
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=float(delay))
            return True
        except asyncio.TimeoutError:
            return self._stopping

    # ── Le long-poll et le dépôt du résultat ─────────────────────────────

    async def _poll(self, api_url, api_key):
        """UN long-poll vers AI-Helper. Rend ``(status, frame|None)``.

        Lève sur erreur réseau / timeout : c'est la boucle qui décide du repli.
        """
        import aiohttp  # import paresseux (tests sans aiohttp)

        from aih import draw_relay

        params = {"wait": str(int(self._wait)), "pack_id": draw_relay.pack_id()}
        headers = {
            "Authorization": "Bearer " + api_key,
            "Accept": "application/json",
        }
        timeout = aiohttp.ClientTimeout(total=self._wait + POLL_TIMEOUT_MARGIN_S)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(api_url + POLL_PATH, params=params,
                                   headers=headers) as resp:
                status = int(resp.status)
                if status != 200:
                    return status, None
                raw = await _read_all_bounded(resp, MAX_FRAME_BYTES)
                if raw is None:
                    logger.info("[AIH draw tunnel] frame de poll trop volumineuse "
                                "(> %d o)", MAX_FRAME_BYTES)
                    return 200, None
                try:
                    frame = json.loads(raw.decode("utf-8"))
                except Exception:
                    logger.info("[AIH draw tunnel] frame de poll illisible")
                    return 200, None
                return 200, (frame if isinstance(frame, dict) else None)

    async def _post_result(self, api_url, api_key, result):
        """Dépose une frame de résultat (timeout court, lève sur échec)."""
        import aiohttp

        payload = json.dumps(result).encode("utf-8")
        headers = {
            "Authorization": "Bearer " + api_key,
            "Content-Type": "application/json",
        }
        timeout = aiohttp.ClientTimeout(total=RESULT_TIMEOUT_S)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(api_url + RESULT_PATH, data=payload,
                                    headers=headers) as resp:
                status = int(resp.status)
                if status in (401, 403):
                    raise PermissionError("clé API refusée pour le résultat")
                if status >= 400:
                    raise RuntimeError("résultat refusé (HTTP %d)" % status)
                return status

    # ── La boucle ─────────────────────────────────────────────────────────

    async def _loop(self):
        """Boucle de long-poll : poll → exécution locale → résultat → repos."""
        from aih import draw_relay

        attempt = 0
        idle_since = None
        try:
            while not self._stopping:
                # Une session vit-elle encore ? Sinon on éteint après la grâce.
                if self._has_live_session():
                    idle_since = None
                else:
                    now = time.monotonic()
                    if idle_since is None:
                        idle_since = now
                    if now - idle_since >= self._grace:
                        logger.info("[AIH draw tunnel] plus aucune session : tunnel arrêté")
                        self._reason = REASON_IDLE
                        break

                api_url, api_key = draw_relay.api_credentials()
                if not api_url or not api_key:
                    logger.warning(
                        "[AIH draw tunnel] arrêt : %s",
                        "URL du serveur AI-Helper absente" if not api_url
                        else "clé API AI-Helper absente")
                    self._reason = REASON_NO_SERVER if not api_url else REASON_NO_API_KEY
                    break
                base = loopback_base()
                if not base:
                    logger.warning("[AIH draw tunnel] arrêt : serveur local inconnu")
                    self._reason = REASON_NO_LOOPBACK
                    break

                try:
                    status, frame = await self._poll(api_url, api_key)
                except Exception as exc:
                    attempt += 1
                    delay = backoff_delay(attempt)
                    # Jamais la clé API ni un jeton : seulement le type d'erreur.
                    logger.info("[AIH draw tunnel] poll en échec (%s) : essai dans %.1f s",
                                type(exc).__name__, delay)
                    if await self._sleep(delay):
                        break
                    continue

                if status in (401, 403):
                    logger.warning(
                        "[AIH draw tunnel] clé API refusée par AI-Helper (HTTP %s) : "
                        "tunnel arrêté", status)
                    self._reason = REASON_API_REFUSED
                    break
                if status == 204:
                    attempt = 0
                    if await self._sleep(IDLE_S):
                        break
                    continue
                if status != 200 or frame is None:
                    attempt += 1
                    delay = backoff_delay(attempt)
                    logger.info("[AIH draw tunnel] poll refusé (HTTP %s) : essai dans %.1f s",
                                status, delay)
                    if await self._sleep(delay):
                        break
                    continue

                attempt = 0
                result = await execute_frame(frame, base)
                try:
                    await self._post_result(api_url, api_key, result)
                except PermissionError:
                    logger.warning("[AIH draw tunnel] clé API refusée pour le résultat : "
                                   "tunnel arrêté")
                    self._reason = REASON_API_REFUSED
                    break
                except Exception as exc:
                    logger.info("[AIH draw tunnel] résultat non transmis (%s)",
                                type(exc).__name__)
        finally:
            # Ne remet à zéro QUE notre propre tâche : une nouvelle session a pu
            # (re)démarrer une boucle pendant l'arrêt de celle-ci — écraser
            # ``_task`` alors ferait croire que rien ne tourne et lancerait un
            # SECOND poll concurrent.
            if self._task is asyncio.current_task():
                self._task = None
                self._stop_event = None


#: Tunnel du process (piloté par les routes ``phone-draw``).
TUNNEL = DrawTunnel()


def session_started(token):
    """Raccourci : la session ``token`` vient d'être créée (jamais bloquant).

    Returns:
        dict: :meth:`DrawTunnel.status` — ``{running, reason}`` (le motif est
        renseigné quand la boucle n'a PAS pu démarrer).
    """
    return TUNNEL.session_started(token)


def session_released(token):
    """Raccourci : la session ``token`` a été jetée (jamais bloquant)."""
    TUNNEL.session_released(token)

# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""phone_draw.py — registre des sessions de dessin ÉPHÉMÈRES (AIHPhoneCanvas).

La node ``AIHPhoneCanvas`` (``nodes/holaf_phone_canvas.py``) appaire un
téléphone par QR code. Le canal d'appairage est un JETON ALÉATOIRE à USAGE
UNIQUE, gardé EN MÉMOIRE du process — rien n'est écrit sur le disque, rien ne
survit à un redémarrage de ComfyUI :

  * ``POST   /aih/draw-session``        → crée une session (``{token, ttl}``) ;
  * ``GET    /aih/draw-session/{token}`` → état (``pending`` / ``done`` /
    ``expired``) pour le polling de la node ;
  * ``DELETE /aih/draw-session/{token}`` → jette le jeton (re-clic sur la node) ;
  * ``GET    /aih/draw/{token}``        → la page de dessin (téléphone) ;
  * ``POST   /aih/draw/{token}``        → le PNG du téléphone (usage unique).

Règles du registre (verrouillées par ``tests/test_phone_canvas.py``) :

  1. **jeton** = ``secrets.token_urlsafe(16)`` (imprévisible, ~22 caractères) ;
  2. **TTL** = 900 s par défaut, surchargeable par ``AIH_PHONE_DRAW_TTL`` et
     BORNÉ (``MIN_TTL`` … ``MAX_TTL``) : une valeur absurde ne peut ni expirer
     dans la milliseconde ni ouvrir un lien éternel ;
  3. **usage unique** : le premier ``POST /aih/draw/{token}`` consommé passe la
     session à ``done`` ; un second envoi reçoit 410 (jamais un second fichier) ;
  4. **expiration** : l'état est calculé PARESSEUSEMENT à chaque lecture
     (comparaison d'horodatage) — aucun minuteur à gérer ; une session expirée
     répond ``expired`` puis est purgée après un DÉLAI DE GRÂCE (le temps que
     la node lise l'état au lieu d'un 404 sec) ;
  5. **borne** : au plus ``MAX_SESSIONS`` entrées (64) — au-delà, les entrées
     les plus anciennes (expirées d'abord) sont évincées.

Ce module n'importe ni ``aiohttp`` ni ``torch`` : il est testable seul.
"""

import logging
import os
import secrets
import threading
import time

logger = logging.getLogger("Holaf.PhoneDraw")

#: TTL par défaut d'une session de dessin (15 minutes).
DEFAULT_TTL = 900

#: Variable d'environnement qui surcharge le TTL (en secondes).
ENV_TTL = "AIH_PHONE_DRAW_TTL"

#: Bornes du TTL : trop court, l'utilisateur n'a pas le temps d'ouvrir le lien ;
#: trop long, un lien oublié reste vivant indéfiniment.
MIN_TTL = 30
MAX_TTL = 7200

#: Nombre maximal de sessions vivantes simultanées (borne mémoire).
MAX_SESSIONS = 64

#: Délai de GRÂCE après expiration : la session reste lisible en état
#: ``expired`` (au lieu de disparaître en 404) le temps que la node le constate.
EXPIRED_GRACE = 300

#: États possibles d'une session.
STATE_PENDING = "pending"
STATE_DONE = "done"
STATE_EXPIRED = "expired"


def ttl_seconds():
    """TTL courant d'une session (``AIH_PHONE_DRAW_TTL``, borné à MIN..MAX).

    Lu à CHAQUE création : la variable d'environnement prend effet sans
    redémarrage, et un test peut l'abaisser sans toucher au code.
    """
    raw = os.environ.get(ENV_TTL, "")
    value = DEFAULT_TTL
    if raw:
        try:
            value = int(float(str(raw).strip()))
        except (TypeError, ValueError):
            value = DEFAULT_TTL
    return max(MIN_TTL, min(MAX_TTL, value))


def new_token():
    """Jeton de session : ``secrets.token_urlsafe(16)`` (jamais devinable)."""
    return secrets.token_urlsafe(16)


def new_name():
    """Nom de fichier neuf : ``img_<16 hex>.png`` (forme exigée par ``NAME_RE``)."""
    return "img_" + secrets.token_hex(8) + ".png"


class SessionRegistry:
    """Registre en mémoire des sessions de dessin (thread-safe, sans disque).

    L'horloge est un ATTRIBUT (``clock``) pour que les tests puissent avancer le
    temps sans ``sleep``.
    """

    def __init__(self, clock=time.time, max_sessions=MAX_SESSIONS):
        self.clock = clock
        self.max_sessions = max(1, int(max_sessions))
        self._items = {}
        self._lock = threading.Lock()

    # ── Purge / borne ───────────────────────────────────────────────────

    def _purge_locked(self, now, keep=None):
        """Retire les entrées expirées depuis plus que la grâce (ou en trop)."""
        for token in list(self._items):
            if token == keep:
                continue
            record = self._items[token]
            if now >= record["expires"] + EXPIRED_GRACE:
                self._items.pop(token, None)
        if len(self._items) <= self.max_sessions:
            return
        # Trop de sessions : on évince les plus anciennes, en commençant par
        # celles qui sont déjà consommées ou expirées.
        def _rank(entry):
            token, record = entry
            dead = record["state"] != STATE_PENDING or now >= record["expires"]
            return (0 if dead else 1, record["created"], token)

        for token, _record in sorted(self._items.items(), key=_rank):
            if len(self._items) <= self.max_sessions:
                break
            if token != keep:
                self._items.pop(token, None)

    # ── État calculé ────────────────────────────────────────────────────

    @staticmethod
    def _state_of(record, now):
        """État EFFECTIF d'une session à l'instant ``now`` (expiration paresseuse)."""
        if record["state"] == STATE_PENDING and now >= record["expires"]:
            return STATE_EXPIRED
        return record["state"]

    def _view(self, record, now):
        """Vue PUBLIQUE d'une session (jamais la structure interne)."""
        state = self._state_of(record, now)
        remaining = 0 if state != STATE_PENDING else max(0, int(record["expires"] - now))
        return {
            "token": record["token"],
            "name": record["name"],
            "width": int(record["width"]),
            "height": int(record["height"]),
            "mode": record["mode"],
            "state": state,
            "rev": int(record["rev"]),
            "created": float(record["created"]),
            "expires": float(record["expires"]),
            "remaining": remaining,
            "settings": dict(record["settings"]),
        }

    # ── API ─────────────────────────────────────────────────────────────

    def create(self, name, width, height, mode, settings, ttl=None):
        """Crée une session et rend sa vue publique (``token`` inclus).

        Args:
            name: nom de BASE du fichier cible (``img_<alnum>.png``) — validé
                par l'appelant (route) ; c'est LUI qui sera imposé à l'envoi.
            width: largeur cible (px).
            height: hauteur cible (px).
            mode: mode de conversion (``letterbox``/``crop``/``scale``).
            settings: les 6 réglages de résolution normalisés (dict).
            ttl: durée de vie en secondes (défaut : :func:`ttl_seconds`).
        """
        now = self.clock()
        lifetime = ttl_seconds() if ttl is None else max(MIN_TTL, min(MAX_TTL, int(ttl)))
        record = {
            "token": new_token(),
            "name": str(name),
            "width": int(width),
            "height": int(height),
            "mode": str(mode),
            "state": STATE_PENDING,
            "rev": 0,
            "created": now,
            "expires": now + lifetime,
            "settings": dict(settings or {}),
        }
        with self._lock:
            self._items[record["token"]] = record
            self._purge_locked(now, keep=record["token"])
            return self._view(record, now)

    def get(self, token):
        """Vue publique de la session ``token``, ou ``None`` si inconnue."""
        token = str(token or "")
        if not token:
            return None
        now = self.clock()
        with self._lock:
            self._purge_locked(now)
            record = self._items.get(token)
            if record is None:
                return None
            return self._view(record, now)

    def delete(self, token):
        """Retire la session (True si elle existait)."""
        token = str(token or "")
        if not token:
            return False
        with self._lock:
            return self._items.pop(token, None) is not None

    def mark_done(self, token, rev, width, height, settings=None):
        """Consomme la session après un envoi réussi (USAGE UNIQUE).

        Returns:
            dict|None: la vue publique de la session consommée, ou ``None`` si
            la session est inconnue, DÉJÀ CONSOMMÉE ou expirée (l'appelant
            répond alors 410 — jamais d'écrasement).
        """
        token = str(token or "")
        if not token:
            return None
        now = self.clock()
        with self._lock:
            record = self._items.get(token)
            if record is None:
                return None
            if self._state_of(record, now) != STATE_PENDING:
                return None
            record["state"] = STATE_DONE
            record["rev"] = int(rev)
            record["width"] = int(width)
            record["height"] = int(height)
            if settings:
                record["settings"] = dict(settings)
            return self._view(record, now)

    def clear(self):
        """Vide le registre (tests uniquement)."""
        with self._lock:
            self._items.clear()

    def __len__(self):
        with self._lock:
            return len(self._items)


#: Registre du process (utilisé par les routes ; les tests le vident/le pilotent).
REGISTRY = SessionRegistry()


def reset():
    """Vide le registre du process (tests, jamais le runtime)."""
    REGISTRY.clear()

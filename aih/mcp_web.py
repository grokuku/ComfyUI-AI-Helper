# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_web.py — Outils MCP d'accès web (LOT ④), permission ``web``.

⚠️ **AUCUNE politique anti-SSRF n'est réécrite ici.** Toute la chaîne de
défense est celle qui protège déjà ``POST /aih/blobby/download`` :

- ``aih/web_fetch.py`` : schémas autorisés (``http``/``https`` seulement, donc
  ``file://`` refusé), résolution DNS puis **contrôle de l'IP épinglée** contre
  ``BLOCKED_NETWORKS`` (boucle locale, liens-locaux, métadonnées cloud
  ``169.254.169.254``, plages privées…), résolveur épinglé (anti-rebinding),
  revalidation de CHAQUE redirection, plafonds de taille, quota de dossier,
  espace disque, écriture atomique ``.part`` → ``os.replace`` ;
- ``aih/routes.py`` : ``_blobby_download_settings`` (plafonds bornés) et
  ``_blobby_download_directory`` (destination = **enum serveur**, jamais un
  chemin client).

``web_download`` **appelle ces fonctions telles quelles** : la route
``POST /aih/blobby/download`` n'est pas touchée (elle doit rester identique pour
Blobby), et l'outil MCP hérite automatiquement de toute amélioration future de
la politique.

``read_page`` — **non livré, et voici pourquoi** : ce que fait Blobby sous ce
nom n'appelle PAS le pack. ``js/blobby_tools.js`` (``read_page``) envoie un
``POST /api/librarian/read`` au backend **AI-Helper** (Bearer), un service
distinct qui délègue à Libry. Il n'existe **aucune route serveur** dans ce pack
pour lire une page (vérifié : zéro occurrence de « librarian » dans les
fichiers Python du pack). Livrer ``read_page`` supposerait soit d'écrire une
seconde implémentation d'extraction de texte (hors périmètre, et divergente du
backend), soit d'appeler un service dont le pack ne connaît ni l'URL ni le
jeton. On ne livre donc **que** ``web_download``, et l'onglet « AIH · MCP » le
dit explicitement à l'utilisateur.
"""

import asyncio
import json
import logging
import threading

try:  # import à plat (tests) / relatif (package aih)
    from aih import mcp_gateway
    from aih import web_fetch as _web_fetch
    from aih.mcp_outils import (
        ArgumentsInvalides,
        _arg_texte,
        _echec,
        _resultat,
        outil_mcp,
    )
except ImportError:  # pragma: no cover - package aih
    from .. import mcp_gateway  # type: ignore
    from .. import web_fetch as _web_fetch  # type: ignore
    from ..mcp_outils import (  # type: ignore
        ArgumentsInvalides,
        _arg_texte,
        _echec,
        _resultat,
        outil_mcp,
    )

#: Longueur maximale d'une URL acceptée (même borne que ``web_fetch``).
MAX_URL = _web_fetch.MAX_URL_LENGTH

#: Statut HTTP « idéal » par code d'échec (journal et message seulement).
STATUT_PAR_CODE = {
    "invalid_url": 400,
    "scheme_forbidden": 400,
    "web_forbidden": 403,
    "web_blocked_url": 403,
    "too_large": 413,
    "unsupported_encoding": 415,
    "empty_body": 422,
    "dns_failed": 502,
}


def permission_web_ouverte():
    """Barrière ``web`` (fail-closed) — MÊME fonction que la route historique."""
    from aih import routes as _routes

    return bool(_routes._blobby_web_download_enabled())


def _reglages_destination():
    """``(label, max_bytes, max_total_bytes, directory)`` — réglages du pack.

    Réutilise **exactement** ``aih/routes.py`` : aucun second système de
    réglages, aucune second enum de destination.
    """
    from aih import routes as _routes

    label, max_bytes, max_total = _routes._blobby_download_settings()
    directory = _routes._blobby_download_directory(label)
    return label, max_bytes, max_total, directory


def _executer_synchrone(coroutine):
    """Exécute une coroutine depuis un contexte SYNCHRONE (outil MCP).

    Les outils MCP sont appelés dans un thread d'exécution (``run_in_executor``)
    où aucune boucle ne tourne : ``asyncio.run`` y est légitime. Si une boucle
    tournait malgré tout (appel direct depuis du code async), on bascule sur un
    thread dédié qui possède la sienne — jamais de ``RuntimeError`` remontée au
    client sous forme de trace.
    """
    try:
        return asyncio.run(coroutine)
    except RuntimeError as e:
        if "already running" not in str(e) and "cannot be called" not in str(e):
            raise
    resultat = {}

    def _cible():
        try:
            resultat["valeur"] = asyncio.run(coroutine)
        except BaseException as e:  # pragma: no cover - défensif
            resultat["erreur"] = e

    fil = threading.Thread(target=_cible, daemon=True)
    fil.start()
    fil.join()
    if "erreur" in resultat:  # pragma: no cover - défensif
        raise resultat["erreur"]
    return resultat.get("valeur")


def telecharger(url, nom_prefixe=""):
    """Télécharge ``url`` dans la destination IMPOSÉE par le serveur.

    Returns:
        dict: charge utile de succès (``name``, ``dir``, ``size``, ``mime``,
        ``sha256``, ``final_url``) — ``dir`` est un LABEL, jamais un chemin.

    Raises:
        web_fetch.WebFetchError: refus ou échec (code machine + message).
    """
    label, max_bytes, max_total, directory = _reglages_destination()
    resultat = _executer_synchrone(
        _web_fetch.fetch_to_directory(
            url,
            directory,
            max_bytes=max_bytes,
            max_total_bytes=max_total,
            name_prefix=nom_prefixe,
        )
    )
    logging.info(
        "[MCP][web] download ok url=%s sha256=%s size=%d ip=%s client=%s",
        resultat.url, resultat.sha256, resultat.size, resultat.pinned_ip,
        mcp_gateway.client_courant() or "-",
    )
    return {
        "name": resultat.name,
        "dir": label,
        "size": resultat.size,
        "mime": resultat.mime,
        "sha256": resultat.sha256,
        "final_url": _web_fetch.sanitize_final_url(resultat.final_url),
        "dedup": resultat.dedup,
    }


_PROP_URL = {
    "type": "string",
    "description": (
        "URL à télécharger. http(s) uniquement : les schémas détectés comme "
        "« file: », et les adresses internes (boucle locale, réseau privé, "
        "métadonnées cloud) sont refusés par la politique du serveur."
    ),
}
_PROP_NAME = {
    "type": "string",
    "description": (
        "Préfixe décoratif facultatif du nom de fichier final (le nom est sinon "
        "dérivé du hash du contenu)."
    ),
}


@outil_mcp(
    "web_download",
    "Télécharge un fichier http(s) sur la machine ComfyUI et le range dans le "
    "dossier que le SERVEUR décide (aucun chemin fourni par l'appelant). "
    "Politique anti-SSRF du pack appliquée telle quelle : schémas http(s) "
    "seulement, adresses internes et métadonnées cloud refusées, redirections "
    "revalidées, plafonds de taille et quota de dossier. Renvoie nom, taille, "
    "type (dérivé de la signature), empreinte SHA-256 et URL finale.",
    {
        "type": "object",
        "properties": {"url": _PROP_URL, "name": _PROP_NAME},
        "required": ["url"],
        "additionalProperties": False,
    },
    "web",
)
def _outil_web_download(arguments):
    """``web_download`` — la politique de sécurité reste dans ``web_fetch``."""
    if not permission_web_ouverte():
        # Défense en profondeur : le transport a déjà filtré (outil non listé).
        return _echec(
            json.dumps(
                {"code": "web_forbidden",
                 "error": "accès web non autorisé (permission « web » fermée)"},
                ensure_ascii=False,
            )
        )
    url = _arg_texte(arguments, "url", max_longueur=MAX_URL)
    prefixe = _arg_texte(arguments, "name", requis=False, defaut="", max_longueur=64)
    prefixe = _web_fetch.sanitize_name_prefix(prefixe)
    try:
        return _resultat(telecharger(url, prefixe))
    except _web_fetch.WebFetchError as e:
        charge = {"code": e.code, "error": e.message}
        if e.code == "http_error" and e.status is not None:
            charge["status"] = e.status
        return _echec(json.dumps(charge, ensure_ascii=False, indent=2))
    except Exception as e:  # pragma: no cover - écriture disque, dossier absent
        logging.error(f"[MCP][web] échec du téléchargement: {e}")
        return _echec(
            json.dumps(
                {"code": "fetch_error", "error": "téléchargement impossible"},
                ensure_ascii=False,
            )
        )


#: Noms déclarés par ce module (vérifié par les tests : aucun oubli silencieux).
NOMS_OUTILS = ("web_download",)

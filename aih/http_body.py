# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""http_body.py — lecture COMPLÈTE et BORNÉE d'un corps HTTP (aiohttp).

Pourquoi ce module existe
-------------------------
``StreamReader.read(n)`` (aiohttp) ne rend **que ce qui est déjà en tampon**
(au plus la limite interne du flux, ~64–128 Kio) : il ne lit PAS ``n`` octets
et n'attend pas l'arrivée du reste. Un corps plus gros est donc **tronqué en
silence** — aucune exception, aucun code d'erreur — et l'appelant reçoit un
JSON amputé (illisible, ou pire : des données partielles prises pour un corps
complet).

:func:`read_body_bounded` est la SOURCE UNIQUE de cette lecture dans le pack :
``aih/draw_tunnel.py`` (corps de la réponse du poll, plusieurs Mio pour une
frame qui porte un dessin en base64), ``aih/mcp_canvas.py`` et
``aih/mcp_gateway.py`` (corps des requêtes ``POST``). Elle consomme le flux par
morceaux (``iter_chunked``) jusqu'à EOF et refuse dès que la borne est
dépassée : jamais de troncature silencieuse.

Deux garde-fous, dans cet ordre :

1. ``Content-Length`` annoncé trop grand ⇒ refus IMMÉDIAT, sans lire le corps ;
2. compteur sur les octets réellement reçus ⇒ couvre le ``chunked`` (aucune
   longueur annoncée) et le ``Content-Length`` menteur.

Ce module n'importe que la bibliothèque standard : il est chargeable seul
(aucun import d'``aiohttp`` au niveau module) et testable sans serveur.
"""

from typing import Optional

#: Taille des morceaux lus (64 Kio : compromis mémoire / nombre de réveils).
CHUNK_OCTETS = 64 * 1024


def _flux(source):
    """Le ``StreamReader`` d'une requête/réponse aiohttp, ou ``source`` nu."""
    flux = getattr(source, "content", None)
    return source if flux is None else flux


def _longueur_annoncee(source) -> Optional[int]:
    """Longueur ANNONCÉE par ``Content-Length``, ou ``None`` si absente.

    ``aiohttp`` expose ``content_length`` sur les requêtes (``web.Request``) comme
    sur les réponses (``ClientResponse``) ; l'en-tête est relu en repli pour un
    objet qui n'aurait que ``headers``. Une valeur illisible est traitée comme
    absente : c'est alors le compteur de lecture qui décide.
    """
    declaree = getattr(source, "content_length", None)
    if isinstance(declaree, int) and not isinstance(declaree, bool):
        return declaree if declaree >= 0 else None
    entetes = getattr(source, "headers", None)
    if entetes is None:
        return None
    try:
        brut = entetes.get("Content-Length")
    except Exception:  # pragma: no cover - défense (objet exotique)
        return None
    if brut is None:
        return None
    try:
        valeur = int(brut)
    except (TypeError, ValueError):
        return None
    return valeur if valeur >= 0 else None


async def read_body_bounded(source, limit, chunk_bytes=CHUNK_OCTETS) -> Optional[bytes]:
    """Lit TOUT le corps jusqu'à EOF, borné à ``limit`` octets.

    Args:
        source: ``ClientResponse`` ou ``web.Request`` aiohttp (attribut
            ``content``), ou directement un ``StreamReader``.
        limit: nombre maximal d'octets acceptés (``int`` ≥ 0).
        chunk_bytes: taille des morceaux lus (``int`` > 0).

    Returns:
        ``bytes``: le corps **complet** — jamais tronqué.
        ``None``: le corps **dépasse** ``limit`` (``Content-Length`` annoncé
        trop grand, ou compteur dépassé pendant la lecture). C'est à l'appelant
        d'en faire un refus explicite (``413``, ou un code d'erreur de frame).

    Raises:
        TypeError / ValueError: ``limit`` ou ``chunk_bytes`` invalides.
        Exception: toute erreur de lecture du flux remonte telle quelle
            (connexion coupée, flux déjà consommé…).
    """
    if isinstance(limit, bool) or not isinstance(limit, int):
        raise TypeError("limit doit être un entier (nombre d'octets)")
    if limit < 0:
        raise ValueError("limit doit être positif ou nul")
    if isinstance(chunk_bytes, bool) or not isinstance(chunk_bytes, int) \
            or chunk_bytes <= 0:
        raise ValueError("chunk_bytes doit être un entier strictement positif")

    annoncee = _longueur_annoncee(source)
    if annoncee is not None and annoncee > limit:
        return None

    corps = bytearray()
    async for morceau in _flux(source).iter_chunked(chunk_bytes):
        corps.extend(morceau)
        if len(corps) > limit:
            return None
    return bytes(corps)

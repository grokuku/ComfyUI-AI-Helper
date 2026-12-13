"""Route ``GET /aih/blobby/mirror`` — FENÊTRE DÉPORTÉE du chat Blobby.

Le lot précédent livrait un « miroir en lecture seule » avec son propre CSS
minimal : l'utilisateur l'a REJETÉ (« je veux une fenêtre de chat fonctionnelle
! », « exactement la même chose que dans Comfy »). Ce fichier verrouille le
nouveau contrat.

Architecture (décidée, pas subie) :
  * l'ONGLET COMFYUI est le MOTEUR unique (il garde ``window.app``/LiteGraph,
    indispensable aux outils, le pont réseau, le flux NDJSON, la boucle
    d'outils, l'historique et les cases) ;
  * la page servie ici est l'UI COMPLÈTE (saisie, pastilles, markdown, cases)
    mais elle ne rend RIEN elle-même : elle reçoit la feuille de style du
    panneau (source unique) et le HTML DÉJÀ rendu, et renvoie des gestes
    (``send`` / ``flag`` / ``undo``) par ``BroadcastChannel`` (même origine) ;
  * ce qu'elle ne permet pas : piloter seule. L'onglet ComfyUI fermé, la
    session s'arrête — et elle le DIT (jamais le mot « lecture seule »).

Ce que ce fichier verrouille :
  1. la route répond 200 en ``text/html; charset=utf-8`` (un charset absent
     rouvrirait la famille de bug d'encodage des accents) ;
  2. la page est AUTONOME (aucun ``<script src>``, aucun ``<link>``) et
     n'importe pas ``blobby_companion.js`` / ``blobby_tools.js`` ;
  3. le canal est celui du panneau (``aih-blobby-chat-mirror``) et le protocole
     complet est présent des deux côtés ;
  4. la popup n'a AUCUN CSS de chat et AUCUN parseur : elle injecte la feuille
     reçue et le HTML déjà rendu, via un ``<template>`` inerte ;
  5. parité FR/EN stricte et AUCUN emoji dans les libellés ;
  6. aucun secret / aucune donnée utilisateur n'est servi par la page ;
  7. le bandeau dit la VÉRITÉ (session pilotée par l'onglet) et ne contient
     jamais « lecture seule » / « read only ».
"""

import os
import re
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = PACKAGE_DIR / "tests"
for _path in (str(PACKAGE_DIR), str(TESTS_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from aih import routes as aih_routes  # noqa: E402

os.environ.setdefault("AIH_SKIP_USER_MIGRATION", "1")


@pytest.fixture()
def aih_app():
    routes = web.RouteTableDef()
    aih_routes._register_blobby_group(routes)
    application = web.Application()
    application.add_routes(routes)
    return application


def _get(aih_app, path="/aih/blobby/mirror"):
    import asyncio

    async def run():
        client = TestClient(TestServer(aih_app))
        await client.start_server()
        try:
            response = await client.get(path)
            return response.status, dict(response.headers), await response.text()
        finally:
            await client.close()

    return asyncio.run(run())


def _panel_source():
    return (PACKAGE_DIR / "js" / "blobby_companion.js").read_text(encoding="utf-8")


# ── 1. Réponse HTTP : page HTML UTF-8 ──────────────────────────────────────


def test_window_route_is_utf8_html(aih_app):
    status, headers, body = _get(aih_app)
    assert status == 200
    ctype = headers["Content-Type"].lower()
    assert ctype.startswith("text/html")
    assert "charset=utf-8" in ctype, f"charset manquant : {ctype!r}"
    assert headers.get("Cache-Control") == "no-store", "une fenêtre de chat ne doit pas venir du cache"
    assert body.startswith("<!doctype html>")
    assert '<meta charset="utf-8">' in body


# ── 2. Page AUTONOME : aucune duplication de la logique de chat ───────────


def test_window_page_does_not_duplicate_chat_logic(aih_app):
    _, _, body = _get(aih_app)
    assert "<script src=" not in body, "aucun script externe (page autonome)"
    assert "<link" not in body, "aucune feuille externe (page autonome)"
    for forbidden in (
        "blobby_companion.js", "blobby_tools.js", "aih_fetch_bridge.js",
        "llm-process", "runToolLoop", "dispatchToolCall", "/api/",
        "marked", "markdownIt", "markdown-it", "DOMPurify",
    ):
        assert forbidden not in body, f"la fenêtre ne doit pas embarquer {forbidden}"
    # Aucun accès réseau : tout passe par le canal de même origine.
    assert "fetch(" not in body and "XMLHttpRequest" not in body
    # La page ne CONSTRUIT pas les contrôles du chat : ils lui sont publiés.
    assert "<input" not in body, "les contrôles (champ, cases) viennent du panneau, pas de la page"
    # Aucun parseur : l'insertion se fait dans un <template> inerte.
    assert "createElement(\"template\")" in body, "insertion via <template> (inerte, aucun script exécuté)"


# ── 3. Protocole du canal, aligné sur le panneau (blobby_companion.js) ────


def test_window_page_speaks_the_panel_protocol(aih_app):
    _, _, body = _get(aih_app)
    assert "aih-blobby-chat-mirror" in body, "nom de canal identique au panneau"
    # Sens descendant (panneau → fenêtre)
    for kind in ("snapshot", "message", "form", "state", "stream", "replace", "detached"):
        assert kind in body, f"type descendant absent de la page : {kind}"
    # Sens montant (fenêtre → panneau) : la popup peut AGIR.
    for kind in ("hello", "send", "flag", "undo"):
        assert kind in body, f"type montant absent de la page : {kind}"
    src = _panel_source()
    assert "BLOBBY_MIRROR_CHANNEL = 'aih-blobby-chat-mirror'" in src
    for kind in ("'hello'", "'send'", "'flag'", "'undo'"):
        assert kind in src, f"le panneau ne traite pas {kind}"
    assert "type: 'snapshot'" in src and "type: 'message'" in src and "type: 'form'" in src
    # L'envoi depuis la fenêtre réutilise la voie d'envoi UNIQUE du panneau.
    assert "_blobbyChatSubmit" in src, "voie d'envoi partagée présente"
    handler = src.split("function _blobbyChatSubmit", 1)[1].split("\n}", 1)[0]
    assert "_handleChatMessage" in handler, "l'envoi déclenche le MÊME tour que le panneau"


# ── 4. Feuille de style PARTAGÉE, aucun CSS de chat dans la page ──────────


def test_window_page_has_no_chat_css_of_its_own(aih_app):
    """Cause exacte des pastilles cassées : la popup avait son propre CSS.

    Correctif : la page n'a qu'une TRAME (fond, barres) et injecte la feuille
    reçue du panneau dans ``<style id="blobby-chat-css">`` — la même que celle
    injectée dans ComfyUI. Parité vérifiée côté JS
    (js/test_blobby_chat_window_parity.mjs : égalité texte de la feuille +
    comparaison des règles effectives).
    """
    _, _, body = _get(aih_app)
    frame = body.split("<style>", 1)[1].split("</style>", 1)[0]
    assert ".blobby-" not in frame, "aucune règle `.blobby-*` propre à la page (pas de CSS séparé)"
    assert "blobby-chat-css" in body, "la page injecte la feuille reçue dans #blobby-chat-css"
    # La feuille du chat est une SOURCE UNIQUE côté panneau.
    src = _panel_source()
    assert "function _blobbyChatCssText()" in src, "source unique du CSS du chat"
    assert "_blobbyEnsureChatCSS" in src, "le panneau injecte CETTE feuille"
    assert src.count("function _blobbyChatCssText()") == 1, "une seule définition de la feuille"


# ── 5. Bandeau exact : plus jamais « lecture seule » ─────────────────────


def test_window_page_never_says_read_only(aih_app):
    _, _, body = _get(aih_app)
    assert "lecture seule" not in body.lower()
    assert "read-only" not in body.lower() and "read only" not in body.lower()
    # Elle dit ce qui est vrai : la saisie marche, et l'onglet pilote la session.
    assert "Connecté à l'onglet ComfyUI" in body
    assert "arrête la session" in body
    src = _panel_source()
    tooltip = src  # l'infobulle vient de l'i18n (js/aih_strings.js)
    del tooltip
    strings = (PACKAGE_DIR / "js" / "aih_strings.js").read_text(encoding="utf-8")
    for anchor in ('"bl.mirror.tooltip"',):
        block_fr = strings.split(anchor)[1].split("\n", 1)[0]
        assert "lecture seule" not in block_fr.lower(), "infobulle FR sans « lecture seule »"
    block_en = strings.split('"bl.mirror.tooltip"')[2].split("\n", 1)[0]
    assert "read-only" not in block_en.lower(), "infobulle EN sans « read only »"
    assert "saisie" in strings.split('"bl.mirror.tooltip"')[1].split("\n", 1)[0], (
        "l'infobulle annonce que la saisie est possible")


# ── 6. Parité FR/EN stricte, aucun emoji dans les libellés ────────────────


_EMOJI_RE = re.compile(
    "[" "\U0001F300-\U0001FAFF" "\U00002600-\U000027BF" "\U0001F000-\U0001F2FF"
    "\U00002190-\U000021FF" "\U00002B00-\U00002BFF" "\uFE0F" "]")


def test_window_page_i18n_parity_without_emoji(aih_app):
    _, _, body = _get(aih_app)
    fr_block = body.split("fr: {", 1)[1].split("}", 1)[0]
    en_block = body.split("en: {", 1)[1].split("}", 1)[0]
    keys_fr = set(re.findall(r'([a-zA-Z]+):\s*"', fr_block))
    keys_en = set(re.findall(r'([a-zA-Z]+):\s*"', en_block))
    assert keys_fr == keys_en, f"parité FR/EN rompue : {keys_fr ^ keys_en}"
    assert len(keys_fr) >= 4, "les libellés attendus (waiting/connected/detached/unsupported/foot)"
    assert not _EMOJI_RE.search(fr_block) and not _EMOJI_RE.search(en_block), "aucun emoji dans les libellés"


# ── 7. Aucune donnée servie, aucun secret ─────────────────────────────────


def test_window_page_serves_no_user_data(aih_app):
    _, _, body = _get(aih_app)
    for forbidden in ("blobby.json", "api_key", "Authorization", "Bearer", "password", "token"):
        assert forbidden.lower() not in body.lower(), f"la page ne doit rien exposer de {forbidden}"
    src = (PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8")
    handler = src.split("async def aih_blobby_mirror_route", 1)[1]
    handler = re.split(r"\n\s+@r\.(get|post)\(", handler, 1)[0]
    for forbidden in ("open(", "os.path", "glob", "read_text", "request.json"):
        assert forbidden not in handler, f"le handler de la fenêtre ne doit pas faire {forbidden}"

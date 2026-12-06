"""Route ``GET /aih/blobby/mirror`` — fenêtre miroir du chat Blobby.

Décision d'implémentation (évaluée contre les trois options) :

  (a) ``window.open`` + ``document.write`` d'une copie du DOM → **fenêtre
      morte** (pas de pont réseau, pas de flux, pas de JS applicatif) : écartée.
  (b) page autonome chargeant TOUTE l'application de chat → il faudrait
      dupliquer le pont (auth Bearer, presets, stream NDJSON) et recréer un
      contexte ComfyUI absent de la popup : coût et dette inutiles.
  (c) RETENUE — page MINIMALE servie par le pack (même origine) qui reçoit les
      messages du panneau par ``BroadcastChannel`` : miroir en LECTURE SEULE,
      aucune duplication de logique, aucun second pont.

Ce que cette solution NE permet PAS (assumé, documenté) : envoyer un message
depuis la popup ; survivre à la fermeture/rechargement de l'onglet ComfyUI
(le producteur disparaît). Et la page n'ouvre aucun nouveau trou : le pack n'a
aucune authentification applicative (barrière = Caddy + Authentik), la page ne
sert AUCUNE donnée (le contenu vient d'un onglet de même origine, inséré via
``textContent``).

Ce fichier verrouille :
  1. la route répond 200 en ``text/html; charset=utf-8`` (un charset absent
     rouvrirait la famille de bug d'encodage des accents) ;
  2. la page est AUTONOME (aucun ``<script src>``, aucun ``<link href>``) et
     n'importe pas ``blobby_companion.js`` / ``blobby_tools.js`` : pas de
     duplication de la logique de chat ;
  3. le canal est celui du panneau (``aih-blobby-chat-mirror``) et le handshake
     ``hello`` / ``snapshot`` / ``message`` est présent des deux côtés (testé
     aussi côté JS : js/test_blobby_chat_mirror.mjs) ;
  4. la popup n'a AUCUN parseur : le HTML des messages lui arrive DÉJÀ rendu
     (et DÉJÀ échappé) par le panneau, via le canal ; tout le reste passe par
     ``textContent``. L'insertion est donc confinée à un unique point, alimenté
     exclusivement par un onglet de même origine, jamais par le réseau ;
  5. parité FR/EN stricte et AUCUN emoji dans les libellés ;
  6. aucun secret / aucune donnée utilisateur n'est servie par la page.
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


# ── 1. Réponse HTTP : page HTML UTF-8 ──────────────────────────────────────


def test_mirror_route_is_utf8_html(aih_app):
    status, headers, body = _get(aih_app)
    assert status == 200
    ctype = headers["Content-Type"].lower()
    assert ctype.startswith("text/html")
    assert "charset=utf-8" in ctype, f"charset manquant : {ctype!r}"
    assert headers.get("Cache-Control") == "no-store", "une popup ne doit pas être servie depuis le cache"
    assert body.startswith("<!doctype html>")
    assert '<meta charset="utf-8">' in body


# ── 2. Page AUTONOME : aucune duplication de la logique de chat ───────────


def test_mirror_page_is_standalone_and_does_not_duplicate_chat_logic(aih_app):
    _, _, body = _get(aih_app)
    assert "<script src=" not in body, "aucun script externe (page autonome)"
    assert "<link" not in body, "aucune feuille externe (page autonome)"
    for forbidden in (
        "blobby_companion.js", "blobby_tools.js", "aih_fetch_bridge.js",
        "llm-process", "runToolLoop", "dispatchToolCall", "/api/",
    ):
        assert forbidden not in body, f"la popup ne doit pas embarquer {forbidden}"
    # Le miroir ne fait qu'AFFICHER : il ne peut pas envoyer de message.
    assert "sendMessage" not in body and "<input" not in body
    assert "fetch(" not in body and "XMLHttpRequest" not in body, "aucun accès réseau dans la popup"


# ── 3. Protocole du canal, aligné sur le panneau (blobby_companion.js) ────


def test_mirror_page_speaks_the_panel_protocol(aih_app):
    _, _, body = _get(aih_app)
    assert "aih-blobby-chat-mirror" in body, "nom de canal identique au panneau"
    assert '"hello"' in body or "'hello'" in body
    assert "snapshot" in body and '"message"' in body
    assert "BroadcastChannel" in body
    # Côté panneau : mêmes trois types + même nom de canal.
    src = (PACKAGE_DIR / "js" / "blobby_companion.js").read_text(encoding="utf-8")
    assert "BLOBBY_MIRROR_CHANNEL = 'aih-blobby-chat-mirror'" in src
    assert "type !== 'hello'" in src, "le panneau répond au handshake"
    assert "type: 'snapshot'" in src
    assert "type: 'message'" in src


# ── 4. Rendu : HTML déjà rendu par le panneau, aucun parseur dans la popup ──


def test_mirror_page_renders_shared_html_without_parsing(aih_app):
    """Décision (justifiée) : le HTML DÉJÀ RENDU transite par le canal.

    C'est la seule façon d'avoir UNE implémentation du markdown pour les deux
    modes d'affichage (sinon panneau et popup divergent dès demain). C'est sûr
    parce que le HTML vient du renderer du panneau, qui échappe TOUT le texte
    (aucune balise du modèle ne survit) et ne génère que ses propres balises ;
    la popup ne le re-parse pas et ne le re-nettoie pas (re-nettoyer = second
    rendu = divergence). L'assertion porte donc sur les GARANTIES réelles :
      * un seul point d'insertion HTML, alimenté par le canal (pas le réseau) ;
      * insertion UNIQUEMENT du champ `html` d'un message, pour les rôles
        blobby/action, et `textContent` pour tout le reste ;
      * aucun parseur markdown, aucun `document.write`, aucune requête.
    """
    _, _, body = _get(aih_app)
    assert "textContent" in body, "le repli texte reste utilisé"
    assert "document.write" not in body, "option (a) écartée : jamais une copie de DOM"
    # Aucun parseur markdown embarqué (une seule implémentation : le panneau).
    for forbidden in ("marked", "markdownIt", "markdown-it", "DOMPurify"):
        assert forbidden not in body, f"la popup ne doit pas embarquer de parseur : {forbidden}"
    # Un SEUL point d'insertion HTML, et il consomme le champ `html` du message.
    assert len(re.findall(r"innerHTML\s*=", body)) == 1, (
        "une seule affectation HTML dans toute la page (insertion du rendu partagé)"
    )
    assert "htmlStr" in body and 'typeof html === "string"' in body, (
        "l'insertion est gardée par un contrôle de type sur le champ reçu"
    )
    # Le canal est la SEULE source : aucun fetch/XHR, aucun script externe.
    assert "fetch(" not in body and "XMLHttpRequest" not in body
    assert "<script src=" not in body


# ── 5. Parité FR/EN stricte, aucun emoji dans les libellés ────────────────


_EMOJI_RE = re.compile(
    "[" "\U0001F300-\U0001FAFF" "\U00002600-\U000027BF" "\U0001F000-\U0001F2FF"
    "\U00002190-\U000021FF" "\U00002B00-\U00002BFF" "\uFE0F" "]")


def test_mirror_page_i18n_parity_without_emoji(aih_app):
    _, _, body = _get(aih_app)
    fr_block = body.split("fr: {", 1)[1].split("}", 1)[0]
    en_block = body.split("en: {", 1)[1].split("}", 1)[0]
    keys_fr = set(re.findall(r'([a-z]+):\s*"', fr_block))
    keys_en = set(re.findall(r'([a-z]+):\s*"', en_block))
    assert keys_fr == keys_en, f"parité FR/EN rompue : {keys_fr ^ keys_en}"
    assert len(keys_fr) >= 4, "les quatre libellés attendus (waiting/connected/unsupported/foot)"
    assert not _EMOJI_RE.search(body), "aucun emoji dans la popup"


# ── 6. Aucune donnée servie, aucun secret ─────────────────────────────────


def test_mirror_page_serves_no_user_data(aih_app):
    _, _, body = _get(aih_app)
    for forbidden in ("blobby.json", "api_key", "Authorization", "Bearer", "password", "token"):
        assert forbidden.lower() not in body.lower(), f"la page ne doit rien exposer de {forbidden}"
    # Aucune lecture de fichier ni accès dossier dans le handler.
    src = (PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8")
    handler = src.split("async def aih_blobby_mirror_route", 1)[1]
    handler = re.split(r"\n\s+@r\.(get|post)\(", handler, 1)[0]
    for forbidden in ("open(", "os.path", "glob", "read_text"):
        assert forbidden not in handler, f"le handler miroir ne doit pas faire {forbidden}"

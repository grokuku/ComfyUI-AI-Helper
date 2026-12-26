"""miniPaint servi SAME-ORIGIN par le pack — verrou de la phase 1 de la bascule.

Le pack sert l'éditeur d'images miniPaint 5.0.1 depuis son propre vendor
(``<pack>/minipaint_vendor/5.0.1/``) via ``aih/minipaint_routes.py``. Ces tests
verrouillent les SIX contrats qui rendent l'éditeur utilisable ET sûr :

  1. ``GET /minipaint`` redirige en 302 vers ``/minipaint/`` — sans le « / »
     final, les chemins RELATIFS du paquet (``dist/bundle.js``, ``images/…``)
     se résoudraient un cran trop haut et la page s'afficherait cassée ;
  2. ``GET /minipaint/`` sert l'``index.html`` du vendor en ``text/html``,
     ``Cache-Control: no-cache`` et porteur de la CSP ;
  3. ``GET /minipaint/<fichier>`` sert les fichiers du vendor en streaming
     (``FileResponse``), ``Cache-Control: … immutable``, même CSP, ``nosniff``
     et ``Referrer-Policy: same-origin`` ; ``index.html`` atteint par ce chemin
     garde ``no-cache`` (jamais immuable : le bundle suit la version) ;
  4. AUCUNE traversée de chemin ne sort du dossier du vendor (``..``, chemin
     encodé, lien symbolique) → 404, JAMAIS 200 ;
  5. vendor absent (``index.html`` ou ``dist/`` manquant) → 404 explicite ;
  6. la CSP du pack est IDENTIQUE à celle du site web AI-Helper (source de
     vérité : ``backend/routes/minipaint.py``) — la recopie ne peut pas
     diverger en silence.

Les handlers testés sont le CODE RÉEL du pack, servi par une vraie app aiohttp
(``TestClient(TestServer(app))``) — aucun mock du routeur.
"""

import ast
import asyncio
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
for _path in (str(PACKAGE_DIR), str(PACKAGE_DIR / "tests")):
    if _path not in sys.path:
        sys.path.insert(0, _path)

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from aih import minipaint_routes as mp  # noqa: E402

# ── Emplacement du vendor dans le pack ──────────────────────────────────

VENDOR_DIR = PACKAGE_DIR / "minipaint_vendor" / mp.MINIPAINT_VERSION
VENDOR_INDEX = VENDOR_DIR / "index.html"
VENDOR_BUNDLE = VENDOR_DIR / "dist" / "bundle.js"

#: Fichier de la CSP source de vérité (site web AI-Helper, autre dépôt).
WEB_MINIPAINT_PY = Path("/projects/AI-Helper/backend/routes/minipaint.py")


# ── Harnais aiohttp ──────────────────────────────────────────────────────

def _build_app():
    """App aiohttp réelle : le groupe « minipaint » du pack (routes réelles)."""
    routes = web.RouteTableDef()
    mp.enregistrer_routes(routes)
    application = web.Application()
    application.add_routes(routes)
    return application


def _client_scenario(build_app, scenario):
    """Exécute ``scenario(client)`` sur une app aiohttp fraîche.

    L'app est construite DANS la boucle d'événements (aiohttp refuse une
    ``Application`` créée sous une autre boucle).
    """

    async def run():
        client = TestClient(TestServer(build_app()))
        await client.start_server()
        try:
            await scenario(client)
        finally:
            await client.close()

    asyncio.run(run())


def _get(build_app, path):
    """GET sans suivre les redirections ; rend (statut, headers, corps bytes)."""
    captured = {}

    async def scenario(client):
        response = await client.get(path, allow_redirects=False)
        try:
            captured["status"] = response.status
            captured["headers"] = dict(response.headers)
            captured["body"] = await response.read()
        finally:
            response.release()

    _client_scenario(build_app, scenario)
    return captured["status"], captured["headers"], captured["body"]


@pytest.fixture()
def minipaint_app():
    """Fabrique d'app (le groupe « minipaint » du pack, routes réelles).

    ⚠️ Le fixture ne s'appelle PAS ``app`` : pytest-flask en réclame un de ce
    nom (autouse) et exige un objet Flask.
    """
    return _build_app


@pytest.fixture(scope="module", autouse=True)
def _vendor_installe():
    """Garde : le vendor 5.0.1 doit être présent dans le pack."""
    assert VENDOR_INDEX.is_file(), f"vendor miniPaint absent : {VENDOR_INDEX}"
    assert (VENDOR_DIR / "dist").is_dir(), f"dist/ du vendor absent : {VENDOR_DIR}"


# ── 1. Redirection /minipaint → /minipaint/ ──────────────────────────────

def test_minipaint_sans_slash_redirige_en_302(minipaint_app):
    """``GET /minipaint`` → 302 ``Location: /minipaint/`` (chemins relatifs)."""
    status, headers, _body = _get(minipaint_app, "/minipaint")
    assert status == 302
    assert headers.get("Location") == "/minipaint/"
    # Aucune page d'erreur hors CSP sous le préfixe /minipaint/.
    assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP


# ── 2. Index HTML ────────────────────────────────────────────────────────

def test_minipaint_index_200_html_no_cache_et_csp(minipaint_app):
    status, headers, body = _get(minipaint_app, "/minipaint/")
    assert status == 200
    assert headers.get("Content-Type", "").startswith("text/html")
    assert headers.get("Cache-Control") == "no-cache"
    assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP
    assert headers.get("X-Content-Type-Options") == "nosniff"
    assert headers.get("Referrer-Policy") == "same-origin"
    # Le corps est bien l'index du vendor (pas une page maison).
    assert body == VENDOR_INDEX.read_bytes()
    assert b"miniPaint" in body


def test_index_html_atteint_par_le_chemin_asset_reste_no_cache(minipaint_app):
    """``/minipaint/index.html`` ne doit JAMAIS devenir immuable (bundle périmé)."""
    status, headers, _body = _get(minipaint_app, "/minipaint/index.html")
    assert status == 200
    assert headers.get("Cache-Control") == "no-cache"
    assert "immutable" not in headers.get("Cache-Control", "")
    assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP


# ── 3. Assets du vendor ──────────────────────────────────────────────────

def test_minipaint_asset_reel_200_immutable_et_csp(minipaint_app):
    status, headers, body = _get(minipaint_app, "/minipaint/dist/bundle.js")
    assert status == 200
    assert headers.get("Cache-Control") == mp.MINIPAINT_ASSET_CACHE
    assert headers.get("Cache-Control") == "public, max-age=31536000, immutable"
    assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP
    assert headers.get("X-Content-Type-Options") == "nosniff"
    assert headers.get("Referrer-Policy") == "same-origin"
    assert "javascript" in headers.get("Content-Type", "")
    # Streaming : le corps complet correspond au fichier sur disque.
    assert len(body) == VENDOR_BUNDLE.stat().st_size
    assert body == VENDOR_BUNDLE.read_bytes()


def test_minipaint_asset_mjs_type_mime_exploitable(minipaint_app):
    """Un ``.mjs`` du vendor (worker onnxruntime) sort en JavaScript, pas en
    ``application/octet-stream`` : avec ``nosniff``, le navigateur le REFUSERAIT.
    """
    mjs = sorted((VENDOR_DIR / "dist").glob("*.mjs"))
    assert mjs, "aucun .mjs dans dist/ du vendor"
    status, headers, _body = _get(minipaint_app, f"/minipaint/dist/{mjs[0].name}")
    assert status == 200
    assert "javascript" in headers.get("Content-Type", "")


def test_minipaint_image_du_vendor_servie(minipaint_app):
    images = sorted((VENDOR_DIR / "images").rglob("*.png"))
    assert images, "aucune image dans images/ du vendor"
    rel = images[0].relative_to(VENDOR_DIR).as_posix()
    status, headers, body = _get(minipaint_app, f"/minipaint/{rel}")
    assert status == 200
    assert headers.get("Content-Type", "").startswith("image/png")
    assert body == images[0].read_bytes()


def test_fichier_absent_du_vendor_404_sous_csp(minipaint_app):
    status, headers, body = _get(minipaint_app, "/minipaint/dist/inexistant-xyz.js")
    assert status == 404
    assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP
    assert b"introuvable" in body


# ── 4. Confinement (aucune sortie du dossier du vendor) ──────────────────

#: Chemins de traversée : forme encodée (le client HTTP ne peut pas normaliser
#: « .. ») pour que la requête ATTEIGNE réellement le handler du pack.
#: ``../../../__init__.py`` vise ``<pack>/__init__.py``, qui EXISTE : sans le
#: confinement, la réponse serait 200 avec le code source du pack.
_TRAVERSALS = (
    "/minipaint/..%2f__init__.py",
    "/minipaint/..%2f..%2f..%2f__init__.py",
    "/minipaint/%2e%2e%2f%2e%2e%2f%2e%2e%2f__init__.py",
    "/minipaint/dist/..%2f..%2f..%2f__init__.py",
    "/minipaint/..%2f..%2f..%2f..%2f..%2fetc%2fpasswd",
    "/minipaint/%2fetc%2fpasswd",
    "/minipaint/dist/..%5c..%5c..%5c__init__.py",
)


@pytest.mark.parametrize("path", _TRAVERSALS)
def test_traversee_de_chemin_refusee(minipaint_app, path):
    status, headers, body = _get(minipaint_app, path)
    assert status in (403, 404), f"{path} → {status}"
    assert status != 200
    # Même un refus reste sous CSP (aucune page d'erreur hors CSP).
    assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP
    # Jamais le contenu du fichier visé.
    assert b"ComfyUI-AI-Helper" not in body
    assert b"root:" not in body


def test_traversee_normalisee_par_le_client_jamais_200(minipaint_app):
    """Forme « réelle » (``%2e%2e/``) : le client HTTP la normalise AVANT
    l'envoi (la requête n'atteint jamais le handler). Le contrat tient quand
    même : jamais 200, jamais de contenu servi.
    """
    for path in (
        "/minipaint/../../__init__.py",
        "/minipaint/dist/%2e%2e/%2e%2e/%2e%2e/__init__.py",
        "/minipaint/../requirements.txt",
    ):
        status, _headers, body = _get(minipaint_app, path)
        assert status in (403, 404), f"{path} → {status}"
        assert b"ComfyUI" not in body


def test_traversee_par_lien_symbolique_refusee(tmp_path, monkeypatch):
    """Un lien symbolique DANS le vendor pointant dehors ne fuit rien.

    C'est ce que le seul test « ``..`` interdit » ne voit pas : la résolution
    ``realpath`` + ``commonpath`` doit rattraper le coup.
    """
    faux_vendor = tmp_path / "vendor"
    (faux_vendor / "dist").mkdir(parents=True)
    (faux_vendor / "index.html").write_text("<html>miniPaint</html>", encoding="utf-8")
    dehors = tmp_path / "secret.txt"
    dehors.write_text("contenu secret", encoding="utf-8")
    lien = faux_vendor / "dist" / "fuite.txt"
    try:
        lien.symlink_to(dehors)
    except (OSError, NotImplementedError):  # pragma: no cover
        pytest.skip("liens symboliques indisponibles sur ce système")

    monkeypatch.setattr(mp, "_PACK_ROOT", str(tmp_path))
    monkeypatch.setattr(mp, "MINIPAINT_VERSION", "vendor")

    status, _headers, body = _get(lambda: _build_app(), "/minipaint/dist/fuite.txt")
    assert status in (403, 404)
    assert b"contenu secret" not in body


# ── 5. Vendor absent ─────────────────────────────────────────────────────

def test_vendor_absent_404_explicite(tmp_path, monkeypatch):
    """Sans ``index.html`` ni ``dist/`` : 404 explicite (aucun 500, aucun 200)."""
    monkeypatch.setattr(mp, "_PACK_ROOT", str(tmp_path))
    assert mp.vendor_present() is False

    app_sans_vendor = _build_app
    for path in ("/minipaint/", "/minipaint/dist/bundle.js", "/minipaint/index.html"):
        status, headers, body = _get(app_sans_vendor, path)
        assert status == 404, f"{path} → {status}"
        assert headers.get("Content-Security-Policy") == mp.MINIPAINT_CSP
        assert b"non install" in body
    # La redirection, elle, ne dépend pas du vendor (elle ne lit aucun fichier).
    status, headers, _body = _get(app_sans_vendor, "/minipaint")
    assert status == 302
    assert headers.get("Location") == "/minipaint/"


def test_vendor_incomplet_sans_dist_est_absent(tmp_path, monkeypatch):
    """``index.html`` seul ne suffit pas : ``dist/`` est le paquet réel."""
    (tmp_path / "minipaint_vendor" / "5.0.1").mkdir(parents=True)
    (tmp_path / "minipaint_vendor" / "5.0.1" / "index.html").write_text("x", encoding="utf-8")
    monkeypatch.setattr(mp, "_PACK_ROOT", str(tmp_path))
    assert mp.vendor_present() is False
    status, _headers, _body = _get(_build_app, "/minipaint/")
    assert status == 404


def test_vendor_detecte_sur_le_dossier_reel():
    """Contrôle positif : sur le vrai pack, le vendor est bien détecté."""
    assert mp.vendor_present() is True
    assert mp.vendor_dir() == str(VENDOR_DIR)


# ── 6. CSP : copie exacte de la source de vérité (site web) ──────────────

def _csp_du_module_web():
    """Extrait ``MINIPAINT_CSP`` de ``backend/routes/minipaint.py`` par AST.

    Aucun import du site web (autre dépôt, dépendances Flask) : la constante
    est une expression de chaînes littérales, évaluée en lieu sûr.
    """
    tree = ast.parse(WEB_MINIPAINT_PY.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for cible in node.targets:
                if isinstance(cible, ast.Name) and cible.id == "MINIPAINT_CSP":
                    return ast.literal_eval(node.value)
    raise AssertionError(f"MINIPAINT_CSP introuvable dans {WEB_MINIPAINT_PY}")


def test_csp_du_pack_identique_a_celle_du_site_web():
    """SOURCE UNIQUE : la CSP du pack ne peut pas diverger de celle du web."""
    if not WEB_MINIPAINT_PY.is_file():  # pragma: no cover - dépôt web absent
        pytest.skip(f"site web AI-Helper absent : {WEB_MINIPAINT_PY}")
    assert mp.MINIPAINT_CSP == _csp_du_module_web()


def test_csp_directives_attendues_presentes():
    """Garde locale (indépendante du dépôt web) : les directives verrouillées."""
    csp = mp.MINIPAINT_CSP
    for directive in (
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        "worker-src 'self' blob:",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'none'",
    ):
        assert directive in csp, f"directive CSP manquante : {directive}"
    connect = [p for p in csp.split(";") if p.strip().startswith("connect-src")]
    assert len(connect) == 1
    assert connect[0].strip() == (
        "connect-src 'self' https://huggingface.co https://*.hf.co https://pixabay.com"
    )


# ── 7. Enregistrement sur le routeur du pack (précédence) ────────────────

def test_groupe_enregistre_sur_le_routeur_du_pack():
    """Le groupe ajoute EXACTEMENT ses 3 routes sur l'objet ``routes`` du pack."""
    from aih import routes as aih_routes

    journal = []
    routes = web.RouteTableDef()
    total = aih_routes._register_minipaint_group(_Enregistreur(routes, journal))

    assert total == 3
    assert [c for c in journal] == [
        ("GET", "/minipaint"),
        ("GET", "/minipaint/"),
        ("GET", "/minipaint/{filename:.*}"),
    ]
    # Les routes sont réellement dans la table (pas seulement journalisées).
    assert [r.path for r in routes] == [
        "/minipaint", "/minipaint/", "/minipaint/{filename:.*}",
    ]
    # …et le routeur les accepte telles quelles (aucun conflit à l'ajout).
    application = web.Application()
    application.add_routes(routes)
    # (aiohttp normalise le motif dans le nom canonique : ``{filename:.*}``
    # devient ``{filename}`` — le motif, lui, reste bien un catch-all.)
    assert [res.canonical for res in application.router.resources()] == [
        "/minipaint", "/minipaint/", "/minipaint/{filename}",
    ]
    # La troisième est bien un catch-all (motif ``(?P<filename>.*)``) : c'est
    # ce qui permet de servir ``dist/bundle.js`` et ``images/…``.
    infos = [res.get_info() for res in application.router.resources()]
    assert infos[2].get("pattern") is not None
    assert infos[2]["pattern"].match("/minipaint/dist/bundle.js") is not None


class _Enregistreur:
    """Reproduit ``_RecordingRoutes`` de ``aih/routes.py`` (mêmes méthodes)."""

    def __init__(self, table, journal):
        self._table = table
        self._journal = journal

    def get(self, path):
        self._journal.append(("GET", path))
        return self._table.get(path)

    def post(self, path):
        self._journal.append(("POST", path))
        return self._table.post(path)


def test_register_du_pack_appelle_le_groupe_minipaint():
    """Le point d'entrée unique du pack câble bien le groupe (via ``_safe``)."""
    tree = ast.parse((PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8"))
    register = next(
        n for n in tree.body
        if isinstance(n, ast.FunctionDef) and n.name == "register"
    )
    appels = []
    for node in ast.walk(register):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "_safe":
            args = [a.value for a in node.args if isinstance(a, ast.Constant)]
            appels.append(tuple(args))
    assert ("minipaint",) in appels


def _build_app_avec_catch_all():
    """Groupe minipaint PUIS un catch-all ``/{tail:.*}`` (enregistré après)."""
    routes = web.RouteTableDef()
    mp.enregistrer_routes(routes)

    @routes.get("/{tail:.*}")
    async def catch_all(request):  # pragma: no cover - ne doit jamais répondre
        return web.Response(text="CATCH-ALL", status=200)

    application = web.Application()
    application.add_routes(routes)
    return application


def test_minipaint_non_masque_par_un_catch_all_ulterieur():
    """La précédence : un catch-all ``/{tail:.*}`` enregistré APRÈS ne masque pas
    ``/minipaint/…`` (aiohttp résout dans l'ordre d'enregistrement)."""
    status, headers, body = _get(
        _build_app_avec_catch_all, "/minipaint/dist/bundle.js")
    assert status == 200
    assert headers.get("Cache-Control") == mp.MINIPAINT_ASSET_CACHE
    assert b"CATCH-ALL" not in body
    status, _headers, body = _get(_build_app_avec_catch_all, "/minipaint/")
    assert status == 200
    assert b"CATCH-ALL" not in body


def test_index_non_masque_par_la_route_asset(minipaint_app):
    """``/minipaint/`` (route fixe) gagne sur ``/minipaint/{filename:.*}``
    (qui matche aussi le chemin vide) : la réponse reste l'index ``no-cache``."""
    status, headers, body = _get(minipaint_app, "/minipaint/")
    assert status == 200
    assert headers.get("Content-Type", "").startswith("text/html")
    assert headers.get("Cache-Control") == "no-cache"
    assert b"miniPaint" in body

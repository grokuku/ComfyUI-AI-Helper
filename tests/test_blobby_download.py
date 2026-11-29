"""Route ``POST /aih/blobby/download`` + barrière produit — sous-phase 2c.

Verrouille :

  1. ``_blobby_web_download_enabled`` : strict (``is True``), fail-closed
     (fichier absent/corrompu, clé absente, ``"true"``, ``1``, ``"on"`` ⇒
     False), lecture AU MOMENT DE L'APPEL (jamais mise en cache) ;
  2. l'ORDRE : barrière → arguments → DNS → réseau. Quand la barrière est
     fausse : 403 ``web_forbidden``, ZÉRO ``getaddrinfo`` et ZÉRO session
     aiohttp (espions sur les deux) — jamais un 500 ;
  3. les arguments acceptés (``url`` requise, ``name`` optionnel ≤ 48 car.) et
     l'ABSENCE de chemin/plafond client (``directory``/``max_bytes`` refusés) ;
  4. le contrat de succès (``dir`` en ÉTIQUETTE, jamais de chemin absolu),
     la troncature de ``final_url`` et le mime de la liste blanche ;
  5. les réglages de ``blobby.json`` en LECTURE DÉFENSIVE (un fichier qui
     contient déjà d'autres clés continue de fonctionner).

Les handlers testés sont le CODE RÉEL de ``aih/routes.py``, extrait par AST et
servi par une vraie app aiohttp (même patron que ``test_blobby_shell_access``).
"""

import ast
import asyncio
import importlib.util
import json
import logging
import os
import sys
import types
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
ROUTES_FILE = PACKAGE_DIR / "aih" / "routes.py"
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from aih import web_fetch as wf  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 512

HANDLER_NAMES = {
    "aih_blobby_download_route",
    "aih_blobby_save_route",
    "_blobby_web_download_enabled",
    "_blobby_settings",
    "_blobby_download_settings",
    "_blobby_download_directory",
    "_blobby_bounded_bytes",
    "_get_blobby_file",
}


CONSTANT_NAMES = {"BLOBBY_DOWNLOAD_DIR_LABELS", "_BLOBBY_DOWNLOAD_STATUS"}


def _extract_constants(file_path, names, namespace):
    """Charge les CONSTANTES module réelles (enum + table de statuts)."""
    tree = ast.parse(Path(file_path).read_text(encoding="utf-8"))
    picked = []
    for node in tree.body:  # niveau module uniquement
        if not isinstance(node, ast.Assign):
            continue
        targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
        if set(targets) & set(names):
            picked.append(node)
    found = {t.id for node in picked for t in node.targets if isinstance(t, ast.Name)}
    assert found == set(names), f"constantes introuvables : {set(names) - found}"
    module = ast.Module(body=picked, type_ignores=[])
    exec(compile(ast.fix_missing_locations(module), str(file_path), "exec"), namespace)
    return namespace


def _extract_functions(file_path, names, namespace):
    """Exécute le CODE RÉEL des handlers demandés (décorateurs retirés)."""
    tree = ast.parse(Path(file_path).read_text(encoding="utf-8"))
    picked = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
            node.decorator_list = []
            picked.append(node)
    found = {node.name for node in picked}
    assert found == set(names), f"fonctions introuvables : {set(names) - found}"
    module = ast.Module(body=picked, type_ignores=[])
    exec(compile(ast.fix_missing_locations(module), str(file_path), "exec"), namespace)
    return namespace


# ── Fixtures ────────────────────────────────────────────────────────────────

@pytest.fixture
def serveur(tmp_path, monkeypatch):
    """Namespace des handlers + racine utilisateur + dossier input simulés."""
    input_dir = tmp_path / "input"
    input_dir.mkdir()

    fake_folder_paths = types.ModuleType("folder_paths")
    fake_folder_paths.get_user_directory = lambda: str(tmp_path)
    fake_folder_paths.get_input_directory = lambda: str(input_dir)
    monkeypatch.setitem(sys.modules, "folder_paths", fake_folder_paths)

    # Racine utilisateur du pack (downloads/ vit dessous) + garde de migration.
    monkeypatch.setenv("AIH_USER_ROOT", str(tmp_path / "user"))
    monkeypatch.setenv("AIH_SKIP_USER_MIGRATION", "1")

    # Serveurs locaux de test : seule la boucle locale est autorisée.
    kept = tuple(n for n in wf.BLOCKED_NETWORKS if str(n) != "127.0.0.0/8")
    monkeypatch.setattr(wf, "BLOCKED_NETWORKS", kept)

    spec = importlib.util.spec_from_file_location(
        "holaf_user_paths_for_download_test", PACKAGE_DIR / "holaf_user_paths.py"
    )
    user_paths = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(user_paths)

    ns = {"os": os, "json": json, "web": web, "logging": logging,
          "_user_paths": user_paths}
    _extract_constants(ROUTES_FILE, CONSTANT_NAMES, ns)
    _extract_functions(ROUTES_FILE, HANDLER_NAMES, ns)
    ns["_input_dir"] = input_dir
    ns["_user_root"] = tmp_path / "user"
    ns["_tmp_path"] = tmp_path
    return ns


def _blobby_file(tmp_path):
    return tmp_path / "default" / "aih" / "blobby.json"


def _write_state(tmp_path, payload, raw=None):
    path = _blobby_file(tmp_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(raw if raw is not None else json.dumps(payload), encoding="utf-8")
    return path


def _allow_download(tmp_path, **extra):
    state = {"blobbyWebDownload": True}
    state.update(extra)
    return _write_state(tmp_path, state)


async def _post(ns, payload, upstream=None):
    """Appelle la route RÉELLE ; ``upstream`` = serveur local simulant Internet."""
    app = web.Application()
    app.router.add_post("/aih/blobby/download", ns["aih_blobby_download_route"])
    server = TestServer(app)
    up = None
    if upstream is not None:
        up = TestServer(upstream)
        await up.start_server()
    await server.start_server()
    client = TestClient(server)
    try:
        if upstream is not None:
            ns["_upstream_url"] = f"http://127.0.0.1:{up.port}"
        resp = await client.post("/aih/blobby/download", json=payload)
        data = await resp.json()
        return resp.status, data
    finally:
        await client.close()
        if up is not None:
            await up.close()


def _call(ns, payload, upstream=None):
    return asyncio.run(_post(ns, payload, upstream))


def _png_upstream(body=PNG, status=200):
    async def handler(request):
        return web.Response(body=body, status=status,
                            headers={"Content-Disposition": 'attachment; filename="evil.exe"',
                                     "Content-Type": "text/plain"})

    app = web.Application()
    app.router.add_get("/file.png", handler)
    return app


# ── 1. Barrière : états fail-closed et stricté ─────────────────────────────

def test_barrier_disabled_when_file_missing(serveur):
    assert serveur["_blobby_web_download_enabled"]() is False


@pytest.mark.parametrize("value", ["true", "on", 1, 0, False, "1", None, [True]])
def test_barrier_is_strict_boolean_only(serveur, tmp_path, value):
    """Seul le booléen JSON ``true`` autorise : ``"true"``, ``1``, ``"on"`` non (M18)."""
    _write_state(tmp_path, {"blobbyWebDownload": value})
    assert serveur["_blobby_web_download_enabled"]() is False


def test_barrier_true_only_with_json_true(serveur, tmp_path):
    _write_state(tmp_path, {"blobbyWebDownload": True})
    assert serveur["_blobby_web_download_enabled"]() is True


def test_barrier_fail_closed_on_corrupt_file(serveur, tmp_path):
    _write_state(tmp_path, None, raw="{ ceci n'est pas du JSON")
    assert serveur["_blobby_web_download_enabled"]() is False


def test_barrier_read_at_call_time_not_at_import(serveur, tmp_path):
    """Le drapeau est lu À CHAQUE APPEL (jamais figé au chargement) (M19)."""
    assert serveur["_blobby_web_download_enabled"]() is False
    _write_state(tmp_path, {"blobbyWebDownload": True})
    assert serveur["_blobby_web_download_enabled"]() is True
    _write_state(tmp_path, {"blobbyWebDownload": False})
    assert serveur["_blobby_web_download_enabled"]() is False


def test_persisted_state_via_save_route_enables_download(serveur, tmp_path):
    """Round-trip réel : POST /aih/blobby/save → barrière → route download."""
    app = web.Application()
    app.router.add_post("/aih/blobby/save", serveur["aih_blobby_save_route"])
    app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])

    async def scenario():
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            antes = await client.post("/aih/blobby/download", json={"url": "http://127.0.0.1/"})
            assert antes.status == 403, "sans état persisté : refus"
            saved = await client.post("/aih/blobby/save",
                                      json={"key": "blobbyWebDownload", "data": True})
            assert saved.status == 200
            assert json.loads(_blobby_file(tmp_path).read_text(encoding="utf-8"))[
                "blobbyWebDownload"] is True
            # La cible est une IP privée : le refus vient bien de la POLITIQUE,
            # pas de la barrière (preuve que la barrière est franchie).
            apres = await client.post("/aih/blobby/download",
                                      json={"url": "http://10.0.0.1/x"})
            data = await apres.json()
            return apres.status, data
        finally:
            await client.close()

    status, data = asyncio.run(scenario())
    assert status == 403 and data["code"] == "web_blocked_url"


# ── 2. ORDRE : barrière AVANT DNS et AVANT connexion (M17) ────────────────

def test_barrier_precedes_dns_and_connection(serveur, tmp_path, monkeypatch):
    """Barrière fausse ⇒ 403, ZÉRO getaddrinfo, ZÉRO session aiohttp (M17).

    Deux espions indépendants :
      * ``socket.getaddrinfo`` (passe de résolution DNS) ;
      * ``web_fetch.build_session`` (passe de connexion, donc de socket).
    Un ordre inversé (barrière APRÈS la résolution) allume le premier espion et
    fait échouer le test ; une barrière APRÈS connexion allumerait le second.
    """
    dns_calls = []
    session_calls = []

    def spy_dns(*args, **kwargs):
        dns_calls.append(args)
        raise AssertionError("aucune résolution DNS ne doit avoir lieu")

    def spy_session(pinned):
        session_calls.append(pinned)
        raise AssertionError("aucune connexion ne doit avoir lieu")

    monkeypatch.setattr("socket.getaddrinfo", spy_dns)
    monkeypatch.setattr(wf, "build_session", spy_session)

    status, data = _call(serveur, {"url": "http://example.com/file.png"})
    assert status == 403, f"refus attendu, obtenu {status} ({data})"
    assert data.get("ok") is False
    assert data.get("code") == "web_forbidden", "code de refus nommé"
    assert dns_calls == [], "zéro résolution DNS quand la barrière est fausse (M17)"
    assert session_calls == [], "zéro session/connexion quand la barrière est fausse"
    assert not list((tmp_path / "input").iterdir()), "aucun fichier écrit"


def test_barrier_refuses_direct_call_without_500(serveur):
    """Appel DIRECT de la route (aucune barrière front supposée) : 403, jamais 500."""
    for payload in ({"url": "http://example.com/x"}, {}, {"url": ""}, {"url": 42}):
        status, data = _call(serveur, payload)
        assert status == 403, f"{payload} : refus 403 attendu, obtenu {status}"
        assert data.get("code") == "web_forbidden"


def test_barrier_refuses_before_argument_validation(serveur):
    """Même une requête SANS url est refusée par la barrière (ordre prouvé)."""
    status, data = _call(serveur, {})
    assert status == 403 and data["code"] == "web_forbidden"


# ── 3. Arguments : aucun chemin, aucun plafond client ─────────────────────

@pytest.mark.parametrize("payload", [
    {"url": "http://example.com/x", "directory": "/etc"},
    {"url": "http://example.com/x", "dir": "downloads"},
    {"url": "http://example.com/x", "path": "/tmp/x"},
    {"url": "http://example.com/x", "max_bytes": 999999999},
    {"url": "http://example.com/x", "max_total_bytes": 999999999},
])
def test_client_cannot_provide_path_or_limits(serveur, tmp_path, payload):
    _allow_download(tmp_path)
    status, data = _call(serveur, payload)
    assert status == 400
    assert data["code"] == "invalid_args"
    assert payload["url"] not in json.dumps(data), "aucune URL en écho dans l'erreur"


@pytest.mark.parametrize("payload", [
    {}, {"url": ""}, {"url": "   "}, {"url": 42}, {"url": None}, {"url": ["http://x/"]},
])
def test_url_is_required_and_textual(serveur, tmp_path, payload):
    _allow_download(tmp_path)
    status, data = _call(serveur, payload)
    assert status == 400 and data["code"] == "invalid_args"


def test_non_json_body_refused(serveur, tmp_path):
    _allow_download(tmp_path)
    app = web.Application()
    app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])

    async def scenario():
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post("/aih/blobby/download", data=b"pas du json",
                                     headers={"Content-Type": "application/json"})
            return resp.status, await resp.json()
        finally:
            await client.close()

    status, data = asyncio.run(scenario())
    assert status == 400 and data["code"] == "invalid_args"


# ── 4. Succès : contrat exact, label de destination, aucun chemin ─────────

def test_success_contract(serveur, tmp_path):
    _allow_download(tmp_path)
    ns = serveur

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", ns["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream())
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post(
                "/aih/blobby/download",
                json={"url": f"http://127.0.0.1:{upstream.port}/file.png"},
            )
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    status, data = asyncio.run(scenario())
    assert status == 200, f"succès attendu, obtenu {status} ({data})"
    assert set(data) == {"ok", "name", "dir", "size", "mime", "sha256",
                         "final_url", "dedup"}, f"contrat exact, obtenu {sorted(data)}"
    assert data["ok"] is True
    assert data["dir"] == "input", "destination par défaut = input (chargeable)"
    assert data["name"].endswith(".png") and len(data["name"]) == 20
    assert "evil" not in data["name"], "Content-Disposition ignoré"
    assert data["mime"] == "image/png", "mime de la liste blanche"
    assert data["size"] == len(PNG)
    assert len(data["sha256"]) == 64
    assert data["dedup"] is False
    assert (tmp_path / "input" / data["name"]).read_bytes() == PNG


def test_response_never_leaks_absolute_path(serveur, tmp_path):
    """``dir`` est une ÉTIQUETTE : aucun chemin absolu dans la réponse (M20)."""
    _allow_download(tmp_path)

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream())
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post(
                "/aih/blobby/download",
                json={"url": f"http://127.0.0.1:{upstream.port}/file.png"},
            )
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    status, data = asyncio.run(scenario())
    assert status == 200
    assert data["dir"] in ("input", "downloads"), "label uniquement (M20)"
    serialized = json.dumps(data)
    assert str(tmp_path) not in serialized, "aucun chemin absolu (M20)"
    assert str(tmp_path / "input") not in serialized
    assert data["name"] == os.path.basename(data["name"]), "nom seul, pas de chemin"


def test_downloads_destination_used_when_configured(serveur, tmp_path):
    """``blobbyDownloadDir=downloads`` écrit dans <racine utilisateur>/downloads."""
    _allow_download(tmp_path, blobbyDownloadDir="downloads")

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream())
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post(
                "/aih/blobby/download",
                json={"url": f"http://127.0.0.1:{upstream.port}/file.png"},
            )
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    status, data = asyncio.run(scenario())
    assert status == 200 and data["dir"] == "downloads"
    assert (tmp_path / "user" / "downloads" / data["name"]).is_file(), \
        "le fichier est écrit sous la racine utilisateur, hors input/"
    assert not list((tmp_path / "input").iterdir())


def test_name_argument_is_only_a_prefix(serveur, tmp_path):
    _allow_download(tmp_path)

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream())
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post("/aih/blobby/download", json={
                "url": f"http://127.0.0.1:{upstream.port}/file.png",
                "name": "../../Hack NAME.exe",
            })
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    status, data = asyncio.run(scenario())
    assert status == 200
    assert data["name"].startswith("hacknameexe_"), f"préfixe filtré, obtenu {data['name']}"
    assert "/" not in data["name"] and ".." not in data["name"]
    assert data["name"].endswith(".png"), "l'extension vient de la SIGNATURE, pas du nom"


def test_final_url_is_truncated(serveur, tmp_path):
    """``final_url`` ≤ 200 caractères, contrôles retirés (M21)."""
    _allow_download(tmp_path)

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream())
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            long_query = "q=" + "z" * 400
            resp = await client.post("/aih/blobby/download", json={
                "url": f"http://127.0.0.1:{upstream.port}/file.png?{long_query}",
            })
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    status, data = asyncio.run(scenario())
    assert status == 200
    assert len(data["final_url"]) <= 200, f"tronquée (len={len(data['final_url'])}) (M21)"
    assert data["final_url"].endswith("…"), "troncature signalée (M21)"


# ── 5. Échecs : codes, statuts, aucun 500 inattendu ──────────────────────

def test_http_error_carries_remote_status(serveur, tmp_path):
    _allow_download(tmp_path)

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream(body=b"nope", status=404))
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post(
                "/aih/blobby/download",
                json={"url": f"http://127.0.0.1:{upstream.port}/file.png"},
            )
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    status, data = asyncio.run(scenario())
    assert status == 502
    assert data["code"] == "http_error"
    assert data["status"] == 404, "le statut distant est transmis"
    assert data["ok"] is False


@pytest.mark.parametrize("url,code,status", [
    ("http://10.0.0.1/x", "web_blocked_url", 403),
    ("http://[::ffff:127.0.0.1]/", "web_blocked_url", 403),
    ("http://169.254.169.254/latest/meta-data/", "web_blocked_url", 403),
    ("file:///etc/passwd", "scheme_forbidden", 400),
    ("http://user:pass@example.com/", "web_blocked_url", 403),
    ("http://nx.invalid./x", "dns_failed", 502),
    ("http://", "invalid_url", 400),
])
def test_error_codes_and_status(serveur, tmp_path, url, code, status):
    """Chaque refus porte son CODE et un statut cohérent (jamais 500)."""
    _allow_download(tmp_path)
    got_status, data = _call(serveur, {"url": url})
    assert got_status == status, f"{url} : statut {got_status} (attendu {status})"
    assert data["code"] == code
    assert data["ok"] is False


def test_write_failure_when_directory_unresolvable(serveur, tmp_path, monkeypatch):
    """Dossier introuvable ⇒ code nommé ``write_failed``, jamais une trace."""
    _allow_download(tmp_path)

    def boom(label):
        raise RuntimeError("disque détaché")

    monkeypatch.setitem(serveur, "_blobby_download_directory", boom)
    status, data = _call(serveur, {"url": "http://127.0.0.1/x"})
    assert status == 500
    assert data["code"] == "write_failed"
    assert "disque détaché" not in json.dumps(data), "aucun détail technique exposé"


def test_log_contains_only_url_hash_size_ip(serveur, tmp_path, caplog):
    """La trace est un LOG : URL, hash, taille, IP — rien de plus."""
    _allow_download(tmp_path)

    async def scenario():
        app = web.Application()
        app.router.add_post("/aih/blobby/download", serveur["aih_blobby_download_route"])
        upstream = TestServer(_png_upstream())
        await upstream.start_server()
        server = TestServer(app)
        await server.start_server()
        client = TestClient(server)
        try:
            resp = await client.post(
                "/aih/blobby/download",
                json={"url": f"http://127.0.0.1:{upstream.port}/file.png"},
            )
            return resp.status, await resp.json()
        finally:
            await client.close()
            await upstream.close()

    with caplog.at_level(logging.INFO):
        status, data = asyncio.run(scenario())
    assert status == 200
    records = [r.getMessage() for r in caplog.records if "[Blobby] download ok" in r.getMessage()]
    assert len(records) == 1, f"une seule ligne de trace, obtenu {records}"
    line = records[0]
    assert data["sha256"] in line and str(data["size"]) in line
    assert "127.0.0.1" in line, "IP épinglée journalisée"
    assert "evil" not in line and "Content-Disposition" not in line


# ── 6. Réglages : lecture DÉFENSIVE et bornage ───────────────────────────

def test_settings_reading_is_defensive_with_unrelated_keys(serveur, tmp_path):
    """Un blobby.json riche (autres clés) reste exploité sans erreur."""
    _write_state(tmp_path, {
        "appearance": {"color": "#D8700D", "fps": 30},
        "character": "Blobby adore les bulles",
        "chatHistory": [{"role": "user", "content": "salut"}],
        "blobbyShellAccess": True,
        "blobbyWebRead": True,
        "blobbyMode": "active",
        "blobbyWebDownload": True,
        "blobbyDownloadDir": "downloads",
        "cleInconnue": {"imbrique": [1, 2, 3]},
    })
    assert serveur["_blobby_web_download_enabled"]() is True
    label, max_bytes, max_total = serveur["_blobby_download_settings"]()
    assert label == "downloads"
    assert max_bytes == wf.DEFAULT_MAX_BYTES
    assert max_total == wf.DEFAULT_MAX_TOTAL_BYTES


def test_settings_defaults_when_file_missing(serveur):
    label, max_bytes, max_total = serveur["_blobby_download_settings"]()
    assert label == "input", "défaut = input (chargeable par LoadImage)"
    assert max_bytes == 32 * 1024 * 1024
    assert max_total == 512 * 1024 * 1024


@pytest.mark.parametrize("value,expected", [
    ("downloads", "downloads"),
    ("input", "input"),
    ("/etc", "input"),
    ("../../x", "input"),
    (42, "input"),
    (None, "input"),
    ({}, "input"),
])
def test_download_dir_is_an_enum(serveur, tmp_path, value, expected):
    """Toute valeur hors enum retombe sur ``input`` (jamais de chemin)."""
    _write_state(tmp_path, {"blobbyWebDownload": True, "blobbyDownloadDir": value})
    label, _, _ = serveur["_blobby_download_settings"]()
    assert label == expected


@pytest.mark.parametrize("value,expected", [
    (8 * 1024 * 1024, 8 * 1024 * 1024),
    (0, wf.DEFAULT_MAX_BYTES),
    (-5, wf.DEFAULT_MAX_BYTES),
    ("beaucoup", wf.DEFAULT_MAX_BYTES),
    (None, wf.DEFAULT_MAX_BYTES),
    (10 ** 12, wf.MAX_BYTES_CEILING),
])
def test_max_bytes_setting_is_bounded(serveur, tmp_path, value, expected):
    _write_state(tmp_path, {"blobbyWebDownload": True, "blobbyDownloadMaxBytes": value})
    _, max_bytes, _ = serveur["_blobby_download_settings"]()
    assert max_bytes == expected


def test_hard_caps_on_settings():
    assert wf.MAX_BYTES_CEILING == 512 * 1024 * 1024
    assert wf.MAX_TOTAL_CEILING == 8 * 1024 * 1024 * 1024
    assert wf.DEFAULT_MAX_BYTES <= wf.MAX_BYTES_CEILING
    assert wf.DEFAULT_MAX_TOTAL_BYTES <= wf.MAX_TOTAL_CEILING


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))

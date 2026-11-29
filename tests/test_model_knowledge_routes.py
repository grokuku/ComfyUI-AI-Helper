"""Routes « connaissance des modèles » (``aih/routes.py``) — Phases B et D.

Verrouille :

  1. ``GET /aih/models/knowledge`` : liste COMPACTE (jamais ``metadata_json``),
     filtres ``type``/``q``, ``limit`` borné et ``omitted`` exact ;
  2. ``POST /aih/models/validate-stack`` : issues avec ``expected``/``actual``,
     corps invalide ⇒ 400 (jamais 500) ;
  3. ``POST /aih/models/knowledge/scan`` : 403 ``knowledge_disabled`` quand le
     réglage produit est désactivé, 200 ``{queued}`` sinon — et, dans les deux
     cas, AUCUN fichier analysé dans le handler (le scan vit dans le thread de
     fond : M9).
"""

import ast
import os
import sqlite3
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

from aih import model_knowledge as mk  # noqa: E402
from aih import model_knowledge_worker as mkw  # noqa: E402
from aih import routes as aih_routes  # noqa: E402
from model_knowledge_fixtures import sqlite_models_table  # noqa: E402


def _seed(tmp_path):
    db_path = tmp_path / "holaf_utilities.sqlite"
    connection = sqlite3.connect(str(db_path))
    sqlite_models_table(connection)
    mk.ensure_model_knowledge_columns(connection)
    rows = [
        ("ae.safetensors", "models/vae/ae.safetensors", "vae", "vae", "flux", 16),
        ("sdxl_vae.safetensors", "models/vae/XL/sdxl_vae.safetensors", "vae", "vae", "sdxl", 4),
        ("taesd_decoder.safetensors", "models/vae/taesd_decoder.safetensors", "vae",
         "vae_approx", "unknown", 4),
        ("sd_xl_base_1.0.safetensors", "models/checkpoints/sd_xl_base_1.0.safetensors",
         "checkpoints", "checkpoint", "sdxl", 4),
    ]
    for name, path_canon, model_type, role, family, channels in rows:
        connection.execute(
            "INSERT INTO models (name, path_canon, type, stack_role, base_family, "
            "latent_channels, meta_source, size_bytes, local_mtime, metadata_json) "
            "VALUES (?, ?, ?, ?, ?, ?, 'safetensors', 10, 100.0, '{\"format\":\"pt\"}')",
            (name, path_canon, model_type, role, family, channels),
        )
    connection.commit()
    connection.close()
    return db_path


@pytest.fixture()
def aih_app(tmp_path, monkeypatch):
    """App aiohttp du groupe de routes (nom NON ``app`` : pytest-flask reserve
    ce nom de fixture)."""
    import holaf_database

    monkeypatch.setattr(holaf_database, "DB_PATH", str(_seed(tmp_path)))
    routes = web.RouteTableDef()
    aih_routes._register_model_knowledge_group(routes)
    application = web.Application()
    application.add_routes(routes)
    return application


# ── 1. GET /aih/models/knowledge ────────────────────────────────────────────


def test_knowledge_list_is_compact(aih_app):
    import asyncio

    async def run():
        client = TestClient(TestServer(aih_app))
        await client.start_server()
        try:
            response = await client.get("/aih/models/knowledge")
            assert response.status == 200, await response.text()
            data = await response.json()
            assert data["total"] == 4
            assert data["omitted"] == 0
            assert len(data["items"]) == 4
            first = data["items"][0]
            assert set(first) == {
                "name", "type", "role", "family", "channels", "meta_source",
                "meta_error", "vae_hint", "te_hint",
            }
            # Le blob brut n'est JAMAIS rendu à Blobby.
            assert "metadata_json" not in first
            assert first["meta_error"] is None
        finally:
            await client.close()

    asyncio.run(run())


def test_knowledge_filters_and_limit(aih_app):
    import asyncio

    async def run():
        client = TestClient(TestServer(aih_app))
        await client.start_server()
        try:
            vae = await (await client.get("/aih/models/knowledge?type=vae")).json()
            assert vae["total"] == 3
            assert {item["type"] for item in vae["items"]} == {"vae"}

            searched = await (await client.get("/aih/models/knowledge?q=sdxl")).json()
            assert searched["total"] == 1
            assert searched["items"][0]["name"] == "sdxl_vae.safetensors"

            limited = await (await client.get("/aih/models/knowledge?limit=1")).json()
            assert len(limited["items"]) == 1
            assert limited["total"] == 4 and limited["omitted"] == 3

            # limit borné aussi côté serveur (jamais 10 000 lignes).
            bounded = await (await client.get("/aih/models/knowledge?limit=99999")).json()
            assert len(bounded["items"]) <= aih_routes.MODEL_KNOWLEDGE_MAX_LIMIT
        finally:
            await client.close()

    asyncio.run(run())


# ── 2. POST /aih/models/validate-stack ─────────────────────────────────────


def test_validate_stack_route(aih_app):
    import asyncio

    body = {
        "nodes": [
            {"id": 1, "type": "CheckpointLoaderSimple",
             "widgets": {"ckpt_name": "sd_xl_base_1.0.safetensors"}},
            {"id": 2, "type": "VAELoader", "widgets": {"vae_name": "ae.safetensors"}},
        ],
    }

    async def run():
        client = TestClient(TestServer(aih_app))
        await client.start_server()
        try:
            response = await client.post("/aih/models/validate-stack", json=body)
            assert response.status == 200, await response.text()
            data = await response.json()
            assert data["ok"] is False
            issue = data["issues"][0]
            assert issue["code"] == "latent_channels_mismatch"
            assert issue["expected"] and issue["actual"]
            assert issue["node_id"] == 2
            assert isinstance(data["unverified"], list)

            bad = await client.post("/aih/models/validate-stack", json={"nodes": "x"})
            assert bad.status == 400

            raw = await client.post("/aih/models/validate-stack",
                                    data="pas du json", headers={"Content-Type": "application/json"})
            assert raw.status == 400
        finally:
            await client.close()

    asyncio.run(run())


# ── 3. POST /aih/models/knowledge/scan — jamais de scan dans le handler ────


def test_scan_route_refuses_when_disabled(monkeypatch, aih_app):
    import asyncio

    monkeypatch.setattr(aih_routes, "_blobby_settings",
                        lambda: {mkw.SETTINGS_KEY: False})

    async def run():
        client = TestClient(TestServer(aih_app))
        await client.start_server()
        try:
            response = await client.post("/aih/models/knowledge/scan", json={})
            assert response.status == 403
            data = await response.json()
            assert data["code"] == "knowledge_disabled"
        finally:
            await client.close()

    asyncio.run(run())


def test_scan_route_only_enqueues(monkeypatch, aih_app, tmp_path):
    """M9 : le handler EMPILE un jeton — il n'analyse aucun fichier lui-même."""
    import asyncio

    import holaf_database

    monkeypatch.setattr(aih_routes, "_blobby_settings",
                        lambda: {mkw.SETTINGS_KEY: True})
    calls = {"scan": 0, "analyze": 0, "rescan": 0}

    def fake_scan_once(*_args, **_kwargs):
        calls["scan"] += 1
        return {}

    def fake_analyze(*_args, **_kwargs):
        calls["analyze"] += 1
        return {}

    def fake_request_rescan():
        calls["rescan"] += 1
        return True

    monkeypatch.setattr(mkw, "scan_once", fake_scan_once)
    monkeypatch.setattr(mk, "analyze_model_file", fake_analyze)
    monkeypatch.setattr(mkw, "request_rescan", fake_request_rescan)
    monkeypatch.setattr(mkw, "ensure_worker", lambda *a, **k: None)

    async def run():
        client = TestClient(TestServer(aih_app))
        await client.start_server()
        try:
            response = await client.post("/aih/models/knowledge/scan", json={})
            assert response.status == 200, await response.text()
            data = await response.json()
            assert data["queued"] is True
        finally:
            await client.close()

    asyncio.run(run())
    assert calls == {"scan": 0, "analyze": 0, "rescan": 1}
    # La base n'a pas été modifiée par la requête.
    connection = sqlite3.connect(holaf_database.DB_PATH)
    assert connection.execute("SELECT COUNT(*) FROM models").fetchone()[0] == 4
    connection.close()


def test_handler_group_contains_no_scan_call():
    """Garde STRUCTURELLE : le groupe de routes ne contient aucun scan direct."""
    source_path = PACKAGE_DIR / "aih" / "routes.py"
    tree = ast.parse(source_path.read_text(encoding="utf-8"))
    group = None
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == "_register_model_knowledge_group":
            group = ast.get_source_segment(source_path.read_text(encoding="utf-8"), node)
    assert group, "_register_model_knowledge_group introuvable"
    for forbidden in ("scan_once", "analyze_model_file", "iter_model_files",
                      "model_category_dirs"):
        assert forbidden not in group, f"le handler ne doit pas appeler {forbidden}()"
    # Les lectures SQLite passent par un executor (jamais la boucle d'événements).
    assert "run_in_executor" in group


def test_setting_key_and_default():
    assert aih_routes.MODEL_KNOWLEDGE_SETTING_KEY == "blobbyModelKnowledge"
    assert aih_routes._blobby_model_knowledge_enabled() is True

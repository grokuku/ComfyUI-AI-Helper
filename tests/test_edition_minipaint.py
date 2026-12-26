"""PHASES 2/3 — VERSION ÉDITÉE miniPaint côté pack (routes, schéma, priorité).

Ce que ce fichier verrouille (mutants visés : M11 à M18) :

  1. ``POST /holaf/images/edition`` écrit DEUX fichiers (``edit/<base>_edited.png``
     et ``edit/<base>_project.json``) de façon ATOMIQUE (aucun temporaire
     résiduel — M17), met ``has_edition = 1``, incrémente ``edit_rev`` (M16),
     remet la vignette en file (``thumbnail_status = 0``, priorité 2000) et
     l'a régénérée tout de suite ;
  2. l'ORIGINAL n'est JAMAIS écrasé (octets + mtime inchangés — M15) ;
  3. ``DELETE /holaf/images/edition`` supprime les DEUX fichiers (M14), remet
     ``has_edition = 0`` et incrémente ``edit_rev`` ; 404 ``edition_absent``
     quand il n'y a rien à supprimer ;
  4. ``GET /holaf/images/project`` sert le projet à calques (``no-store``) et
     404 ``project_absent`` sinon ;
  5. ORDRE DE PRIORITÉ « version éditée > .edt > original » aux sites :
     vignette (``logic._create_thumbnail_blocking`` — M11), export
     (``export_routes``), ``GET /holaf/images/full`` (M12), worker et les deux
     sites de ``thumbnail_routes`` (garde de source) ;
  6. NON-RÉGRESSION : un média qui n'a QU'UN ``.edt`` garde son rendu ``.edt``
     (vignette + export) ; un média sans édition sort inchangé ;
  7. ``file_ops_routes`` déplace / restaure / supprime aussi la version éditée
     et le projet dans la corbeille (M18 : pas d'orphelins) ;
  8. SCHÉMA : colonnes ``has_edition`` / ``edit_rev`` + index
     ``idx_images_has_edition`` dans le schéma neuf, migration idempotente
     rejouable 2× sur une base ancienne, ``holaf_db_version`` inchangée (14) ;
  9. les routes .edt historiques restent dans ``edit_routes.py`` (dont la
     source est épinglée par tests/test_thumbnail_invalidation.py).

Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import asyncio
import hashlib
import io
import json
import os
import sqlite3
import sys
from pathlib import Path

import pytest
from PIL import Image

TESTS_DIR = Path(__file__).resolve().parent
PACK_DIR = TESTS_DIR.parent

sys.path.insert(0, str(TESTS_DIR))
from test_export_audio_formats import pack_modules as _base_pack_modules  # noqa: E402


def pack_modules():
    """Modules du pack (harness partagé + routes/schéma propres à ce fichier)."""
    import importlib

    base = _base_pack_modules()
    if "edition_routes" in base:
        return base
    pkg = base["logic"].__name__.rsplit(".", 1)[0]  # …holaf_image_viewer_backend
    root = pkg.rsplit(".", 1)[0]                    # aih_pack_under_test
    base["edition_routes"] = importlib.import_module(f"{pkg}.routes.edition_routes")
    base["image_routes"] = importlib.import_module(f"{pkg}.routes.image_routes")
    base["file_ops_routes"] = importlib.import_module(f"{pkg}.routes.file_ops_routes")
    base["holaf_database"] = importlib.import_module(f"{root}.holaf_database")
    return base

pytest.importorskip("aiohttp")

from aiohttp import FormData, web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

_SRC_ROUTES = PACK_DIR / "holaf_image_viewer_backend" / "routes"
_EDITION_SRC = (_SRC_ROUTES / "edition_routes.py").read_text(encoding="utf-8")
_WORKER_SRC = (PACK_DIR / "holaf_image_viewer_backend" / "worker.py").read_text(encoding="utf-8")
_THUMB_ROUTES_SRC = (_SRC_ROUTES / "thumbnail_routes.py").read_text(encoding="utf-8")
_EXPORT_SRC = (_SRC_ROUTES / "export_routes.py").read_text(encoding="utf-8")
_IMAGE_ROUTES_SRC = (_SRC_ROUTES / "image_routes.py").read_text(encoding="utf-8")
_FILE_OPS_SRC = (_SRC_ROUTES / "file_ops_routes.py").read_text(encoding="utf-8")
_EDIT_ROUTES_SRC = (_SRC_ROUTES / "edit_routes.py").read_text(encoding="utf-8")
_PACK_INIT_SRC = (PACK_DIR / "__init__.py").read_text(encoding="utf-8")
_DB_SRC = (PACK_DIR / "holaf_database.py").read_text(encoding="utf-8")

#: Schéma MINIMAL de la table `images` (colonnes réellement touchées + les deux
#: colonnes de la version éditée).
_IMAGES_DDL = """
CREATE TABLE images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    subfolder TEXT,
    top_level_subfolder TEXT,
    format TEXT,
    width INTEGER,
    height INTEGER,
    aspect_ratio_str TEXT,
    size_bytes INTEGER,
    mtime REAL,
    prompt_text TEXT,
    workflow_json TEXT,
    last_synced_at REAL,
    thumbnail_status INTEGER DEFAULT 0,
    thumbnail_priority_score INTEGER DEFAULT 1000,
    thumbnail_last_generated_at REAL,
    is_trashed BOOLEAN DEFAULT 0,
    original_path_canon TEXT,
    prompt_source TEXT,
    workflow_source TEXT,
    has_edit_file BOOLEAN DEFAULT 0,
    thumb_hash TEXT,
    has_workflow BOOLEAN NOT NULL DEFAULT 0,
    has_prompt BOOLEAN NOT NULL DEFAULT 0,
    has_edits BOOLEAN NOT NULL DEFAULT 0,
    has_tags BOOLEAN NOT NULL DEFAULT 0,
    path_canon TEXT NOT NULL UNIQUE,
    has_edition INTEGER NOT NULL DEFAULT 0,
    edit_rev INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE tags (tag_id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE imagetags (image_id INTEGER, tag_id INTEGER);
"""


class _FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


def _png_bytes(color=(255, 0, 0), size=(16, 16)):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def _mean_rgb(path):
    from PIL import ImageStat
    with Image.open(path) as im:
        return tuple(ImageStat.Stat(im.convert("RGB")).mean)


class _Env:
    def __init__(self, tmp_path, modules):
        self.tmp_path = tmp_path
        self.out_dir = tmp_path / "output"
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.export_root = tmp_path / "exports"
        self.export_root.mkdir(parents=True, exist_ok=True)
        self.thumbs = tmp_path / "thumbs"
        self.thumbs.mkdir(parents=True, exist_ok=True)
        self.db_path = tmp_path / "pack.sqlite"
        self.edition_routes = modules["edition_routes"]
        self.image_routes = modules["image_routes"]
        self.export_routes = modules["export_routes"]
        self.file_ops_routes = modules["file_ops_routes"]
        self.logic = modules["logic"]
        self.holaf_utils = modules["holaf_utils"]
        self.db = modules["holaf_database"]
        self._init_db()

    # — base de test (fichier réel : _mark_thumbnail_generated_retry ouvre
    #   sqlite3.connect(DB_PATH) directement) —
    def _init_db(self):
        conn = sqlite3.connect(self.db_path)
        conn.executescript(_IMAGES_DDL)
        conn.commit()
        conn.close()

    def get_conn(self):
        conn = sqlite3.connect(self.db_path, timeout=3)
        conn.row_factory = sqlite3.Row
        return conn

    def close_conn(self, exception=None):
        return None

    # — médias —
    def make_png(self, name="img.png", color=(255, 0, 0), size=(16, 16)):
        path = self.out_dir / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(_png_bytes(color, size))
        self.add_row(name)
        return name

    def add_row(self, name, **overrides):
        values = {
            "filename": os.path.basename(name),
            "subfolder": os.path.dirname(name).replace(os.sep, "/"),
            "path_canon": name,
            "format": "PNG",
            "size_bytes": 100,
            "mtime": 1000.0,
            "thumb_hash": self.logic.thumb_hash_for_path(name),
            "thumbnail_status": 2,
            "thumbnail_priority_score": 0,
        }
        values.update(overrides)
        cols = ",".join(values)
        marks = ",".join("?" for _ in values)
        conn = self.get_conn()
        conn.execute(f"INSERT INTO images ({cols}) VALUES ({marks})", tuple(values.values()))
        conn.commit()
        conn.close()

    def row(self, path_canon):
        conn = self.get_conn()
        try:
            return dict(conn.execute(
                "SELECT * FROM images WHERE path_canon = ?", (path_canon,)).fetchone())
        finally:
            conn.close()

    def edited_path(self, name="img.png", ext=".png"):
        return self.out_dir / "edit" / (Path(name).stem + "_edited" + ext)

    def project_path(self, name="img.png"):
        return self.out_dir / "edit" / (Path(name).stem + "_project.json")

    def thumb_path(self, path_canon):
        return self.thumbs / (self.logic.thumb_hash_for_path(path_canon) + ".jpg")

    # — appels de route (fausse requête pour les routes JSON) —
    def call(self, coro_factory):
        return asyncio.run(coro_factory())

    def export_png(self, paths, export_format="png"):
        return asyncio.run(self.export_routes.prepare_export_route(
            _FakeRequest({"paths_canon": paths, "export_format": export_format})))

    def exported_bytes(self, response):
        body = json.loads(response.text)
        base = self.export_root / body["export_id"]
        for p in base.rglob("*.png"):
            if p.name != "manifest.json":
                return p.read_bytes()
        raise AssertionError(f"aucun PNG exporté : {list(base.rglob('*'))}")


@pytest.fixture()
def env(tmp_path, monkeypatch):
    modules = pack_modules()
    env = _Env(tmp_path, modules)
    out_dir = str(env.out_dir)

    # folder_paths : module stub partagé par TOUS les modules du pack.
    import folder_paths
    monkeypatch.setattr(folder_paths, "get_output_directory", lambda: out_dir)

    monkeypatch.setattr(env.holaf_utils, "TEMP_EXPORT_DIR", str(env.export_root))
    monkeypatch.setattr(env.holaf_utils, "THUMBNAIL_CACHE_DIR", str(env.thumbs))
    monkeypatch.setattr(env.db, "DB_PATH", str(env.db_path))
    monkeypatch.setattr(env.db, "get_db_connection", env.get_conn)
    monkeypatch.setattr(env.db, "close_db_connection", env.close_conn)
    return env


def http(env, scenario):
    """Joue ``scenario(client)`` contre une vraie app aiohttp (routes réelles)."""
    async def run():
        app = web.Application()
        app.router.add_post("/holaf/images/edition", env.edition_routes.save_edition_route)
        app.router.add_delete("/holaf/images/edition", env.edition_routes.delete_edition_route)
        app.router.add_get("/holaf/images/project", env.edition_routes.get_edition_project_route)
        app.router.add_get("/holaf/images/full", env.image_routes.get_full_image_route)
        client = TestClient(TestServer(app))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(run())


async def _post_edition(client, path_canon, image_bytes, ext=".png",
                        project_bytes=None, filename="img.png",
                        content_type="image/png"):
    form = FormData()
    form.add_field("path_canon", path_canon)
    if ext:
        form.add_field("ext", ext)
    form.add_field("data", image_bytes, filename=filename, content_type=content_type)
    if project_bytes is not None:
        form.add_field("project", project_bytes, filename="img.json",
                       content_type="application/json")
    resp = await client.post("/holaf/images/edition", data=form)
    try:
        body = await resp.json()
    except Exception:
        body = {"raw": await resp.text()}
    return resp.status, body


# ═════════════════════════════════════════════════════════════════════════
# 1. POST /holaf/images/edition — écriture atomique, base, original intact
# ═════════════════════════════════════════════════════════════════════════

def test_post_edition_writes_two_files_updates_db_and_keeps_original(env):
    """M14/M15/M16/M17 : 2 fichiers, base à jour, original intact, atomique."""
    name = env.make_png("img.png", color=(255, 0, 0))
    original = env.out_dir / name
    original_sha = hashlib.sha256(original.read_bytes()).hexdigest()
    original_mtime = original.stat().st_mtime
    original_size = original.stat().st_size

    edited = _png_bytes((0, 0, 255))
    project = json.dumps({"info": {"width": 16, "height": 16},
                          "layers": [{"id": 1, "name": "layer"}]}).encode()

    status, body = http(env, lambda c: _post_edition(c, name, edited, ".png", project))
    assert status == 200, body
    assert body["status"] == "ok", body
    assert body["has_edition"] == 1, body
    assert body["edit_rev"] == 1, body
    assert body["project"] is True, body

    # Les DEUX fichiers attendus, à leur emplacement canonique.
    edited_file = env.edited_path(name)
    project_file = env.project_path(name)
    assert edited_file.is_file(), "edit/img_edited.png doit exister"
    assert project_file.is_file(), "edit/img_project.json doit exister"
    assert edited_file.read_bytes() == edited, "octets de la version éditée conservés"
    # M17 — écriture ATOMIQUE : aucun temporaire résiduel dans edit/.
    residues = [p.name for p in (env.out_dir / "edit").iterdir() if ".tmp." in p.name]
    assert residues == [], f"temporaire résiduel après écriture (M17) : {residues}"
    assert "os.replace(" in _EDITION_SRC, "l'écriture doit passer par os.replace (atomique)"

    # M15 — L'ORIGINAL n'est jamais touché.
    assert hashlib.sha256(original.read_bytes()).hexdigest() == original_sha, "original écrasé (M15)"
    assert original.stat().st_mtime == original_mtime, "mtime de l'original modifié (M15)"
    assert original.stat().st_size == original_size, "taille de l'original modifiée (M15)"

    # Base : has_edition = 1, edit_rev = 1 (M16), vignette re-priorisée.
    row = env.row(name)
    assert row["has_edition"] == 1, row
    assert row["edit_rev"] == 1, f"edit_rev doit être incrémenté (M16) : {row}"
    assert row["thumbnail_priority_score"] == 2000, row
    assert row["last_synced_at"], "last_synced_at mis à jour"
    # Le UPDATE pose thumbnail_status = 0 puis la régénération synchrone le
    # repasse à 2 : la vignette a bien été refaite dans la foulée.
    thumb = env.thumb_path(name)
    assert thumb.is_file(), "la vignette est régénérée immédiatement"
    r, g, b = _mean_rgb(thumb)
    assert b > 150 and r < 90, f"la vignette doit venir de la version éditée (bleue) : {(r, g, b)}"
    assert row["thumbnail_status"] == 2, row


def test_edition_update_sql_resets_thumbnail_status_and_priority():
    """Le UPDATE de la version éditée remet la vignette en file (0 / 2000)."""
    assert "has_edition = 1" in _EDITION_SRC
    assert "edit_rev = edit_rev + 1" in _EDITION_SRC, "M16 : edit_rev doit être incrémenté"
    assert "thumbnail_status = 0" in _EDITION_SRC, "la vignette doit être marquée à refaire"
    assert "thumbnail_priority_score = 2000" in _EDITION_SRC, "priorité haute attendue"


def test_post_edition_without_project_erases_previous_project(env):
    """Ré-édition sans projet → l'ancien projet est effacé (plus de correspondance)."""
    name = env.make_png()
    project = json.dumps({"info": {}, "layers": []}).encode()
    status, _ = http(env, lambda c: _post_edition(c, name, _png_bytes((0, 0, 255)), ".png", project))
    assert status == 200
    assert env.project_path(name).is_file()

    status, body = http(env, lambda c: _post_edition(c, name, _png_bytes((0, 255, 0)), ".png", None))
    assert status == 200, body
    assert body["project"] is False, body
    assert not env.project_path(name).is_file(), "l'ancien projet doit être effacé"
    assert env.row(name)["edit_rev"] == 2, "chaque écriture incrémente edit_rev"


def test_post_edition_rejects_non_image_and_missing_fields(env):
    """Refus explicites AVANT écriture : pas de fichier douteux accepté."""
    name = env.make_png()
    status, body = http(env, lambda c: _post_edition(c, name, b"not an image", ".png"))
    assert status == 400 and body["code"] == "edition_invalid_image", body
    assert not env.edited_path(name).exists(), "aucun fichier écrit pour une image illisible"

    # Extension indéterminable (champ invalide, nom sans extension, type inconnu).
    status, body = http(env, lambda c: _post_edition(
        c, name, _png_bytes(), ".bmp", filename="sans_extension",
        content_type="application/octet-stream"))
    assert status == 400 and body["code"] == "edition_ext_invalid", body

    status, body = http(env, lambda c: _post_edition(c, "../evil.png", _png_bytes(), ".png"))
    assert status == 403, body

    status, body = http(env, lambda c: _post_edition(c, "inconnu.png", _png_bytes(), ".png"))
    assert status == 404 and body["code"] == "edition_original_missing", body


def test_post_edition_rejects_invalid_project_without_touching_edition(env):
    """Un projet illisible est refusé SANS écraser la version éditée existante."""
    name = env.make_png()
    status, _ = http(env, lambda c: _post_edition(c, name, _png_bytes((0, 0, 255)), ".png"))
    assert status == 200
    before = env.edited_path(name).read_bytes()

    status, body = http(env, lambda c: _post_edition(
        c, name, _png_bytes((0, 255, 0)), ".png", b'{"info": {}}'))
    assert status == 400 and body["code"] == "edition_project_invalid", body
    assert env.edited_path(name).read_bytes() == before, "version éditée intacte après refus"


# ═════════════════════════════════════════════════════════════════════════
# 2. GET /holaf/images/full — la version éditée gagne (M12)
# ═════════════════════════════════════════════════════════════════════════

def test_full_serves_edited_bytes_then_original_after_delete(env):
    """M12 : /full sert edit/<base>_edited.png ; le DELETE ramène l'original."""
    name = env.make_png("sub/img.png", color=(255, 0, 0))
    original_bytes = (env.out_dir / name).read_bytes()
    edited = _png_bytes((0, 0, 255))

    # Sans version éditée → l'original, à l'octet près (non-régression).
    got = http(env, lambda c: _get_bytes(c, f"/holaf/images/full?path_canon={name}&mtime=1_0"))
    assert got[0] == 200 and got[1] == original_bytes, "sans édition : l'original est servi"

    status, _ = http(env, lambda c: _post_edition(c, name, edited, ".png"))
    assert status == 200

    got = http(env, lambda c: _get_bytes(c, f"/holaf/images/full?path_canon={name}&mtime=1_1"))
    assert got[0] == 200, got
    assert got[1] == edited, "M12 : /holaf/images/full doit servir les octets de _edited.png"
    assert got[2].get("Cache-Control", "").startswith("max-age"), "cache immutable conservé"
    assert got[2].get("Etag") or got[2].get("ETag"), "ETag de cache présent"

    status, body = http(env, lambda c: _delete_edition(c, name))
    assert status == 200, body
    got = http(env, lambda c: _get_bytes(c, f"/holaf/images/full?path_canon={name}&mtime=1_2"))
    assert got[1] == original_bytes, "après reset : l'original est de nouveau servi"


async def _get_bytes(client, path):
    resp = await client.get(path)
    try:
        return resp.status, await resp.read(), dict(resp.headers)
    finally:
        resp.release()


async def _delete_edition(client, path_canon):
    resp = await client.delete("/holaf/images/edition", json={"path_canon": path_canon})
    try:
        return resp.status, await resp.json()
    except Exception:
        return resp.status, {"raw": await resp.text()}


# ═════════════════════════════════════════════════════════════════════════
# 3. DELETE /holaf/images/edition — reset complet (M14)
# ═════════════════════════════════════════════════════════════════════════

def test_delete_edition_removes_both_files_and_resets_flags(env):
    """M14 : les DEUX fichiers disparaissent, has_edition=0, edit_rev+1."""
    name = env.make_png()
    project = json.dumps({"info": {}, "layers": []}).encode()
    status, _ = http(env, lambda c: _post_edition(c, name, _png_bytes((0, 0, 255)), ".png", project))
    assert status == 200
    assert env.edited_path(name).is_file() and env.project_path(name).is_file()

    status, body = http(env, lambda c: _delete_edition(c, name))
    assert status == 200, body
    assert body["has_edition"] == 0, body
    assert body["edit_rev"] == 2, body
    assert not env.edited_path(name).exists(), "M14 : edit/img_edited.png doit disparaître"
    assert not env.project_path(name).exists(), "M14 : edit/img_project.json doit disparaître"
    row = env.row(name)
    assert row["has_edition"] == 0, row
    assert row["edit_rev"] == 2, row
    assert row["thumbnail_priority_score"] == 2000, row
    thumb = env.thumb_path(name)
    assert thumb.is_file(), "la vignette est régénérée (retour à l'original)"
    r, g, b = _mean_rgb(thumb)
    assert r > 150 and b < 90, f"la vignette doit redevenir l'original (rouge) : {(r, g, b)}"

    # Rejouer le DELETE : plus rien à supprimer → 404 edition_absent.
    status, body = http(env, lambda c: _delete_edition(c, name))
    assert status == 404 and body["code"] == "edition_absent", body


# ═════════════════════════════════════════════════════════════════════════
# 4. GET /holaf/images/project
# ═════════════════════════════════════════════════════════════════════════

def test_project_route_serves_json_without_cache(env):
    name = env.make_png()
    # Absent → 404 project_absent (jamais un 200 vide).
    got = http(env, lambda c: _get_json(c, f"/holaf/images/project?path_canon={name}"))
    assert got[0] == 404 and got[1]["code"] == "project_absent", got

    doc = {"info": {"width": 16, "height": 16}, "layers": [{"id": 1, "name": "l"}]}
    status, _ = http(env, lambda c: _post_edition(
        c, name, _png_bytes((0, 0, 255)), ".png", json.dumps(doc).encode()))
    assert status == 200

    got = http(env, lambda c: _get_json(c, f"/holaf/images/project?path_canon={name}"))
    assert got[0] == 200, got
    assert got[1] == doc, "le projet à calques est servi tel quel"
    assert got[2].get("Cache-Control") == "no-store", "donnée utilisateur : jamais en cache"
    assert "application/json" in got[2].get("Content-Type", ""), got[2]

    # Traversée refusée (jamais de lecture hors du dossier output).
    got = http(env, lambda c: _get_json(c, "/holaf/images/project?path_canon=../evil.png"))
    assert got[0] == 403, got


async def _get_json(client, path):
    resp = await client.get(path)
    try:
        try:
            body = await resp.json()
        except Exception:
            body = {"raw": await resp.text()}
        return resp.status, body, dict(resp.headers)
    finally:
        resp.release()


# ═════════════════════════════════════════════════════════════════════════
# 5. Priorité « version éditée > .edt > original » (M11)
# ═════════════════════════════════════════════════════════════════════════

_EDT_BRIGHTNESS = {
    "v": 2,
    "controls": [{"id": "c_1", "type": "brightness",
                  "zones": {"all": 0.4, "shadows": 1, "midtones": 1, "highlights": 1}}],
}


def _write_edt(env, name="img.png"):
    edit_dir = env.out_dir / "edit"
    edit_dir.mkdir(parents=True, exist_ok=True)
    (edit_dir / (Path(name).stem + ".edt")).write_text(
        json.dumps(_EDT_BRIGHTNESS), encoding="utf-8")


def test_thumbnail_prefers_edited_file_over_edt(env):
    """M11 : avec .edt ET _edited.png, la vignette vient de la version éditée."""
    name = env.make_png("img.png", color=(255, 0, 0))
    _write_edt(env, name)                                     # assombrit (facteur 0.4)
    edited = env.edited_path(name)
    edited.parent.mkdir(parents=True, exist_ok=True)
    edited.write_bytes(_png_bytes((0, 0, 255)))               # version éditée = bleue

    thumb = env.tmp_path / "thumb_prio.jpg"
    env.logic._create_thumbnail_blocking(
        str(env.out_dir / name), str(thumb), None, _EDT_BRIGHTNESS)
    assert thumb.is_file(), "vignette produite"
    r, g, b = _mean_rgb(thumb)
    assert b > 150 and r < 90, (
        f"M11 : la version éditée doit gagner sur le .edt (attendu bleu, obtenu {(r, g, b)})"
    )


def test_thumbnail_keeps_edt_render_without_edited_file(env):
    """NON-RÉGRESSION : un média qui n'a qu'un .edt garde son rendu .edt."""
    name = env.make_png("img.png", color=(255, 0, 0))
    _write_edt(env, name)

    thumb = env.tmp_path / "thumb_edt.jpg"
    env.logic._create_thumbnail_blocking(
        str(env.out_dir / name), str(thumb), None, _EDT_BRIGHTNESS)
    assert thumb.is_file()
    r, g, b = _mean_rgb(thumb)
    assert 80 < r < 160 and g < 60 and b < 60, (
        f"le rendu .edt (rouge assombri) doit être conservé : {(r, g, b)}"
    )


def test_thumbnail_without_any_edition_is_the_original(env):
    name = env.make_png("img.png", color=(255, 0, 0))
    thumb = env.tmp_path / "thumb_plain.jpg"
    env.logic._create_thumbnail_blocking(str(env.out_dir / name), str(thumb), None, None)
    r, g, b = _mean_rgb(thumb)
    assert r > 150 and g < 60 and b < 60, f"image sans édition inchangée : {(r, g, b)}"


def test_export_prefers_edited_file_over_edt(env):
    """M11 (export) : l'export sort la version éditée, pas le rendu .edt."""
    name = env.make_png("img.png", color=(255, 0, 0))
    _write_edt(env, name)
    edited = env.edited_path(name)
    edited.parent.mkdir(parents=True, exist_ok=True)
    edited.write_bytes(_png_bytes((0, 0, 255)))

    response = env.export_png([name])
    assert response.status == 200, response.text
    out = env.exported_bytes(response)
    from PIL import ImageStat
    with Image.open(io.BytesIO(out)) as im:
        mean = tuple(ImageStat.Stat(im.convert("RGB")).mean)
    assert mean[2] > 150 and mean[0] < 90, (
        f"M11 : l'export doit venir de la version éditée : {mean}"
    )


def test_export_keeps_edt_render_without_edited_file(env):
    """NON-RÉGRESSION : export d'un média à .edt seul (chemin historique)."""
    name = env.make_png("img.png", color=(255, 0, 0))
    _write_edt(env, name)
    response = env.export_png([name])
    assert response.status == 200, response.text
    from PIL import ImageStat
    with Image.open(io.BytesIO(env.exported_bytes(response))) as im:
        mean = tuple(ImageStat.Stat(im.convert("RGB")).mean)
    assert 80 < mean[0] < 160 and mean[2] < 60, f"rendu .edt attendu : {mean}"


def test_worker_and_thumbnail_routes_guard_edt_with_edited_check():
    """Les autres sites appliquent la même priorité (garde de SOURCE)."""
    assert "logic.find_edited_edition_path(" in _WORKER_SRC, (
        "worker : la version éditée doit passer avant le chargement du .edt"
    )
    assert _THUMB_ROUTES_SRC.count("logic.find_edited_edition_path(") >= 2, (
        "thumbnail_routes : les DEUX sites (servi + regenerate) doivent tester la version éditée"
    )
    assert "logic.find_edited_edition_path(" in _EXPORT_SRC, (
        "export_routes : la version éditée doit primer sur le .edt"
    )
    # Le renderer unique du .edt n'a PAS été retiré (tests/test_edit_renderer_p1.py).
    assert "edit_renderer.render_edits_pil(" in _EXPORT_SRC


# ═════════════════════════════════════════════════════════════════════════
# 6. file_ops_routes : corbeille / restauration / suppression (M18)
# ═════════════════════════════════════════════════════════════════════════

def test_file_ops_carry_edition_files_through_trash_restore_and_delete(env):
    """M18 : _edited.png et _project.json suivent le média (aucun orphelin)."""
    name = env.make_png("img.png", color=(255, 0, 0))
    project = json.dumps({"info": {}, "layers": []}).encode()
    status, _ = http(env, lambda c: _post_edition(c, name, _png_bytes((0, 0, 255)), ".png", project))
    assert status == 200
    edited = env.edited_path(name)
    proj = env.project_path(name)
    assert edited.is_file() and proj.is_file()

    # 1) CORBEILLE
    resp = env.call(lambda: env.file_ops_routes.delete_images_route(
        _FakeRequest({"paths_canon": [name]})))
    body = json.loads(resp.text)
    assert resp.status == 200, body
    assert not edited.exists(), "M18 : la version éditée ne doit pas rester orpheline"
    assert not proj.exists(), "M18 : le projet à calques ne doit pas rester orphelin"
    trashed_edited = env.out_dir / "trashcan" / "img_edited.png"
    trashed_proj = env.out_dir / "trashcan" / "img_project.json"
    assert trashed_edited.is_file(), "la version éditée part dans la corbeille"
    assert trashed_proj.is_file(), "le projet part dans la corbeille"

    row = env.row("trashcan/img.png")
    assert row["is_trashed"] == 1, row

    # 2) RESTAURATION
    resp = env.call(lambda: env.file_ops_routes.restore_images_route(
        _FakeRequest({"paths_canon": ["trashcan/img.png"]})))
    body = json.loads(resp.text)
    assert resp.status == 200, body
    assert edited.is_file(), "la version éditée revient dans edit/ à la restauration"
    assert proj.is_file(), "le projet revient dans edit/ à la restauration"
    assert not trashed_edited.exists() and not trashed_proj.exists(), "aucun résidu en corbeille"

    # 3) SUPPRESSION DÉFINITIVE
    resp = env.call(lambda: env.file_ops_routes.delete_images_permanently_route(
        _FakeRequest({"paths_canon": [name]})))
    body = json.loads(resp.text)
    assert resp.status == 200, body
    assert not (env.out_dir / name).exists(), "média supprimé"
    assert not edited.exists(), "M18 : version éditée supprimée"
    assert not proj.exists(), "M18 : projet à supprimer supprimé"


# ═════════════════════════════════════════════════════════════════════════
# 7. Schéma : colonnes, index, migration idempotente, version inchangée
# ═════════════════════════════════════════════════════════════════════════

def test_schema_version_is_not_bumped(env):
    """Deux colonnes additives : PAS de bump de schéma, pas de migration par copie."""
    assert env.db.LATEST_SCHEMA_VERSION == 14, (
        "LATEST_SCHEMA_VERSION ne doit PAS être bumpé (migration par copie inutile)"
    )


def test_fresh_schema_declares_edition_columns_and_index(env):
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    env.db._create_fresh_schema(conn.cursor())
    conn.commit()
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(images)").fetchall()}
    assert "has_edition" in cols, "CREATE TABLE images doit déclarer has_edition"
    assert "edit_rev" in cols, "CREATE TABLE images doit déclarer edit_rev"
    indexes = {r["name"] for r in conn.execute("PRAGMA index_list(images)").fetchall()}
    assert "idx_images_has_edition" in indexes, "index idx_images_has_edition attendu"
    version = conn.execute("SELECT version FROM holaf_db_version").fetchone()[0]
    assert version == 14, f"holaf_db_version doit rester 14 : {version}"
    # Les valeurs par défaut sont neutres.
    conn.execute(
        "INSERT INTO images (filename, path_canon) VALUES ('a.png', 'a.png')"
    )
    row = conn.execute("SELECT has_edition, edit_rev FROM images").fetchone()
    assert (row["has_edition"], row["edit_rev"]) == (0, 0), "défauts 0/0 attendus"
    conn.close()


def test_ensure_edition_columns_is_idempotent(tmp_path):
    """Rejouée 2× sur une base ancienne : mêmes colonnes, aucune erreur."""
    modules = pack_modules()
    db = modules["holaf_database"]
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    # Table `images` d'AVANT la version éditée (ni has_edition ni edit_rev).
    conn.execute("""
        CREATE TABLE images (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            filename TEXT NOT NULL,
            path_canon TEXT NOT NULL UNIQUE,
            has_edit_file BOOLEAN DEFAULT 0,
            thumbnail_status INTEGER DEFAULT 0
        )
    """)
    conn.execute("INSERT INTO images (filename, path_canon) VALUES ('a.png', 'a.png')")
    conn.commit()

    db._ensure_image_edition_columns(conn.cursor())
    conn.commit()
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(images)").fetchall()}
    assert {"has_edition", "edit_rev"} <= cols, cols
    # Deuxième passe : idempotente (aucun « duplicate column name »).
    db._ensure_image_edition_columns(conn.cursor())
    conn.commit()
    cols2 = {r["name"] for r in conn.execute("PRAGMA table_info(images)").fetchall()}
    assert cols2 == cols, "migration non idempotente"
    row = conn.execute("SELECT has_edition, edit_rev FROM images WHERE path_canon='a.png'").fetchone()
    assert (row["has_edition"], row["edit_rev"]) == (0, 0), "défauts posés par l'ALTER TABLE"
    indexes = {r["name"] for r in conn.execute("PRAGMA index_list(images)").fetchall()}
    assert "idx_images_has_edition" in indexes, "l'index est créé par le filet idempotent"
    conn.close()
    # Le filet est bien appelé par init_database().
    assert "_ensure_image_edition_columns(cursor)" in _DB_SRC


# ═════════════════════════════════════════════════════════════════════════
# 8. Câblage : routes enregistrées, edit_routes.py intact
# ═════════════════════════════════════════════════════════════════════════

def test_edition_routes_registered_in_init():
    for needle in (
        '@routes.post("/holaf/images/edition")',
        '@routes.delete("/holaf/images/edition")',
        '@routes.get("/holaf/images/project")',
    ):
        assert needle in _PACK_INIT_SRC, f"route manquante dans __init__.py : {needle}"


def test_edition_routes_live_outside_edit_routes():
    """Les routes .edt historiques restent dans edit_routes.py (source épinglée)."""
    assert "/holaf/images/edition" not in _EDIT_ROUTES_SRC, (
        "les routes de la version éditée ne doivent PAS vivre dans edit_routes.py"
    )
    assert "logic.thumb_hash_for_path(safe_path)" in _EDIT_ROUTES_SRC, (
        "edit_routes.py doit garder la clé canonique (tests/test_thumbnail_invalidation.py)"
    )
    for stale in ("@routes.post(\"/holaf/images/save-edits\")",
                  "@routes.get(\"/holaf/images/load-edits\")",
                  "@routes.post(\"/holaf/images/delete-edits\")"):
        assert stale in _PACK_INIT_SRC, f"route .edt retirée par erreur : {stale}"


def test_list_images_route_returns_edition_fields():
    """`has_edition` / `edit_rev` sont projetés par POST /holaf/images/list."""
    start = _IMAGE_ROUTES_SRC.index("query_fields = ")
    line = _IMAGE_ROUTES_SRC[start:_IMAGE_ROUTES_SRC.index("\n", start)]
    assert "i.has_edition" in line, line
    assert "i.edit_rev" in line, line


def test_image_routes_full_uses_shared_priority_helper():
    """Le site /full passe par le helper partagé (même règle que vignette/export)."""
    assert "logic.resolve_media_source(original_abs_path)" in _IMAGE_ROUTES_SRC
    assert "resolve_media_source" in (PACK_DIR / "holaf_image_viewer_backend" / "logic.py").read_text(
        encoding="utf-8")

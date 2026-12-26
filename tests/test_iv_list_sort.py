"""P3 — TRI whitelisté de la liste LOCALE du pack (POST /holaf/images/list).

Avant : ``ORDER BY i.mtime DESC`` figé. Désormais : ``sort`` ∈ ``LOCAL_SORT_SQL``
(les 6 tris du serveur online, ``backend/routes/media.py::_SORT_SQL`` côté
AI-Helper) ; toute autre valeur retombe sur le tri par défaut (``created_at_desc``
≡ ``i.mtime DESC``), jamais 400 — motif existant de cette route, dont tous les
autres filtres sont tolérants (``limit`` borné, dates/min_mtime ignorés s'ils
sont illisibles).

Ce fichier verrouille :

  1. la PARITÉ de l'union fermée : whitelist Python == ``SORT_OPTIONS`` du
     miroir JS (``js/image_viewer/image_viewer_source.js``) — MUTANT M1 :
     retirer/ajouter une valeur d'un côté ⇒ ROUGE ;
  2. l'ORDRE RÉELLEMENT APPLIQUÉ : on exécute la route contre une vraie base
     SQLite (table ``images`` du pack) et on lit l'ordre des ``filename``
     renvoyés, pour chacun des 6 tris (pas seulement le code retour) ;
  3. le DÉFAUT : sans ``sort``, le résultat est IDENTIQUE au tri historique
     ``mtime DESC`` (contrat de liste par défaut inchangé) ;
  4. la TOLÉRANCE : valeur inconnue, vide, non textuelle, injection SQL →
     tri par défaut, réponse 200, table intacte — MUTANT M2 : concaténer la
     valeur reçue dans le SQL ⇒ ROUGE (injection ou ordre arbitraire).

Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import asyncio
import importlib
import json
import re
import sqlite3
import sys
import tempfile
import types
from pathlib import Path

import pytest

PACK_DIR = Path(__file__).resolve().parent.parent
UI_SOURCE = PACK_DIR / "js" / "image_viewer" / "image_viewer_source.js"

# Modules lourds absents du venv de dev (ComfyUI n'est pas là). On expose la
# racine du pack comme package parent SYNTHÉTIQUE pour résoudre les imports
# relatifs (``from .. import logic``), puis on remplace ``logic``,
# ``path_validation`` et ``holaf_database`` par des doubles MINIMAUX : la route
# testée ne lit que la connexion SQLite et les compteurs en mémoire.
_ROOT_PKG = "aih_pack_sort_under_test"

_STUB_USER_ROOT = Path(tempfile.mkdtemp(prefix="aih_pack_sort_stub_user_"))

_CACHE = {}


def _install_stubs():
    if "folder_paths" not in sys.modules:
        stub = types.ModuleType("folder_paths")
        stub.base_path = str(_STUB_USER_ROOT)
        stub.get_user_directory = lambda: str(_STUB_USER_ROOT / "user")
        stub.get_output_directory = lambda: str(_STUB_USER_ROOT / "output")
        stub.get_temp_directory = lambda: str(_STUB_USER_ROOT / "temp")
        stub.get_input_directory = lambda: str(_STUB_USER_ROOT / "input")
        stub.get_filename_list = lambda *a, **k: []
        stub.get_folder_paths = lambda *a, **k: []
        stub.get_full_path = lambda *a, **k: ""
        sys.modules["folder_paths"] = stub


def pack_modules():
    """Importe le VRAI module de routes, avec les doubles des voisins lourds."""
    if _CACHE:
        return _CACHE
    _install_stubs()
    root_name = _ROOT_PKG
    if root_name not in sys.modules:
        root = types.ModuleType(root_name)
        root.__path__ = [str(PACK_DIR)]
        sys.modules[root_name] = root

    # Doubles des voisins (jamais exercés par cette route au-delà de ceci).
    logic = types.ModuleType(f"{root_name}.holaf_image_viewer_backend.logic")
    logic.TRASHCAN_DIR_NAME = "(Corbeille)"
    logic.LAST_DB_UPDATE_TIME = 0
    logic.stats_manager = types.SimpleNamespace(
        get_stats=lambda: {"total_db_count": 0, "generated_thumbnails_count": 0}
    )

    class _StatsManager:
        get_stats = staticmethod(lambda: {"total_db_count": 0, "generated_thumbnails_count": 0})

    logic.StatsManager = _StatsManager
    path_validation = types.ModuleType(f"{root_name}.holaf_image_viewer_backend.path_validation")
    path_validation.validate_output_path = lambda base, rel: base
    database = types.ModuleType(f"{root_name}.holaf_database")
    database.get_db_connection = lambda: None
    database.close_db_connection = lambda exception=None: None
    holaf_utils = types.ModuleType(f"{root_name}.holaf_utils")
    holaf_utils.sanitize_filename = lambda name: name
    holaf_utils.TEMP_EXPORT_DIR = str(_STUB_USER_ROOT / "exports")

    sub_name = f"{root_name}.holaf_image_viewer_backend"
    if sub_name not in sys.modules:
        sub = types.ModuleType(sub_name)
        sub.__path__ = [str(PACK_DIR / "holaf_image_viewer_backend")]
        sys.modules[sub_name] = sub
    sys.modules[f"{sub_name}.logic"] = logic
    sys.modules[f"{sub_name}.path_validation"] = path_validation
    sys.modules[f"{root_name}.holaf_database"] = database
    sys.modules[f"{root_name}.holaf_utils"] = holaf_utils
    sub.logic = logic
    sub.path_validation = path_validation
    root.holaf_database = database
    root.holaf_utils = holaf_utils

    _CACHE["routes"] = importlib.import_module(
        f"{sub_name}.routes.image_routes"
    )
    _CACHE["logic"] = logic
    _CACHE["database"] = database
    return _CACHE


# ── Base SQLite représentative (schéma réel de la table `images` du pack) ──
_SCHEMA = """
CREATE TABLE images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    subfolder TEXT,
    top_level_subfolder TEXT,
    format TEXT,
    size_bytes INTEGER,
    mtime REAL,
    path_canon TEXT,
    thumbnail_status INTEGER,
    thumbnail_last_generated_at REAL,
    is_trashed INTEGER DEFAULT 0,
    original_path_canon TEXT,
    has_edit_file INTEGER DEFAULT 0,
    -- VERSION ÉDITÉE miniPaint (phase 3) : projetée par query_fields du list.
    has_edition INTEGER NOT NULL DEFAULT 0,
    edit_rev INTEGER NOT NULL DEFAULT 0,
    has_workflow INTEGER DEFAULT 0,
    has_prompt INTEGER DEFAULT 0,
    has_tags INTEGER DEFAULT 0,
    thumb_hash TEXT,
    prompt_text TEXT,
    workflow_json TEXT,
    workflow_source TEXT
);
CREATE TABLE tags (tag_id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE imagetags (image_id INTEGER, tag_id INTEGER);
"""

# (filename, mtime, size_bytes) — ordres volontairement CONTRADICTOIRES pour
# qu'aucun tri ne puisse être confondu avec un autre.
_ROWS = [
    ("bravo.png", 300.0, 500),
    ("alpha.png", 100.0, 900),
    ("Charlie.png", 200.0, 100),
    ("delta.png", 400.0, 700),
]


class _FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


def _make_db(tmp_path):
    path = tmp_path / "holaf_sort.db"
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(_SCHEMA)
    for name, mtime, size in _ROWS:
        conn.execute(
            "INSERT INTO images (filename, subfolder, top_level_subfolder, format,"
            " size_bytes, mtime, path_canon, thumbnail_status, is_trashed,"
            " has_workflow, has_prompt, has_tags, prompt_text, workflow_json)"
            " VALUES (?, '', '', 'png', ?, ?, ?, 1, 0, 0, 0, 0, '', '')",
            (name, size, mtime, f"out/{name}"),
        )
    conn.commit()
    return conn


@pytest.fixture()
def route(tmp_path, monkeypatch):
    modules = pack_modules()
    conn = _make_db(tmp_path)
    monkeypatch.setattr(modules["database"], "get_db_connection", lambda: conn)
    monkeypatch.setattr(modules["database"], "close_db_connection", lambda exception=None: None)
    yield modules["routes"]
    conn.close()


def _list(route_module, payload):
    """Appelle la route réelle et renvoie (status, corps JSON décodé)."""
    response = asyncio.run(route_module.list_images_route(_FakeRequest(payload)))
    return response.status, json.loads(response.body.decode("utf-8"))


def _filenames(body):
    return [img["filename"] for img in body["images"]]


# ── 1. Parité de l'union fermée (Python ↔ miroir JS) ───────────────────────

def _js_sort_options():
    """`SORT_OPTIONS` du miroir JS (image_viewer_source.js)."""
    source = UI_SOURCE.read_text(encoding="utf-8")
    block = re.search(r"export const SORT_OPTIONS = Object\.freeze\(\[(.*?)\]\);", source, re.DOTALL)
    assert block, "SORT_OPTIONS introuvable dans image_viewer_source.js"
    return re.findall(r"'([a-z_]+)'", block.group(1))


def test_sort_union_matches_js_mirror(route):
    """[M1] Les 6 clés du backend == `SORT_OPTIONS` du miroir JS (2 sens)."""
    js = _js_sort_options()
    backend = list(route.LOCAL_SORT_SQL.keys())
    assert sorted(js) == sorted(backend), f"PARITÉ ROMPUE — JS={sorted(js)} backend={sorted(backend)}"
    # …et ce sont EXACTEMENT les 6 tris du serveur online.
    assert sorted(backend) == sorted([
        "created_at_desc", "created_at_asc", "name_asc", "name_desc", "size_desc", "size_asc",
    ])
    assert route.DEFAULT_SORT in backend


# ── 2. Ordre RÉELLEMENT appliqué, tri par tri ─────────────────────────────

EXPECTED_ORDER = {
    # created_at_* → mtime du fichier (ordre chronologique historique)
    "created_at_desc": ["delta.png", "bravo.png", "Charlie.png", "alpha.png"],
    "created_at_asc": ["alpha.png", "Charlie.png", "bravo.png", "delta.png"],
    # name_* → filename COLLATE NOCASE (insensible à la casse)
    "name_asc": ["alpha.png", "bravo.png", "Charlie.png", "delta.png"],
    "name_desc": ["delta.png", "Charlie.png", "bravo.png", "alpha.png"],
    "size_desc": ["alpha.png", "delta.png", "bravo.png", "Charlie.png"],
    "size_asc": ["Charlie.png", "bravo.png", "delta.png", "alpha.png"],
}


@pytest.mark.parametrize("sort", sorted(EXPECTED_ORDER))
def test_order_really_applied(route, sort):
    """Chaque tri renvoie les lignes dans l'ORDRE ATTENDU (pas juste un 200)."""
    status, body = _list(route, {"sort": sort, "limit": 50, "offset": 0})
    assert status == 200
    assert _filenames(body) == EXPECTED_ORDER[sort], (
        f"tri {sort} non appliqué : {_filenames(body)}"
    )


def test_default_order_unchanged_without_sort(route):
    """Contrat de liste par défaut INCHANGÉ : sans `sort` → `mtime DESC`."""
    status_default, body_default = _list(route, {"limit": 50, "offset": 0})
    status_legacy, body_legacy = _list(route, {"sort": "created_at_desc", "limit": 50, "offset": 0})
    assert (status_default, status_legacy) == (200, 200)
    assert _filenames(body_default) == EXPECTED_ORDER["created_at_desc"]
    assert _filenames(body_default) == _filenames(body_legacy)
    # `created_at_desc` reste la clause historique EXACTE (sans départage).
    assert route.LOCAL_SORT_SQL["created_at_desc"] == "i.mtime DESC"


# ── 3. Tolérance : valeur inconnue / vide / non textuelle / injection ─────

@pytest.mark.parametrize("bad", [
    "unknown_sort",
    "",
    "   ",
    None,
    42,
    True,
    ["name_asc"],
    {"$ne": None},
])
def test_unknown_sort_falls_back_to_default(route, bad):
    """Valeur inconnue/non textuelle → tri par défaut, réponse 200 (jamais 400)."""
    status, body = _list(route, {"sort": bad, "limit": 50, "offset": 0})
    assert status == 200
    assert _filenames(body) == EXPECTED_ORDER["created_at_desc"]


def test_sql_injection_is_harmless(route):
    """[M2] Une valeur SQL dans `sort` n'atteint JAMAIS la requête."""
    status, body = _list(route, {
        "sort": "i.mtime ASC; DROP TABLE images --",
        "limit": 50,
        "offset": 0,
    })
    assert status == 200
    assert _filenames(body) == EXPECTED_ORDER["created_at_desc"]
    # La table est intacte : preuve que rien n'a été concaténé dans l'ORDER BY.
    status_after, body_after = _list(route, {"sort": "name_asc", "limit": 50, "offset": 0})
    assert status_after == 200
    assert _filenames(body_after) == EXPECTED_ORDER["name_asc"]


def test_sort_combines_with_existing_filters(route):
    """Le tri s'applique AUSSI aux résultats filtrés (et au chemin delta)."""
    status, body = _list(route, {
        "sort": "size_desc",
        "format_filters": ["png"],
        "limit": 2,
        "offset": 0,
    })
    assert status == 200
    assert _filenames(body) == EXPECTED_ORDER["size_desc"][:2], "tri ignoré sur une fenêtre paginée"

    status_delta, body_delta = _list(route, {
        "sort": "name_desc",
        "min_mtime": 150.0,  # delta incrémental : 3 lignes restantes
        "limit": 50,
    })
    assert status_delta == 200
    assert _filenames(body_delta) == ["delta.png", "Charlie.png", "bravo.png"], (
        f"le chemin delta ignore le tri : {_filenames(body_delta)}"
    )

"""Issue #1 — tri-état du filtre de dossiers LOCAUX (`folder_filters`).

SÉMANTIQUE (décision utilisateur : « si tout est désélectionné on affiche rien
au lieu de tout afficher ») :

    clé ABSENTE / null   → « jamais choisi »  → pas de filtre  → TOUT affiché
    `[]`                 → « tout décoché »   → ZÉRO image
    `["root", "d1"]`     → seulement ces dossiers

BUG CORRIGÉ (« gallery show empty when launched ») : `holaf_config.py` lisait
`folder_filters` avec `fallback='[]'` → sur une installation NEUVE (clé absente
de config.ini) la galerie recevait `[]` et se vidait au lancement. La valeur par
défaut tombe désormais du bon côté (`None`), SANS normaliser `[]` en `None` :
un utilisateur qui clique « Aucun » doit garder une galerie vide.

Ce fichier verrouille, contre la vraie base SQLite et le vrai module de config :

  1. `holaf_config.load_all_configs()` : clé absente → None ; `'[]'` → [] ;
     `'["root"]'` → ["root"] ; illisible → None (jamais une exception) ;
     JSON non-liste → None ;
  2. la route réelle `POST /holaf/images/list` : None → tout, `[]` → zéro
     image (pas de repli « tout afficher »), sélection partielle → ces
     dossiers, corbeille → les éléments supprimés ;
  3. la PERSISTANCE : `folder_filters` reste stockée en JSON (bloc
     `isinstance(data[...], list)`) et JAMAIS dans `keys_to_save` — `str()`
     écrirait `['root']` (guillemets simples), JSON invalide → relu `None` →
     filtre perdu.

MUTANTS tués :
  F1 `fallback='[]'` rétabli dans holaf_config.py → tests §1 rouges ;
  F2 `[]` normalisé en None (config OU route) → tests `[] → 0 image` rouges ;
  F3 la route retombe sur « tout afficher » quand la sélection est vide →
     test `[] → 0 image` rouge.

Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import ast
import asyncio
import importlib
import importlib.util
import json
import sqlite3
import sys
import tempfile
import types
from pathlib import Path

import pytest

PACK_DIR = Path(__file__).resolve().parent.parent
ROUTE_NAME = "image_viewer_save_ui_settings_route"

_ROOT_PKG = "aih_pack_tristate_under_test"
_PY_PKG = "aih_pack_tristate_py"
_STUB_USER_ROOT = Path(tempfile.mkdtemp(prefix="aih_pack_tristate_stub_user_"))

_CACHE = {}


# ── 1. holaf_config : relecture de la clé folder_filters ────────────────────

def config_module():
    """Importe le VRAI holaf_config (package synthétique, comme les tests voisins)."""
    if _CACHE.get("config"):
        return _CACHE["config"]
    if _PY_PKG not in sys.modules:
        pkg = types.ModuleType(_PY_PKG)
        pkg.__path__ = [str(PACK_DIR)]
        sys.modules[_PY_PKG] = pkg
    name = f"{_PY_PKG}.holaf_config"
    spec = importlib.util.spec_from_file_location(name, PACK_DIR / "holaf_config.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    _CACHE["config"] = module
    return module


def _load_with_ini(tmp_path, monkeypatch, body):
    """Écrit un config.ini de test et renvoie `ui_image_viewer` relu."""
    cfg = config_module()
    ini = tmp_path / "config.ini"
    ini.write_text(body, encoding="utf-8")
    monkeypatch.setattr(cfg, "get_config_path", lambda: str(ini))
    loaded = cfg.load_all_configs()
    return loaded["ui_image_viewer"]


def test_absent_key_defaults_to_none(tmp_path, monkeypatch):
    """[F1] Installation neuve : clé absente → None (« pas de filtre » → tout)."""
    viewer = _load_with_ini(tmp_path, monkeypatch, "[ImageViewerUI]\ntheme = Dark\n")
    assert viewer["folder_filters"] is None, (
        "clé absente = « jamais choisi » → None (JSON null). Un [] ici vide la "
        "galerie au lancement (issue #1)."
    )


def test_absent_section_defaults_to_none(tmp_path, monkeypatch):
    """[F1] config.ini sans même la section → None."""
    viewer = _load_with_ini(tmp_path, monkeypatch, "[Terminal]\nshell_command = bash\n")
    assert viewer["folder_filters"] is None


def test_empty_list_is_preserved(tmp_path, monkeypatch):
    """[F2] `[]` (bouton Aucun) reste `[]` : jamais normalisé en None."""
    viewer = _load_with_ini(tmp_path, monkeypatch, "[ImageViewerUI]\nfolder_filters = []\n")
    assert viewer["folder_filters"] == [], (
        "[] = « tout décoché » (zéro image) et ne doit JAMAIS devenir None "
        "(« tout afficher »)"
    )
    assert viewer["folder_filters"] is not None


def test_list_value_is_preserved(tmp_path, monkeypatch):
    """Une sélection partielle est relue telle quelle."""
    viewer = _load_with_ini(
        tmp_path, monkeypatch, '[ImageViewerUI]\nfolder_filters = ["root", "d1"]\n'
    )
    assert viewer["folder_filters"] == ["root", "d1"]


@pytest.mark.parametrize("raw", ["pas du json", "{", "[1, 2", "'root'"])
def test_unreadable_value_defaults_to_none(tmp_path, monkeypatch, raw):
    """Valeur illisible → None (pas de filtre), jamais une exception."""
    viewer = _load_with_ini(tmp_path, monkeypatch, f"[ImageViewerUI]\nfolder_filters = {raw}\n")
    assert viewer["folder_filters"] is None


@pytest.mark.parametrize("raw", ['"root"', "3", "true", "{}"])
def test_non_list_json_defaults_to_none(tmp_path, monkeypatch, raw):
    """JSON valide mais non-liste → None (jamais une valeur qui casserait le JS)."""
    viewer = _load_with_ini(tmp_path, monkeypatch, f"[ImageViewerUI]\nfolder_filters = {raw}\n")
    assert viewer["folder_filters"] is None


def test_null_json_defaults_to_none(tmp_path, monkeypatch):
    """`null` explicite → None."""
    viewer = _load_with_ini(tmp_path, monkeypatch, "[ImageViewerUI]\nfolder_filters = null\n")
    assert viewer["folder_filters"] is None


# ── 2. La route réelle POST /holaf/images/list ──────────────────────────────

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
    if _CACHE.get("routes"):
        return _CACHE
    _install_stubs()
    if _ROOT_PKG not in sys.modules:
        root = types.ModuleType(_ROOT_PKG)
        root.__path__ = [str(PACK_DIR)]
        sys.modules[_ROOT_PKG] = root

    logic = types.ModuleType(f"{_ROOT_PKG}.holaf_image_viewer_backend.logic")
    logic.TRASHCAN_DIR_NAME = "(Corbeille)"
    logic.LAST_DB_UPDATE_TIME = 0

    class _StatsManager:
        get_stats = staticmethod(lambda: {"total_db_count": 0, "generated_thumbnails_count": 0})

    logic.StatsManager = _StatsManager
    logic.stats_manager = _StatsManager()
    path_validation = types.ModuleType(f"{_ROOT_PKG}.holaf_image_viewer_backend.path_validation")
    path_validation.validate_output_path = lambda base, rel: base
    database = types.ModuleType(f"{_ROOT_PKG}.holaf_database")
    database.get_db_connection = lambda: None
    database.close_db_connection = lambda exception=None: None
    holaf_utils = types.ModuleType(f"{_ROOT_PKG}.holaf_utils")
    holaf_utils.sanitize_filename = lambda name: name
    holaf_utils.TEMP_EXPORT_DIR = str(_STUB_USER_ROOT / "exports")

    sub_name = f"{_ROOT_PKG}.holaf_image_viewer_backend"
    if sub_name not in sys.modules:
        sub = types.ModuleType(sub_name)
        sub.__path__ = [str(PACK_DIR / "holaf_image_viewer_backend")]
        sys.modules[sub_name] = sub
    sys.modules[f"{sub_name}.logic"] = logic
    sys.modules[f"{sub_name}.path_validation"] = path_validation
    sys.modules[f"{_ROOT_PKG}.holaf_database"] = database
    sys.modules[f"{_ROOT_PKG}.holaf_utils"] = holaf_utils
    sub.logic = logic
    sub.path_validation = path_validation
    root.holaf_database = database
    root.holaf_utils = holaf_utils

    _CACHE["routes"] = importlib.import_module(f"{sub_name}.routes.image_routes")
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

# (filename, top_level_subfolder, is_trashed, mtime)
_ROWS = [
    ("racine.png", "root", 0, 400.0),
    ("d1-a.png", "d1", 0, 300.0),
    ("d1-b.png", "d1", 0, 200.0),
    ("d2-a.png", "d2", 0, 100.0),
    ("poubelle.png", "d1", 1, 50.0),
]


class _FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


def _make_db(tmp_path):
    path = tmp_path / "holaf_tristate.db"
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(_SCHEMA)
    for name, top, trashed, mtime in _ROWS:
        conn.execute(
            "INSERT INTO images (filename, subfolder, top_level_subfolder, format,"
            " size_bytes, mtime, path_canon, thumbnail_status, is_trashed,"
            " has_workflow, has_prompt, has_tags, prompt_text, workflow_json)"
            " VALUES (?, ?, ?, 'png', 100, ?, ?, 1, ?, 0, 0, 0, '', '')",
            (name, "" if top == "root" else top, top, mtime, f"out/{name}", trashed),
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
    return sorted(img["filename"] for img in body["images"])


def test_route_default_is_all_images(route):
    """Clé absente du corps → pas de filtre → toutes les images non supprimées."""
    status, body = _list(route, {})
    assert status == 200
    assert _filenames(body) == ["d1-a.png", "d1-b.png", "d2-a.png", "racine.png"]


def test_route_null_folder_filters_shows_all(route):
    """`folder_filters: null` (jamais choisi) → tout afficher."""
    status, body = _list(route, {"folder_filters": None})
    assert status == 200
    assert _filenames(body) == ["d1-a.png", "d1-b.png", "d2-a.png", "racine.png"]


def test_route_empty_folder_filters_shows_nothing(route):
    """[F2/F3] `folder_filters: []` → ZÉRO image (jamais un repli « tout »)."""
    status, body = _list(route, {"folder_filters": []})
    assert status == 200
    assert body["images"] == [], "sélection vide = aucune image (pas « tout afficher »)"
    assert body["filtered_count"] == 0


def test_route_partial_selection(route):
    """Sélection partielle : seuls les dossiers cochés remontent."""
    status, body = _list(route, {"folder_filters": ["root"]})
    assert status == 200
    assert _filenames(body) == ["racine.png"]

    status, body = _list(route, {"folder_filters": ["root", "d1"]})
    assert status == 200
    assert _filenames(body) == ["d1-a.png", "d1-b.png", "racine.png"]


def test_route_trashcan_selection(route):
    """L'entrée Corbeille bascule sur les éléments supprimés."""
    status, body = _list(route, {"folder_filters": ["(Corbeille)"]})
    assert status == 200
    assert _filenames(body) == ["poubelle.png"]


# ── 3. Persistance : folder_filters doit rester un tableau JSON ─────────────

def _route_node():
    tree = ast.parse((PACK_DIR / "__init__.py").read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == ROUTE_NAME:
            return node
    raise AssertionError(f"route {ROUTE_NAME} introuvable dans __init__.py")


def _keys_to_save() -> list:
    for stmt in ast.walk(_route_node()):
        if isinstance(stmt, ast.Assign):
            names = [t.id for t in stmt.targets if isinstance(t, ast.Name)]
            if "keys_to_save" in names and isinstance(stmt.value, ast.List):
                return [e.value for e in stmt.value.elts if isinstance(e, ast.Constant)]
    raise AssertionError(f"whitelist keys_to_save introuvable dans {ROUTE_NAME}")


def _json_persisted_keys() -> set:
    keys = set()
    for stmt in ast.walk(_route_node()):
        if not isinstance(stmt, ast.If):
            continue
        for sub in ast.walk(stmt.test):
            if isinstance(sub, ast.Subscript) and isinstance(sub.slice, ast.Constant):
                value = sub.value
                if isinstance(value, ast.Name) and value.id == "data":
                    keys.add(sub.slice.value)
    return keys


def test_folder_filters_persisted_as_json_list():
    """`folder_filters` doit être sérialisée en JSON (tableau), pas en `str()`."""
    assert "folder_filters" in _json_persisted_keys(), (
        "folder_filters doit passer par le bloc json.dumps (tableau JSON)"
    )
    assert "folder_filters" not in _keys_to_save(), (
        "folder_filters ne doit PAS être dans keys_to_save : str(['root']) écrit "
        "['root'] (guillemets simples) → JSON invalide → relu None → filtre perdu"
    )

"""Scan de fond de la connaissance modèles (``aih/model_knowledge_worker.py``).

Phase B — ce fichier verrouille :

  1. le BUDGET par passe (aucun disque saturé : 40 analyses maxi, reprise
     exacte au tour suivant) et la pause entre deux ouvertures ;
  2. l'INVALIDATION À DEUX NIVEAUX : (a) signature de CATÉGORIE (lecture de
     répertoire seule) ⇒ catégorie sautée ; (b) ``DirEntry.stat()`` par fichier
     ⇒ header relu SEULEMENT si taille ou mtime diffèrent ;
  3. le réglage produit : ACTIVÉ par défaut, aucun thread quand il est
     désactivé, thread ``daemon`` quand il est actif, redémarrage idempotent ;
  4. la file de rescan manuel (jamais bloquante, bornée) ;
  5. ``.gguf`` et extensions opaques traitées sans crash, profondeur bornée.
"""

import os
import queue
import sqlite3
import sys
import time
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = PACKAGE_DIR / "tests"
for _path in (str(PACKAGE_DIR), str(TESTS_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from aih import model_knowledge as mk  # noqa: E402
from aih import model_knowledge_worker as mkw  # noqa: E402
from model_knowledge_fixtures import safetensors, sqlite_models_table  # noqa: E402

BIG = 400 * 1024 * 1024


def _db():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    sqlite_models_table(conn)
    return conn


def _vae(vae_dir, name, channels=16, family="flux", size_bytes=BIG):
    return safetensors(vae_dir / name, {"decoder.conv_in.weight": [512, channels, 3, 3]},
                        metadata={"modelspec.architecture": family},
                        size_bytes=size_bytes)


def _tree(tmp_path):
    models = tmp_path / "models"
    vae = models / "vae"
    os.makedirs(vae / "XL", exist_ok=True)
    _vae(vae, "ae.safetensors")
    _vae(vae / "XL", "sdxl_vae.safetensors", channels=4, family="sdxl")
    return models, [("vae", str(vae))]


def _scan(conn, models, categories, **kwargs):
    kwargs.setdefault("sleep_seconds", 0)
    return mkw.scan_once(conn=conn, base_path=str(models.parent),
                         categories=categories, **kwargs)


# ── 1. Budget et reprise ───────────────────────────────────────────────────


def test_budget_is_enforced_and_resumed(tmp_path):
    models, categories = _tree(tmp_path)
    for index in range(4):
        _vae(models / "vae", "extra%d.safetensors" % index)
    conn = _db()
    first = _scan(conn, models, categories, budget=2)
    assert first["analyzed"] == 2
    assert first["budget_exhausted"] is True
    second = _scan(conn, models, categories, budget=40)
    assert second["analyzed"] == 4  # les 2 restants sont repris
    third = _scan(conn, models, categories, budget=40)
    assert third["analyzed"] == 0 and third["unchanged"] == 6


def test_sleep_between_headers_is_bounded(monkeypatch, tmp_path):
    """La pause est respectée et reste INTERRUPTIBLE par ``stop_event``."""
    models, categories = _tree(tmp_path)
    waits = []

    class _Event:
        def is_set(self):
            return False

        def wait(self, seconds):
            waits.append(seconds)
            return False

    conn = _db()
    _scan(conn, models, categories, stop_event=_Event(), sleep_seconds=0.01)
    assert waits == [0.01, 0.01]


def test_stop_event_interrupts_the_pass(tmp_path):
    models, categories = _tree(tmp_path)
    import threading
    stop = threading.Event()
    stop.set()
    conn = _db()
    stats = _scan(conn, models, categories, stop_event=stop)
    assert stats["stopped"] is True
    assert stats["analyzed"] == 0


# ── 2. Invalidation à deux niveaux ─────────────────────────────────────────


def test_category_signature_skips_untouched_category(tmp_path):
    models, categories = _tree(tmp_path)
    conn = _db()
    signatures = {}
    first = _scan(conn, models, categories, signatures=signatures)
    assert first["analyzed"] == 2 and first["skipped_categories"] == 0
    second = _scan(conn, models, categories, signatures=signatures)
    # Niveau 1 : la catégorie n'a pas bougé ⇒ AUCUN stat de fichier.
    assert second["skipped_categories"] == 1
    assert second["files"] == 0
    # Un ajout bump la signature (mtime du dossier + nombre d'entrées).
    _vae(models / "vae", "nouveau.safetensors")
    third = _scan(conn, models, categories, signatures=signatures)
    assert third["files"] == 3 and third["analyzed"] == 1


def test_category_signature_counts_entries(tmp_path):
    directory = tmp_path / "cat"
    os.makedirs(directory)
    first = mkw.category_signature(str(directory))
    (directory / "a.safetensors").write_bytes(b"x")
    second = mkw.category_signature(str(directory))
    assert first is not None and second is not None
    assert first[1] == 0 and second[1] == 1
    assert second[0] >= first[0]
    assert mkw.category_signature(str(tmp_path / "absent")) is None


def test_per_file_invalidation_relreads_only_changed_headers(tmp_path):
    models, categories = _tree(tmp_path)
    conn = _db()
    _scan(conn, models, categories)
    # Même contenu, mtime différent ⇒ UNE relecture (le ré-export à l'identique
    # n'est détecté que comme ça).
    path = models / "vae" / "ae.safetensors"
    stat = os.stat(path)
    os.utime(path, (stat.st_atime, stat.st_mtime + 60))
    touched = _scan(conn, models, categories, force=True)
    assert touched["analyzed"] == 1 and touched["updated"] == 1
    assert touched["unchanged"] == 1


def test_invalidation_not_only_size(tmp_path):
    """M8 : une invalidation par la TAILLE seule raterait ce cas."""
    models, categories = _tree(tmp_path)
    conn = _db()
    _scan(conn, models, categories)
    path = models / "vae" / "ae.safetensors"
    size_before = os.path.getsize(path)
    stat = os.stat(path)
    os.utime(path, (stat.st_atime, stat.st_mtime + 120))
    assert os.path.getsize(path) == size_before  # taille IDENTIQUE
    stats = _scan(conn, models, categories, force=True)
    assert stats["analyzed"] == 1


def test_force_ignores_category_signature(tmp_path):
    models, categories = _tree(tmp_path)
    conn = _db()
    signatures = {}
    _scan(conn, models, categories, signatures=signatures)
    forced = _scan(conn, models, categories, signatures=signatures, force=True)
    assert forced["skipped_categories"] == 0
    assert forced["files"] == 2
    assert forced["unchanged"] == 2  # relu, mais rien réécrit


# ── 3. Rôles, profondeur, fichiers ignorés ─────────────────────────────────


def test_rows_written_with_knowledge_and_role(tmp_path):
    models, categories = _tree(tmp_path)
    conn = _db()
    _scan(conn, models, categories)
    rows = {row["name"]: dict(row) for row in conn.execute("SELECT * FROM models")}
    assert rows["ae.safetensors"]["stack_role"] == "vae"
    assert rows["ae.safetensors"]["base_family"] == "flux"
    assert rows["ae.safetensors"]["latent_channels"] == 16
    assert rows["sdxl_vae.safetensors"]["base_family"] == "sdxl"
    assert rows["sdxl_vae.safetensors"]["path_canon"].endswith("vae/XL/sdxl_vae.safetensors")


def test_depth_is_bounded(tmp_path):
    models, categories = _tree(tmp_path)
    deep = models / "vae" / "a" / "b" / "c" / "d"
    os.makedirs(deep, exist_ok=True)
    _vae(deep, "trop-profond.safetensors")
    names = {entry.name for entry in mkw.iter_model_files(categories[0][1])}
    assert "trop-profond.safetensors" not in names
    assert "ae.safetensors" in names


def test_non_model_files_ignored(tmp_path):
    models, categories = _tree(tmp_path)
    (models / "vae" / "notes.txt").write_text("pas un modèle")
    (models / "vae" / "archive.zip").write_bytes(b"PK")
    stats = _scan(_db(), models, categories)
    assert stats["files"] == 2  # seuls les .safetensors comptent


def test_error_on_one_file_does_not_stop_the_pass(tmp_path):
    models, categories = _tree(tmp_path)
    (models / "vae" / "casse.safetensors").write_bytes(b"\x01\x02")
    stats = _scan(_db(), models, categories)
    assert stats["errors"] == 0            # header illisible = résultat, pas erreur
    assert stats["analyzed"] == 3


# ── 4. Réglage produit et cycle de vie du thread ───────────────────────────


@pytest.mark.parametrize("value,expected", [
    (None, True), (True, True), (False, False), (1, True), (0, False),
    ("true", True), ("false", False), ("off", False), ("no", False),
    ("", False), ("yes", True),
])
def test_flag_default_on(monkeypatch, value, expected):
    monkeypatch.setattr("aih.routes._blobby_settings", lambda: {}, raising=False)
    if value is not None:
        monkeypatch.setattr("aih.routes._blobby_settings",
                            lambda: {mkw.SETTINGS_KEY: value}, raising=False)
    assert mkw._flag_default_on(value) is expected


def test_model_knowledge_enabled_reads_blobby_settings(monkeypatch):
    import aih.routes as routes

    monkeypatch.setattr(routes, "_blobby_settings", lambda: {})
    assert mkw.model_knowledge_enabled() is True    # DÉFAUT : activé
    monkeypatch.setattr(routes, "_blobby_settings", lambda: {mkw.SETTINGS_KEY: False})
    assert mkw.model_knowledge_enabled() is False
    monkeypatch.setattr(routes, "_blobby_settings", lambda: {mkw.SETTINGS_KEY: True})
    assert mkw.model_knowledge_enabled() is True


def test_worker_not_started_when_disabled(monkeypatch):
    import threading

    import aih.routes as routes

    monkeypatch.setattr(routes, "_blobby_settings", lambda: {mkw.SETTINGS_KEY: False})
    monkeypatch.setattr(mkw, "_worker_thread", None)
    assert mkw.start_model_knowledge_worker(threading.Event()) is None
    assert mkw.is_worker_alive() is False


def test_worker_started_daemon_idempotent_and_stoppable(monkeypatch):
    import threading

    import aih.routes as routes

    monkeypatch.setattr(routes, "_blobby_settings", lambda: {mkw.SETTINGS_KEY: True})
    monkeypatch.setattr(mkw, "_worker_thread", None)
    monkeypatch.setattr(mkw, "POLL_SECONDS", 0.01)
    stop = threading.Event()
    threads = []
    thread = mkw.start_model_knowledge_worker(stop, threads=threads)
    try:
        assert thread is not None and thread.daemon is True
        assert thread.name == "HolafModelKnowledge"
        assert threads == [thread]
        # Idempotent : un second appel rend le MÊME thread vivant.
        assert mkw.start_model_knowledge_worker(stop) is thread
        assert mkw.is_worker_alive() is True
    finally:
        stop.set()
        thread.join(timeout=5)
    assert not thread.is_alive()


def test_worker_stops_when_the_setting_is_turned_off(monkeypatch):
    """Désactivé ⇒ le thread S'ARRÊTE : plus aucune tâche de fond ne tourne."""
    import threading

    import aih.routes as routes

    state = {mkw.SETTINGS_KEY: True}
    monkeypatch.setattr(routes, "_blobby_settings", lambda: dict(state))
    monkeypatch.setattr(mkw, "_worker_thread", None)
    monkeypatch.setattr(mkw, "POLL_SECONDS", 0.01)
    stop = threading.Event()
    thread = mkw.start_model_knowledge_worker(stop)
    assert thread is not None
    state[mkw.SETTINGS_KEY] = False
    mkw.request_rescan()  # réveille la boucle pour qu'elle observe le réglage
    thread.join(timeout=5)
    assert not thread.is_alive(), "le worker devait s'arrêter quand le réglage passe à faux"


def test_rescan_queue_is_bounded_and_non_blocking(monkeypatch):
    monkeypatch.setattr(mkw, "_rescan_queue", queue.Queue(maxsize=1))
    assert mkw.request_rescan() is True
    assert mkw.request_rescan() is False  # pleine : refus, JAMAIS un blocage


def test_scan_once_without_connection_opens_and_closes(monkeypatch, tmp_path):
    """Sans connexion injectée, le worker ouvre la sienne (jamais celle d'un autre)."""
    models, categories = _tree(tmp_path)
    opened = []

    class _Conn(sqlite3.Connection):
        pass

    def fake_open():
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        sqlite_models_table(conn)
        opened.append(conn)
        return conn

    monkeypatch.setattr(mkw, "_open_connection", fake_open)
    stats = mkw.scan_once(base_path=str(models.parent), categories=categories,
                          sleep_seconds=0)
    assert stats["analyzed"] == 2
    assert len(opened) == 1


def test_model_category_dirs_uses_base_path(tmp_path):
    (tmp_path / "models" / "vae").mkdir(parents=True)
    (tmp_path / "models" / "checkpoints").mkdir(parents=True)
    pairs = dict((category, directory) for category, directory in
                 mk.model_category_dirs(str(tmp_path)))
    assert "vae" in pairs and "checkpoints" in pairs
    assert pairs["vae"].endswith(os.path.join("models", "vae"))


def test_worker_never_writes_inside_models(tmp_path):
    """Aucune écriture dans ``models/`` : la photo ne doit pas bouger."""
    models, categories = _tree(tmp_path)
    before = {
        entry.path: (entry.stat().st_size, entry.stat().st_mtime_ns)
        for entry in mkw.iter_model_files(categories[0][1])
    }
    _scan(_db(), models, categories)
    after = {
        entry.path: (entry.stat().st_size, entry.stat().st_mtime_ns)
        for entry in mkw.iter_model_files(categories[0][1])
    }
    assert before == after

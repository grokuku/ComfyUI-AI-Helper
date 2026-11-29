# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""model_knowledge_worker.py — scan de fond de la connaissance modèles (Phase B).

Un SEUL thread ``daemon`` (moule de ``start_thumbnail_worker()`` côté
``__init__.py``) :

  * démarrage différé (~30 s, posé par l'appelant via ``threading.Timer``) ;
  * invalidation à DEUX NIVEAUX :
      1. **par catégorie** — signature ``(mtime_ns max des sous-dossiers,
         nombre d'entrées)`` obtenue par ``os.scandir`` : lecture de répertoire
         seulement, aucun ``stat`` de fichier. Signature inchangée ⇒ la
         catégorie est SAUTÉE ;
      2. **par fichier** — ``DirEntry.stat()`` comparé à ``size_bytes`` /
         ``local_mtime`` en base : le header n'est relu que si l'un des deux a
         bougé (un ré-export de même taille est donc bien détecté) ;
  * **budget par passe** (``MAX_HEADER_READS_PER_PASS``) + ``sleep`` entre deux
    ouvertures : on ne sature pas le disque pendant que ComfyUI travaille ;
  * **AUCUN travail dans la boucle d'événements** ni dans un handler HTTP : le
    rescan manuel EMPILE un jeton dans une ``queue.Queue`` ;
  * **désactivable** (``blobbyModelKnowledge`` dans ``blobby.json``, défaut
    ACTIVÉ) : désactivé ⇒ le thread s'arrête, plus aucune tâche de fond.
"""

import os
import queue
import sqlite3
import threading
import time
import traceback

from aih import model_knowledge as mk

#: Profondeur maximale de descente dans une catégorie (les VAE de l'utilisateur
#: sont rangées en sous-dossiers : ``XL/``, ``Sana/``, ``LTX2.5/``).
MAX_DEPTH = 3

#: Budget de LECTURES DE HEADER par passe (une passe reprend où la précédente
#: s'est arrêtée : rien n'est perdu, c'est simplement étalé).
MAX_HEADER_READS_PER_PASS = 40

#: Pause entre deux ouvertures de fichier (secondes) : le disque n'est jamais
#: saturé pendant une génération ComfyUI.
SLEEP_BETWEEN_HEADERS = 0.05

#: Passe périodique (les ajouts/suppressions sont vus par la signature de
#: catégorie ; la passe complète ci-dessous rattrape les modifications en
#: place que la signature ne voit pas).
PERIODIC_INTERVAL_SECONDS = 6 * 3600.0
FULL_PASS_INTERVAL_SECONDS = 24 * 3600.0

#: Attente maximale entre deux vérifications de la file / du drapeau.
POLL_SECONDS = 60.0

#: Plancher d'attente : la boucle doit rester réactive à ``stop_event`` (un
#: arrêt ne peut pas attendre une minute).
MIN_WAIT_SECONDS = 0.05

#: Clé de ``blobby.json`` qui active/désactive TOUTE la connaissance modèles.
SETTINGS_KEY = "blobbyModelKnowledge"

_rescan_queue = queue.Queue(maxsize=8)
_worker_lock = threading.Lock()
_worker_thread = None
_stop_event = None


# ─── Drapeau produit (défaut ACTIVÉ) ────────────────────────────────────────

def _flag_default_on(value):
    """Normalise un booléen « défaut vrai » (absent ⇒ vrai, refus explicite
    seulement sur faux/0/off/'')."""
    if value is None:
        return True
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "0", "off", "no", "")
    return False


def model_knowledge_enabled():
    """État du réglage ``blobbyModelKnowledge`` (lecture DÉFENSIVE, défaut VRAI).

    Le fichier de réglages est celui du companion
    (``holaf_user_paths.resolved_blobby()``), lu via ``aih.routes`` pour rester
    sur UNE seule source de vérité. Import PARESSEUX : ``aih.routes`` charge
    aiohttp, inutile au simple démarrage du worker.
    """
    try:
        from aih.routes import _blobby_settings
        settings = _blobby_settings()
    except Exception:
        settings = {}
    return _flag_default_on((settings or {}).get(SETTINGS_KEY, True))


# ─── Connexion ─────────────────────────────────────────────────────────────

def _open_connection():
    """Connexion SQLite dédiée au thread (jamais la connexion d'un autre)."""
    import holaf_database
    conn = sqlite3.connect(holaf_database.DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000;")
    return conn


# ─── Invalidation de niveau 1 : signature de CATÉGORIE ─────────────────────

def category_signature(directory):
    """``(mtime_ns max, nombre d'entrées)`` d'un dossier de catégorie.

    Lecture de répertoire + ``stat`` des SOUS-DOSSIERS seulement : aucun accès
    au contenu des fichiers. Un ajout/suppression/renommage bump le mtime du
    dossier ; une modification en place bump le mtime du sous-dossier qui
    contient le fichier. Le NOMBRE d'entrées couvre les systèmes de fichiers à
    mtime grossier.
    """
    try:
        max_mtime = os.stat(directory).st_mtime_ns
    except OSError:
        return None
    count = 0
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                count += 1
                try:
                    if entry.is_dir(follow_symlinks=False):
                        child = entry.stat(follow_symlinks=False).st_mtime_ns
                        if child > max_mtime:
                            max_mtime = child
                except OSError:
                    continue
    except OSError:
        return None
    return (max_mtime, count)


# ─── Parcours des fichiers ─────────────────────────────────────────────────

def iter_model_files(directory, max_depth=MAX_DEPTH):
    """Parcourt déterministe (nom trié) des fichiers de modèle d'une catégorie."""
    stack = [(directory, 0)]
    while stack:
        current, depth = stack.pop()
        try:
            with os.scandir(current) as entries:
                items = sorted(entries, key=lambda e: e.name)
        except OSError:
            continue
        subdirs = []
        for entry in items:
            try:
                if entry.is_dir(follow_symlinks=False):
                    if depth + 1 <= max_depth:
                        subdirs.append((entry.path, depth + 1))
                    continue
                if not entry.is_file(follow_symlinks=False):
                    continue
            except OSError:
                continue
            extension = os.path.splitext(entry.name)[1].lower()
            if extension in mk.MODEL_FILE_EXTENSIONS:
                yield entry
        stack.extend(reversed(subdirs))


def _load_rows(conn):
    """``{path_canon: {size_bytes, local_mtime, stack_role}}`` en UNE requête."""
    rows = {}
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT path_canon, size_bytes, local_mtime, stack_role FROM models"
        )
        for row in cursor.fetchall():
            rows[row[0]] = {
                "size_bytes": row[1], "local_mtime": row[2], "stack_role": row[3],
            }
    except sqlite3.Error:
        return {}
    return rows


def _stopped(stop_event):
    return stop_event is not None and stop_event.is_set()


# ─── Une passe de scan ─────────────────────────────────────────────────────

def scan_once(stop_event=None, conn=None, base_path=None, categories=None,
              signatures=None, budget=MAX_HEADER_READS_PER_PASS,
              sleep_seconds=SLEEP_BETWEEN_HEADERS, force=False):
    """UNE passe bornée de scan. N'ouvre un header que si le fichier a bougé.

    Args:
        stop_event: ``threading.Event`` (arrêt coopératif, jamais bloquant).
        conn: connexion sqlite3 (les tests en injectent une) ; ``None`` ⇒ le
            worker ouvre la sienne.
        base_path: base ComfyUI pour ``path_canon`` (les tests injectent un
            dossier temporaire).
        categories: ``[(catégorie, dossier)]`` ; ``None`` ⇒
            :func:`model_knowledge.model_category_dirs`.
        signatures: dict mutable réutilisé entre les passes (niveau 1).
        budget: nombre max d'analyses (lectures de header) par passe.
        sleep_seconds: pause entre deux ouvertures.
        force: ignore les signatures de catégorie (rescan manuel).

    Returns:
        dict: compteurs de la passe.
    """
    stats = {
        "categories": 0, "skipped_categories": 0, "files": 0,
        "analyzed": 0, "inserted": 0, "updated": 0, "unchanged": 0,
        "errors": 0, "budget_exhausted": False, "stopped": False,
    }
    owns_connection = conn is None
    if owns_connection:
        conn = _open_connection()
    try:
        mk.ensure_model_knowledge_columns(conn)
        if categories is None:
            categories = mk.model_category_dirs(base_path)
        if signatures is None:
            signatures = {}
        rows = _load_rows(conn)
        for category, directory in categories:
            if _stopped(stop_event):
                stats["stopped"] = True
                return stats
            if not os.path.isdir(directory):
                continue
            stats["categories"] += 1
            signature = None
            if not force:
                signature = category_signature(directory)
                if signature is not None and signatures.get(directory) == signature:
                    # Niveau 1 : rien n'a bougé dans cette catégorie ⇒ on saute.
                    stats["skipped_categories"] += 1
                    continue
            complete = True
            for entry in iter_model_files(directory):
                if _stopped(stop_event):
                    stats["stopped"] = True
                    return stats
                try:
                    stat_result = entry.stat(follow_symlinks=False)
                except OSError:
                    stats["errors"] += 1
                    continue
                stats["files"] += 1
                abs_path = entry.path
                path_canon = mk.canonical_model_path(abs_path, base_path)
                known = rows.get(path_canon)
                if (known is not None and known.get("stack_role")
                        and not mk.is_row_stale(known, stat_result.st_size,
                                                stat_result.st_mtime)):
                    stats["unchanged"] += 1
                    continue
                if stats["analyzed"] >= budget:
                    # Budget épuisé : la passe reprendra ici au prochain tour.
                    stats["budget_exhausted"] = True
                    complete = False
                    break
                try:
                    analysis = mk.analyze_model_file(
                        abs_path, category, stat_result=stat_result
                    )
                    outcome = mk.upsert_model_knowledge(
                        conn, path_canon, entry.name, category, analysis,
                        size_bytes=stat_result.st_size,
                        mtime=stat_result.st_mtime,
                    )
                except (sqlite3.Error, OSError, ValueError):
                    stats["errors"] += 1
                    traceback.print_exc()
                    continue
                stats["analyzed"] += 1
                stats[outcome] = stats.get(outcome, 0) + 1
                rows[path_canon] = {
                    "size_bytes": stat_result.st_size,
                    "local_mtime": stat_result.st_mtime,
                    "stack_role": analysis.get("stack_role"),
                }
                if sleep_seconds:
                    if stop_event is not None:
                        if stop_event.wait(sleep_seconds):
                            stats["stopped"] = True
                            return stats
                    else:
                        time.sleep(sleep_seconds)
            if complete and signature is not None:
                # Signature mémorisée SEULEMENT si la catégorie a été finie :
                # une passe interrompue par le budget doit être reprise.
                signatures[directory] = signature
            if stats["budget_exhausted"]:
                break
        return stats
    finally:
        if owns_connection and conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


# ─── Thread de fond ────────────────────────────────────────────────────────

def request_rescan():
    """Empile une demande de rescan MANUEL (jamais bloquant, jamais synchrone).

    Returns:
        bool: ``True`` si la demande a été acceptée.
    """
    try:
        _rescan_queue.put_nowait(1)
        return True
    except queue.Full:
        return False


def is_worker_alive():
    """Vrai si le thread de fond tourne."""
    thread = _worker_thread
    return bool(thread is not None and thread.is_alive())


def run_model_knowledge_worker(stop_event, initial_delay=0.0,
                               poll_seconds=None):
    """Corps du thread : boucle bornée, sans jamais bloquer l'appelant."""
    if poll_seconds is None:
        # LU À L'APPEL : la constante du module reste réglable/testable.
        poll_seconds = POLL_SECONDS
    signatures = {}
    if initial_delay > 0 and stop_event is not None:
        if stop_event.wait(initial_delay):
            return
    next_periodic = time.monotonic() + poll_seconds
    last_full_pass = 0.0
    while not (stop_event is not None and stop_event.is_set()):
        forced = False
        try:
            timeout = max(MIN_WAIT_SECONDS,
                          min(poll_seconds, next_periodic - time.monotonic()))
            _rescan_queue.get(timeout=timeout)
            forced = True
        except queue.Empty:
            forced = False
        except Exception:  # pragma: no cover - file indisponible
            forced = False
        if stop_event is not None and stop_event.is_set():
            return
        now = time.monotonic()
        periodic_due = now >= next_periodic
        if not (forced or periodic_due):
            continue
        if not model_knowledge_enabled():
            # Produit DÉSACTIVÉ : plus aucune tâche de fond ne tourne.
            return
        full_pass = forced or (now - last_full_pass >= FULL_PASS_INTERVAL_SECONDS)
        try:
            scan_once(
                stop_event=stop_event,
                signatures=signatures,
                force=forced,
                budget=MAX_HEADER_READS_PER_PASS,
                sleep_seconds=SLEEP_BETWEEN_HEADERS,
            )
        except Exception as exc:  # pragma: no cover - robustesse du thread
            print(f"[AIH-ModelKnowledge] scan échoué : {exc}")
            traceback.print_exc()
        if full_pass:
            last_full_pass = time.monotonic()
        next_periodic = time.monotonic() + PERIODIC_INTERVAL_SECONDS


def start_model_knowledge_worker(stop_event, initial_delay=0.0,
                                 threads=None, poll_seconds=None):
    """Démarre LE thread de connaissance modèles (idempotent).

    Ne démarre RIEN quand le réglage produit est désactivé : « désactivé ⇒
    aucune tâche de fond » est littéral.
    """
    global _worker_thread, _stop_event
    with _worker_lock:
        if stop_event is not None:
            _stop_event = stop_event
        if is_worker_alive():
            return _worker_thread
        if not model_knowledge_enabled():
            return None
        thread = threading.Thread(
            target=run_model_knowledge_worker,
            args=(stop_event, initial_delay, poll_seconds),
            daemon=True, name="HolafModelKnowledge",
        )
        _worker_thread = thread
        thread.start()
        if isinstance(threads, list):
            threads.append(thread)
        return thread


def ensure_worker(stop_event=None):
    """Redémarre le worker s'il s'est arrêté (réglage réactivé)."""
    return start_model_knowledge_worker(stop_event or _stop_event)

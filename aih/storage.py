# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""storage.py — outil « Stockage » du pack (équivalent WinDirStat).

Le panneau ``Stockage`` (``js/holaf_storage.js`` + ``js/css/holaf_storage_styles.css``)
montre OÙ part le disque des modèles ComfyUI : treemap squarifié, arborescence
triable, et trois actions (supprimer / déplacer / révéler). Ce module porte
TOUT ce que le navigateur ne peut pas faire :

  1. **DÉCOUVERTE DES RACINES** (:func:`discover_roots`) : le dossier
     ``models/`` de ComfyUI (``folder_paths``) + les dossiers déclarés dans
     ``extra_model_paths.yaml`` (source distinguée : ``base`` vs
     ``extra_model_paths``), avec les catégories de modèles associées.
     CHAQUE dossier déclaré est une racine : on ne remonte JAMAIS à un ancêtre
     commun (``os.path.commonpath`` d'une section mélangeant deux arbres vaut
     « / », ce qui autorisait la suppression de n'importe quel fichier) ;
  2. **SCAN** (:func:`scan_roots`) : taille + date + extension/catégorie par
     fichier, agrégats par dossier, arborescence, et **erreur PAR RACINE**
     (une racine EACCES n'empêche pas le reste du scan) ; les fichiers plus
     petits que :data:`MIN_SIZE_DEFAULT` (1 Mio) sont ignorés (paramétrable).
     Le scan tourne dans un THREAD (jamais dans la boucle d'événements) avec
     progression et annulation (:func:`demarrer_scan` / :func:`etat_scan` /
     :func:`annuler_scan`), un **Event d'annulation PAR job**, un cache court
     (:data:`SCAN_CACHE_TTL_S`) et des plafonds (fichiers, nœuds, erreurs →
     marqueur ``ETRONQUE``) ;
  3. **SUPPRESSION** (:func:`delete_files`) : confinement STRICT — tout chemin
     dont le ``realpath`` sort des racines autorisées est REFUSÉ, les dossiers
     et les liens symboliques aussi, l'action porte sur le chemin VALIDÉ et le
     ``realpath`` est re-vérifié juste avant ``unlink``/``rename`` (TOCTOU),
     la liste est plafonnée (:data:`MAX_DELETE_FILES`), chaque fichier est
     journalisé ; purge optionnelle des fiches ``model_knowledge``
     (:func:`purge_model_knowledge`) ;
  4. **DÉPLACEMENT** (:func:`move_files`) vers un dossier cible d'une racine
     autorisée (jamais d'écrasement, mêmes vérifications que la suppression,
     purge optionnelle de ``model_knowledge`` sur les sources) et **RÉVÉLER LE
     DOSSIER** (:func:`can_reveal` / :func:`reveal_path`) — possible seulement
     si une session graphique locale existe, sinon le bouton reste désactivé ;
  5. **PAGE AUTONOME** ``GET /aih/storage/view`` (:data:`STORAGE_HTML`) : la
     même UI dans un onglet à part, avec le même skin — mécanisme identique à
     la galerie (``GET /holaf/view`` : un HTML qui importe le module et
     appelle ``initStandaloneStorage()``).

⚠️ AUCUNE authentification applicative (contrat ``tests/test_no_password.py``
du pack) : la protection vient du reverse-proxy devant ComfyUI. Les routes
d'ÉCRITURE (delete/move/reveal) sont donc, comme le terminal déjà présent,
soumises au même niveau de risque — et le confinement des chemins ci-dessus
est la seule barrière côté processus : il ne doit JAMAIS être relâché.

Aucune dépendance nouvelle : bibliothèque standard (+ ``yaml`` s'il est là,
avec un parseur de repli) et ``aiohttp`` (déjà là).
"""

import logging
import os
import shutil
import subprocess
import threading
import time

from aiohttp import web

logger = logging.getLogger("Holaf.Storage")

# ── Bornes (toutes les limites sont ici, jamais dispersées) ──────────────

#: Taille en dessous de laquelle un fichier est IGNORÉ par le scan (1 Mio).
MIN_SIZE_DEFAULT = 1024 * 1024

#: Nombre maximal de chemins acceptés par une requête de suppression.
MAX_DELETE_FILES = 200

#: Nombre maximal de chemins acceptés par une requête de déplacement.
MAX_MOVE_FILES = 200

#: Durée de vie du cache de scan (secondes) — le front « Rescanner » force.
SCAN_CACHE_TTL_S = 30.0

#: Profondeur maximale de descente (protection contre les arbres pathologiques).
MAX_SCAN_DEPTH = 16

#: Nombre maximal de fichiers retenus (protection mémoire : un ``models/``
#: contient typiquement quelques centaines de fichiers, pas un million).
MAX_SCAN_FILES = 200_000

#: Nombre maximal de NŒUDS (dossiers + fichiers) retenus par un scan. Une
#: arborescence de dossiers vides ne consomme aucun fichier mais autant de
#: nœuds : sans ce plafond, un disque de dossiers vides remplirait la mémoire.
MAX_SCAN_NODES = 60_000

#: Nombre maximal d'erreurs conservées par un scan (une arborescence
#: inaccessible peut en produire des dizaines de milliers).
MAX_SCAN_ERRORS = 500

#: Attente maximale de ``POST /aih/storage/scan`` avec ``wait=true``
#: (secondes). Le front interroge déjà ``/scan/status`` : inutile de retenir
#: une requête HTTP deux minutes.
SCAN_WAIT_MAX_S = 10.0

#: Attente maximale de la fin du scan précédent quand une nouvelle demande
#: arrive pendant qu'un scan tourne (secondes) — au-delà : ``ScanConcurrent``.
SCAN_CANCEL_WAIT_S = 5.0

#: Nombre de jobs de scan conservés (les plus anciens terminés sont purgés).
MAX_SCAN_JOBS = 8

#: Catégories de coloriage du treemap (ordre = ordre de la légende).
CATEGORIES = (
    "safetensors",
    "ckpt",
    "gguf",
    "pytorch_model.bin",
    "bin",
    "vae",
    "lora",
    "other",
)

#: Extension → catégorie (le dossier peut primer : voir :func:`category_of`).
_EXT_CATEGORY = {
    ".safetensors": "safetensors",
    ".ckpt": "ckpt",
    ".gguf": "gguf",
    ".bin": "bin",
}

#: Dossiers dont TOUT contenu est une LoRA / un VAE (le dossier prime sur
#: l'extension : une LoRA est presque toujours un ``.safetensors``).
_FOLDER_LORA = {"lora", "loras", "lycoris", "locon"}
_FOLDER_VAE = {"vae", "vaes", "vae_approx"}

#: Clés du ``extra_model_paths.yaml`` qui ne sont PAS des catégories.
_YAML_NON_CATEGORIES = {"base_path", "is_default", "download_model_base"}

#: Racine du pack (ce module vit dans ``<pack>/aih/``).
_PACK_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

#: Base URL des assets du pack (même règle que ``__init__.py`` : ComfyUI monte
#: ``<pack>/js/`` sur ``/extensions/<dossier-du-pack>/``).
PACK_DIR_NAME = os.path.basename(_PACK_ROOT)
EXTENSION_ASSET_BASE = f"/extensions/{PACK_DIR_NAME}"


# ── Racines autorisées ───────────────────────────────────────────────────


def _comfy_base_path():
    """``folder_paths.base_path`` si ComfyUI est chargé, sinon ``None``.

    Réutilise ``aih.model_knowledge.comfy_base_path()`` (source unique) et ne
    lève jamais : ce module doit rester importable hors ComfyUI (tests).
    """
    try:
        from aih.model_knowledge import comfy_base_path

        return comfy_base_path()
    except Exception:  # pragma: no cover - défense
        return None


def _models_dir(base_path):
    """Dossier ``models/`` de ComfyUI (``folder_paths.models_dir`` sinon déduit)."""
    try:
        import folder_paths  # import PARESSEUX : testable hors ComfyUI

        models_dir = getattr(folder_paths, "models_dir", None)
        if isinstance(models_dir, str) and models_dir:
            return os.path.normpath(models_dir)
    except Exception:
        pass
    if isinstance(base_path, str) and base_path:
        return os.path.normpath(os.path.join(base_path, "models"))
    return None


def _extra_yaml_path(base_path):
    """Chemin de ``extra_model_paths.yaml`` (``None`` si base inconnue)."""
    if not isinstance(base_path, str) or not base_path:
        return None
    return os.path.join(base_path, "extra_model_paths.yaml")


def _parse_extra_paths_sans_yaml(text):
    """Parseur de REPLI (sans PyYAML) du format ``extra_model_paths.yaml``.

    Gère les deux formes réelles du fichier : ``clé: valeur`` et les blocs
    ``clé: |`` (une valeur par ligne indentée). Ce n'est PAS un parseur YAML
    général — il ne sert que si ``yaml`` est absent de l'interpréteur.
    """
    sections = []
    current = None
    block_key = None
    block_indent = 0
    block_lines = []

    def flush_block():
        nonlocal block_key, block_lines
        if current is not None and block_key is not None:
            values = [line for line in block_lines if line]
            if len(values) > 1:
                current["values"][block_key] = values
            else:
                current["values"][block_key] = values[0] if values else ""
        block_key = None
        block_lines = []

    for raw in text.splitlines():
        line = raw.replace("\t", "    ")
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())
        if block_key is not None and indent > block_indent:
            block_lines.append(stripped)
            continue
        flush_block()
        if indent == 0:
            if stripped.endswith(":"):
                current = {"name": stripped[:-1].strip(), "values": {}}
                sections.append(current)
            continue
        if current is None or ":" not in stripped:
            continue
        key, _, value = stripped.partition(":")
        key = key.strip()
        value = value.strip()
        if value in ("|", ">", "|-", ">-", "|+", ">+"):
            block_key = key
            block_indent = indent
            block_lines = []
            current["values"][key] = ""
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        current["values"][key] = value
    flush_block()
    return sections


def parse_extra_model_paths(text, *, base_path=None, yaml_loader=None):
    """Sections du ``extra_model_paths.yaml`` → liste de ``{name, base_path, dirs}``.

    Args:
        text: contenu du fichier YAML.
        base_path: base ComfyUI pour résoudre les chemins relatifs.
        yaml_loader: ``callable(text) -> dict`` ou ``None`` pour forcer le
            parseur de repli (tests). Par défaut : ``yaml.safe_load`` si
            PyYAML est importable, sinon :func:`_parse_extra_paths_sans_yaml`.

    Returns:
        ``[{"name": str, "base_path": str|None, "dirs": [(catégorie, absolu)]}]``
        — les entrées inexploitables sont simplement ignorées.
    """
    if not isinstance(text, str) or not text.strip():
        return []

    sections = None
    if yaml_loader is not None:
        try:
            data = yaml_loader(text) or {}
        except Exception:
            data = {}
        if isinstance(data, dict):
            sections = [
                {"name": str(name), "values": values if isinstance(values, dict) else {}}
                for name, values in data.items()
            ]
    else:
        try:
            import yaml  # dépendance de ComfyUI (extra_model_paths.yaml)

            data = yaml.safe_load(text) or {}
            if isinstance(data, dict):
                sections = [
                    {"name": str(name), "values": values if isinstance(values, dict) else {}}
                    for name, values in data.items()
                ]
        except ImportError:
            sections = None
        except Exception as exc:
            logger.warning("[AIH-Storage] extra_model_paths.yaml illisible: %s", exc)
            sections = []
    if sections is None:
        sections = _parse_extra_paths_sans_yaml(text)

    result = []
    for section in sections:
        values = section.get("values") or {}
        raw_base = values.get("base_path")
        entry_base = None
        if isinstance(raw_base, str) and raw_base.strip():
            entry_base = raw_base.strip()
            if not os.path.isabs(entry_base) and isinstance(base_path, str) and base_path:
                entry_base = os.path.join(base_path, entry_base)
            entry_base = os.path.normpath(entry_base)
        dirs = []
        for key, raw_value in values.items():
            key = str(key)
            if key in _YAML_NON_CATEGORIES:
                continue
            candidates = raw_value if isinstance(raw_value, (list, tuple)) else [raw_value]
            for candidate in candidates:
                if not isinstance(candidate, str) or not candidate.strip():
                    continue
                raw_dir = candidate.strip()
                if os.path.isabs(raw_dir):
                    absolute = os.path.normpath(raw_dir)
                elif entry_base:
                    absolute = os.path.normpath(os.path.join(entry_base, raw_dir))
                elif isinstance(base_path, str) and base_path:
                    absolute = os.path.normpath(os.path.join(base_path, raw_dir))
                else:
                    continue
                dirs.append((key, absolute))
        if dirs:
            result.append(
                {"name": section.get("name") or "extra", "base_path": entry_base, "dirs": dirs}
            )
    return result


def _racine_commune(chemins):
    """Plus petit ancêtre commun des chemins (``None`` si indéterminable).

    ⚠️ N'est PLUS utilisé pour déduire une racine autorisée : voir
    :func:`_racines_de_section` (un ancêtre déduit peut être « / »).
    """
    try:
        if len(chemins) == 1:
            return chemins[0]
        return os.path.commonpath(list(chemins))
    except (ValueError, OSError):
        return None


def _est_racine_de_volume(chemin):
    """Vrai si ``chemin`` est la racine d'un volume (``/``, ``C:\\``).

    Une telle racine ne doit JAMAIS devenir une racine autorisée :
    :func:`_est_dans_racines` accepterait alors n'importe quel fichier du
    disque (suppression de ``~/.ssh/id_rsa`` incluse).
    """
    if not isinstance(chemin, str) or not chemin:
        return True
    norm = os.path.normpath(chemin)
    return os.path.dirname(norm) == norm


def _est_sous(chemin, parent):
    """Vrai si ``chemin`` est ``parent`` ou se trouve DEDANS (chemins absolus)."""
    if not isinstance(chemin, str) or not isinstance(parent, str):
        return False
    try:
        cible = os.path.normcase(os.path.abspath(chemin))
        base = os.path.normcase(os.path.abspath(parent)).rstrip(os.sep)
    except (ValueError, OSError):
        return False
    return cible == base or cible.startswith(base + os.sep)


def _racines_de_section(section):
    """Racines autorisées d'UNE section de ``extra_model_paths.yaml``.

    On enregistre CHAQUE dossier déclaré — AUCUNE remontée à un ancêtre
    commun. Déduire un ancêtre (``os.path.commonpath``) était la faille :
    une section qui mélange deux arbres (``/mnt/disk1/ckpt`` +
    ``/home/alice/loras``) donne « / » (ou ``/mnt``, ``/home``), et
    :func:`_est_dans_racines` acceptait alors TOUT chemin du disque
    (suppression de ``~/.ssh/id_rsa`` incluse).

    Conséquence assumée : ce qui est scanné est EXACTEMENT ce qui est
    modifiable — aucune racine n'est devinée. Les entrées qui désignent la
    racine d'un volume sont écartées.
    """
    chemins = []
    for _categorie, chemin in section.get("dirs") or []:
        if chemin in chemins:
            continue
        if _est_racine_de_volume(chemin):
            logger.warning("[AIH-Storage] entrée YAML ignorée (racine de volume): %s", chemin)
            continue
        chemins.append(chemin)
    return chemins


def discover_roots(base_path=None, *, yaml_text=None, yaml_path=None, yaml_loader=None):
    """Découvre les racines de modèles à scanner.

    Args:
        base_path: base ComfyUI (par défaut ``folder_paths.base_path``).
        yaml_text: contenu d'``extra_model_paths.yaml`` (injecté par un test) ;
        yaml_path: chemin explicite du YAML ;
        yaml_loader: force un chargeur YAML (tests).

    Returns:
        Liste (déterministe, racine de base d'abord) de dicts ::

            {"id": <chemin absolu>, "label": "models/", "path": "/abs",
             "source": "base"|"extra_model_paths", "entry": <section yaml|None>,
             "categories": ["checkpoints", ...], "exists": bool}

        ``id`` EST le chemin absolu : le front s'en sert comme identité de
        racine (requête de scan filtrée, onglet autonome).
    """
    base = base_path if base_path is not None else _comfy_base_path()
    racines = []
    vus = set()

    def _ajouter(label, path, source, entry, categories):
        norm = os.path.normpath(path)
        if _est_racine_de_volume(norm):
            # Défense : « / » (ou « C:\ ») comme racine autorisée rendrait
            # TOUT fichier du disque supprimable.
            logger.warning("[AIH-Storage] racine ignorée (racine de volume): %s", norm)
            return
        cle = os.path.normcase(os.path.abspath(norm))
        if cle in vus:
            # Une racine déjà connue (ex. ``models/`` déclaré aussi dans le
            # YAML) : on complète ses catégories au lieu de la dupliquer.
            for existante in racines:
                if os.path.normcase(os.path.abspath(existante["path"])) == cle:
                    for categorie in categories:
                        if categorie not in existante["categories"]:
                            existante["categories"].append(categorie)
                    if existante["source"] != source and source == "base":
                        existante["source"] = "base"
                        existante["entry"] = None
                        existante["label"] = label
                    existante["categories"].sort()
            return
        vus.add(cle)
        racines.append(
            {
                "id": os.path.abspath(norm),
                "label": label,
                "path": os.path.abspath(norm),
                "source": source,
                "entry": entry,
                "categories": sorted(set(categories)),
                "exists": os.path.isdir(norm),
            }
        )

    # 1. Racine de BASE (``<base>/models`` ou ``folder_paths.models_dir``).
    models_dir = _models_dir(base)
    if models_dir:
        categories = []
        try:
            from aih.model_knowledge import model_category_dirs

            for categorie, dossier in model_category_dirs(base):
                if os.path.normcase(os.path.abspath(dossier)).startswith(
                    os.path.normcase(os.path.abspath(models_dir))
                ):
                    categories.append(categorie)
        except Exception:  # pragma: no cover - défense
            pass
        if not categories:
            try:
                with os.scandir(models_dir) as entries:
                    for entry in entries:
                        if entry.is_dir(follow_symlinks=False):
                            categories.append(entry.name)
            except OSError:
                pass
        _ajouter("models/", models_dir, "base", None, categories)

    # 2. Racines de ``extra_model_paths.yaml``.
    texte = yaml_text
    if texte is None:
        chemin_yaml = yaml_path if yaml_path is not None else _extra_yaml_path(base)
        if chemin_yaml and os.path.isfile(chemin_yaml):
            try:
                with open(chemin_yaml, "r", encoding="utf-8", errors="replace") as handle:
                    texte = handle.read()
            except OSError as exc:
                logger.warning("[AIH-Storage] extra_model_paths.yaml illisible: %s", exc)
                texte = None

    if texte:
        for section in parse_extra_model_paths(texte, base_path=base, yaml_loader=yaml_loader):
            dirs = section["dirs"]
            for racine in _racines_de_section(section):
                # Catégories rattachées à CETTE racine (une section peut en
                # produire plusieurs quand aucune remontée n'est sûre).
                categories = [
                    categorie
                    for categorie, chemin in dirs
                    if _est_sous(chemin, racine)
                ]
                label = racine
                if isinstance(base, str) and base:
                    try:
                        relatif = os.path.relpath(racine, base)
                        if not relatif.startswith(".."):
                            label = relatif.replace(os.sep, "/") + "/"
                    except ValueError:
                        pass
                _ajouter(label, racine, "extra_model_paths", section["name"], categories)

    return racines


def allowed_roots(base_path=None, **kwargs):
    """``realpath`` des racines autorisées (liste courte, sans doublon)."""
    roots = []
    for racine in discover_roots(base_path, **kwargs):
        try:
            real = os.path.realpath(racine["path"])
        except OSError:  # pragma: no cover - défense
            real = racine["path"]
        if _est_racine_de_volume(real):
            # Défense en profondeur : même si la découverte produisait « / »
            # (lien, YAML exotique), il n'entre pas dans les racines.
            logger.warning("[AIH-Storage] racine refusée (racine de volume): %s", real)
            continue
        if real not in roots:
            roots.append(real)
    return roots


def _est_dans_racines(chemin_reel, racines):
    """Vrai si ``chemin_reel`` est une racine ou se trouve DEDANS (strict)."""
    cible = os.path.normcase(chemin_reel)
    for racine in racines:
        base = os.path.normcase(racine)
        if cible == base:
            return True
        if cible.startswith(base.rstrip(os.sep) + os.sep):
            return True
    return False


# ── Catégorisation ───────────────────────────────────────────────────────


def category_of(rel_dir_segments, filename):
    """Catégorie de coloriage d'un fichier (voir :data:`CATEGORIES`).

    Règles, dans l'ordre : ``pytorch_model.bin`` (nom exact) → dossier LoRA →
    dossier VAE → extension connue → ``other``. Le DOSSIER prime sur
    l'extension : une LoRA est presque toujours un ``.safetensors``.
    """
    base = str(filename or "").lower()
    if base == "pytorch_model.bin":
        return "pytorch_model.bin"
    segments = [str(seg).lower() for seg in (rel_dir_segments or ())]
    if any(seg in _FOLDER_LORA for seg in segments):
        return "lora"
    if any(seg in _FOLDER_VAE for seg in segments):
        return "vae"
    return _EXT_CATEGORY.get(os.path.splitext(base)[1], "other")


def _code_erreur(exc):
    """Code court d'une erreur d'accès (``EACCES``, ``ENOENT``, …)."""
    if isinstance(exc, PermissionError):
        return "EACCES"
    if isinstance(exc, FileNotFoundError):
        return "ENOENT"
    if isinstance(exc, NotADirectoryError):
        return "ENOTDIR"
    return type(exc).__name__


# ── Scan ─────────────────────────────────────────────────────────────────


class ScanAnnule(Exception):
    """Le scan a été annulé (``cancel`` levé par :func:`annuler_scan`)."""


def _ajouter_erreur(ctx, erreur):
    """Ajoute une erreur de scan en plafonnant à :data:`MAX_SCAN_ERRORS`.

    Au-delà, une seule entrée ``ETRONQUE`` est ajoutée et les suivantes sont
    ignorées : une arborescence inaccessible peut produire des dizaines de
    milliers d'erreurs.
    """
    if ctx.get("erreurs_pleines"):
        return
    if len(ctx["errors"]) >= MAX_SCAN_ERRORS:
        ctx["erreurs_pleines"] = True
        ctx["truncated"] = True
        ctx["errors"].append(
            {
                "path": "",
                "code": "ETRONQUE",
                "message": f"plus de {MAX_SCAN_ERRORS} erreurs : liste tronquée",
            }
        )
        return
    ctx["errors"].append(erreur)


def _marquer_etronque(ctx, chemin, message):
    """Signale qu'un plafond (nœuds, fichiers) a tronqué le scan."""
    ctx["truncated"] = True
    vus = ctx.setdefault("etronque_vus", set())
    if chemin in vus:
        return
    vus.add(chemin)
    if ctx.get("erreurs_pleines"):
        return
    ctx["errors"].append({"path": chemin, "code": "ETRONQUE", "message": message})


def _scan_dossier(chemin, min_size, ctx, profondeur=0, rel_parts=()):
    """Scanne récursivement un dossier → nœud d'arborescence."""
    node = {
        "kind": "dir",
        "name": os.path.basename(chemin.rstrip(os.sep)) or chemin,
        "path": chemin,
        "size": 0,
        "file_count": 0,
        "dir_count": 0,
        "children": [],
    }
    if profondeur > MAX_SCAN_DEPTH:
        _ajouter_erreur(
            ctx,
            {"path": chemin, "code": "EPROFONDEUR", "message": "profondeur maximale dépassée"},
        )
        return node
    if ctx["node_count"] >= MAX_SCAN_NODES:
        _marquer_etronque(ctx, chemin, f"plus de {MAX_SCAN_NODES} nœuds : scan tronqué")
        return node
    ctx["node_count"] += 1

    try:
        entrees = list(os.scandir(chemin))
    except OSError as exc:
        _ajouter_erreur(ctx, {"path": chemin, "code": _code_erreur(exc), "message": str(exc)})
        return node

    ctx["current"] = chemin
    for entree in entrees:
        if ctx["cancel"] is not None and ctx["cancel"].is_set():
            raise ScanAnnule()
        if ctx["truncated"] and ctx["node_count"] >= MAX_SCAN_NODES:
            break
        try:
            # Les liens symboliques ne sont NI suivis NI retenus : suivre un
            # lien permettrait de sortir de la racine (et de boucler).
            if entree.is_symlink():
                continue
            if entree.is_dir(follow_symlinks=False):
                enfant = _scan_dossier(
                    entree.path, min_size, ctx, profondeur + 1, rel_parts + (entree.name,)
                )
                if enfant["file_count"] > 0:
                    node["children"].append(enfant)
                    node["size"] += enfant["size"]
                    node["file_count"] += enfant["file_count"]
                    node["dir_count"] += 1 + enfant["dir_count"]
                continue
            if not entree.is_file(follow_symlinks=False):
                continue
            if ctx["file_count"] >= MAX_SCAN_FILES:
                _marquer_etronque(
                    ctx, chemin, f"plus de {MAX_SCAN_FILES} fichiers : scan tronqué"
                )
                continue
            if ctx["node_count"] >= MAX_SCAN_NODES:
                _marquer_etronque(ctx, chemin, f"plus de {MAX_SCAN_NODES} nœuds : scan tronqué")
                continue
            stat = entree.stat(follow_symlinks=False)
        except OSError as exc:
            _ajouter_erreur(
                ctx, {"path": entree.path, "code": _code_erreur(exc), "message": str(exc)}
            )
            continue

        taille = int(getattr(stat, "st_size", 0) or 0)
        if taille < min_size:
            continue
        categorie = category_of(rel_parts, entree.name)
        ctx["node_count"] += 1
        node["children"].append(
            {
                "kind": "file",
                "name": entree.name,
                "path": entree.path,
                "size": taille,
                "mtime": float(getattr(stat, "st_mtime", 0.0) or 0.0),
                "ext": os.path.splitext(entree.name)[1].lower(),
                "category": categorie,
            }
        )
        node["size"] += taille
        node["file_count"] += 1
        ctx["file_count"] += 1
        ctx["bytes"] += taille
        ctx["categories"][categorie] = ctx["categories"].get(categorie, 0) + taille
        if ctx["progress"] is not None and ctx["file_count"] % 25 == 0:
            ctx["progress"](ctx)

    node["children"].sort(key=lambda item: (-item["size"], item["name"].lower()))
    return node


def _disque(chemin):
    """``{free, total}`` du volume qui porte ``chemin`` (``None`` si inconnu)."""
    try:
        usage = shutil.disk_usage(chemin)
        return {"free": int(usage.free), "total": int(usage.total)}
    except OSError:
        return None


def scan_roots(racines, *, min_size=MIN_SIZE_DEFAULT, progress=None, cancel=None):
    """Scanne ``racines`` (liste issue de :func:`discover_roots`).

    Fonction BLOQUANTE : l'appelant HTTP la lance dans un thread (jamais dans
    la boucle d'événements). Les erreurs d'accès sont collectées PAR RACINE et
    n'interrompent jamais le reste du scan.

    Returns:
        dict : ``{scanned_at, duration_ms, min_size, total, file_count,
        dir_count, categories, roots, tree, errors, cancelled, truncated}``.
    """
    debut = time.time()
    ctx = {
        "file_count": 0,
        "node_count": 0,
        "bytes": 0,
        "categories": {},
        "errors": [],
        "current": "",
        "root_index": 0,
        "truncated": False,
        "erreurs_pleines": False,
        "etronque_vus": set(),
        "progress": progress,
        "cancel": cancel,
    }
    resultat = {
        "scanned_at": debut,
        "duration_ms": 0,
        "min_size": int(min_size),
        "total": 0,
        "file_count": 0,
        "dir_count": 0,
        "categories": {},
        "roots": [],
        "tree": None,
        "errors": [],
        "cancelled": False,
        "truncated": False,
    }
    enfants_racines = []
    for index_racine, racine in enumerate(racines):
        chemin = racine["path"]
        # Index de la racine EN COURS : la progression multi-racines en a
        # besoin (elle restait figée à 0).
        ctx["root_index"] = index_racine
        entree_racine = {
            "id": racine["id"],
            "label": racine["label"],
            "path": chemin,
            "source": racine.get("source", "base"),
            "entry": racine.get("entry"),
            "categories": list(racine.get("categories") or []),
            "exists": os.path.isdir(chemin),
            "total": 0,
            "file_count": 0,
            "dir_count": 0,
            "errors": [],
            "disk": _disque(chemin) if os.path.isdir(chemin) else None,
            "category_bytes": {},
        }
        try:
            if not entree_racine["exists"]:
                _ajouter_erreur(
                    ctx,
                    {
                        "path": chemin,
                        "code": "ENOENT",
                        "message": "racine introuvable ou inaccessible",
                        "root": racine["id"],
                    },
                )
                entree_racine["errors"] = [
                    {"path": chemin, "code": "ENOENT", "message": "racine introuvable"}
                ]
                resultat["roots"].append(entree_racine)
                continue

            if ctx["progress"] is not None:
                # La barre avance dès le début de chaque racine.
                ctx["progress"](ctx)
            avant_categories = dict(ctx["categories"])
            avant_erreurs = len(ctx["errors"])
            noeud = _scan_dossier(chemin, int(min_size), ctx)
            noeud["name"] = racine["label"].rstrip("/") or noeud["name"]
            noeud["root_id"] = racine["id"]
            entree_racine["total"] = noeud["size"]
            entree_racine["file_count"] = noeud["file_count"]
            entree_racine["dir_count"] = noeud["dir_count"]
            entree_racine["errors"] = [
                erreur for erreur in ctx["errors"][avant_erreurs:] if erreur.get("path")
            ]
            entree_racine["category_bytes"] = {
                categorie: octets - avant_categories.get(categorie, 0)
                for categorie, octets in ctx["categories"].items()
                if octets - avant_categories.get(categorie, 0) > 0
            }
            resultat["roots"].append(entree_racine)
            enfants_racines.append(noeud)
        except ScanAnnule:
            resultat["cancelled"] = True
            resultat["roots"].append(entree_racine)
            break

    resultat["tree"] = {
        "kind": "dir",
        "name": "all",
        "path": "",
        "size": sum(noeud["size"] for noeud in enfants_racines),
        "file_count": sum(noeud["file_count"] for noeud in enfants_racines),
        "dir_count": sum(1 + noeud["dir_count"] for noeud in enfants_racines),
        "children": enfants_racines,
    }
    resultat["total"] = resultat["tree"]["size"]
    resultat["file_count"] = resultat["tree"]["file_count"]
    resultat["dir_count"] = resultat["tree"]["dir_count"]
    resultat["categories"] = dict(ctx["categories"])
    resultat["errors"] = list(ctx["errors"])
    resultat["truncated"] = bool(ctx["truncated"])
    resultat["duration_ms"] = int((time.time() - debut) * 1000)
    return resultat


# ── Jobs de scan (progression + annulation + cache court) ────────────────
#
# Un job = un dict ``_JOBS[job_id]`` avec SON PROPRE ``threading.Event``
# d'annulation (``cancel``) : plusieurs scans peuvent se succéder (ou se
# chevaucher le temps qu'un précédent s'arrête) sans s'annuler mutuellement.
# Politique quand une nouvelle demande arrive pendant qu'un scan tourne :
#   — MÊME demande (mêmes racines + même ``min_size``) et ``force`` faux :
#     on la PARTAGE (aucun nouveau thread) ;
#   — sinon : on ANNUELLE le précédent et on ATTEND sa fin (borné par
#     :data:`SCAN_CANCEL_WAIT_S`), puis on démarre le nouveau ; si l'ancien
#     ne s'arrête pas à temps : :class:`ScanConcurrent` (le routeur rend 409).

_ETAT_LOCK = threading.Lock()
_DEMARRAGE_LOCK = threading.Lock()
_JOBS = {}
_JOB_COURANT = {"id": None}
_CACHE = {"key": None, "ts": 0.0, "result": None}


class ScanConcurrent(Exception):
    """Un scan tourne déjà et n'a pas pu être arrêté à temps (routeur : 409)."""


def _nouveau_job(job_id):
    return {
        "job_id": job_id,
        "state": "idle",  # idle | running | done | error | cancelled
        "started_at": None,
        "finished_at": None,
        "progress": {"pct": 0, "current": "", "files": 0, "bytes": 0, "elapsed_ms": 0},
        "result": None,
        "error": None,
        "request": None,
        # Un Event PAR job : annuler le scan courant n'annule pas les autres.
        "cancel": threading.Event(),
        "thread": None,
    }


def _purger_jobs():
    """Retire les jobs terminés au-delà de :data:`MAX_SCAN_JOBS` (sous verrou)."""
    exces = len(_JOBS) - MAX_SCAN_JOBS
    if exces <= 0:
        return
    for job_id, job in list(_JOBS.items()):
        if exces <= 0:
            break
        if job_id == _JOB_COURANT["id"] or job.get("state") == "running":
            continue
        _JOBS.pop(job_id, None)
        exces -= 1


def _cle_requete(racines, min_size):
    return (tuple(sorted(racine["id"] for racine in racines)), int(min_size))


def _progression_estimee(ctx, total_racines, index_racine, debut):
    """Progression grossière mais honnête : racines terminées + dossier courant."""
    fraction = 0.0
    if total_racines:
        fraction = index_racine / float(total_racines)
        # Un peu de marge pour que la barre avance PENDANT la racine en cours.
        fraction += min(0.9, ctx["file_count"] / 400.0) / float(total_racines)
    return {
        "pct": int(max(0.0, min(0.99, fraction)) * 100),
        "current": ctx.get("current") or "",
        "files": ctx["file_count"],
        "bytes": ctx["bytes"],
        "elapsed_ms": int((time.time() - debut) * 1000),
        "root_index": index_racine,
    }


def _executer_scan(job_id, racines, min_size):
    debut = time.time()
    with _ETAT_LOCK:
        job = _JOBS.get(job_id)
        cancel = job["cancel"] if job is not None else threading.Event()

    def progress(ctx):
        with _ETAT_LOCK:
            courant = _JOBS.get(job_id)
            if courant is not None:
                courant["progress"] = _progression_estimee(
                    ctx, len(racines), int(ctx.get("root_index") or 0), debut
                )

    try:
        resultat = scan_roots(racines, min_size=min_size, progress=progress, cancel=cancel)
    except Exception as exc:  # pragma: no cover - défense
        logger.exception("[AIH-Storage] échec du scan: %s", exc)
        with _ETAT_LOCK:
            courant = _JOBS.get(job_id)
            if courant is not None:
                courant["state"] = "error"
                courant["error"] = str(exc)
                courant["finished_at"] = time.time()
        return

    with _ETAT_LOCK:
        courant = _JOBS.get(job_id)
        if courant is None:
            return  # job purgé : on jette ce résultat
        courant["result"] = resultat
        courant["finished_at"] = time.time()
        courant["state"] = "cancelled" if resultat.get("cancelled") else "done"
        courant["progress"] = {
            "pct": 100,
            "current": "",
            "files": resultat["file_count"],
            "bytes": resultat["total"],
            "elapsed_ms": resultat["duration_ms"],
            "root_index": len(racines),
        }
        if not resultat.get("cancelled"):
            _CACHE["key"] = _cle_requete(racines, min_size)
            _CACHE["ts"] = time.time()
            _CACHE["result"] = resultat


def demarrer_scan(racines=None, *, min_size=MIN_SIZE_DEFAULT, force=False, base_path=None):
    """Démarre (ou réutilise) un scan en arrière-plan.

    Returns:
        dict : ``{job_id, state, progress, result?, cached?, error?}`` —
        ``result`` n'est présent que si le cache court est encore valide (et
        ``force`` faux) : dans ce cas AUCUN thread n'est lancé.

    Raises:
        ScanConcurrent: un scan tourne déjà et n'a pas pu être arrêté à temps.
    """
    racines_dispo = discover_roots(base_path)
    if racines:
        demandees = {str(item) for item in racines}
        selection = [
            racine
            for racine in racines_dispo
            if racine["id"] in demandees or racine["path"] in demandees
        ]
    else:
        selection = racines_dispo
    min_size = max(0, int(min_size if min_size is not None else MIN_SIZE_DEFAULT))
    cle = _cle_requete(selection, min_size)

    with _DEMARRAGE_LOCK:
        precedent = None
        with _ETAT_LOCK:
            if (
                not force
                and _CACHE["result"] is not None
                and _CACHE["key"] == cle
                and (time.time() - _CACHE["ts"]) < SCAN_CACHE_TTL_S
            ):
                return {
                    "job_id": _JOB_COURANT["id"],
                    "state": "done",
                    "progress": {},
                    "result": _CACHE["result"],
                    "cached": True,
                }
            courant = _JOBS.get(_JOB_COURANT["id"])
            if courant is not None and courant["state"] == "running":
                if courant["request"] == cle and not force:
                    # Même demande déjà en cours : on la partage au lieu d'en lancer une.
                    return {
                        "job_id": courant["job_id"],
                        "state": "running",
                        "progress": dict(courant["progress"]),
                    }
                # Politique explicite : annuler le précédent et attendre sa fin.
                courant["cancel"].set()
                precedent = courant
        if precedent is not None:
            thread = precedent.get("thread")
            if thread is not None and thread.is_alive():
                thread.join(SCAN_CANCEL_WAIT_S)
            with _ETAT_LOCK:
                vivant = _JOBS.get(precedent["job_id"])
                encore = bool(vivant and vivant.get("state") == "running")
            if encore:
                raise ScanConcurrent("un scan est déjà en cours et ne s'arrête pas")
        job_id = f"scan-{int(time.time() * 1000)}"
        with _ETAT_LOCK:
            job = _nouveau_job(job_id)
            job.update(
                {
                    "state": "running",
                    "started_at": time.time(),
                    "finished_at": None,
                    "request": cle,
                }
            )
            _JOBS[job_id] = job
            _JOB_COURANT["id"] = job_id
            thread = threading.Thread(
                target=_executer_scan,
                args=(job_id, selection, min_size),
                name="aih-storage-scan",
                daemon=True,
            )
            job["thread"] = thread
            _purger_jobs()
            thread.start()
            etat = {"job_id": job_id, "state": "running", "progress": dict(job["progress"])}
        return etat


def etat_scan(job_id=None):
    """État du scan courant (ou de ``job_id``) : progression + résultat éventuel."""
    with _ETAT_LOCK:
        identifiant = job_id or _JOB_COURANT["id"]
        job = _JOBS.get(identifiant)
        if job is None:
            return {
                "job_id": identifiant,
                "state": "unknown" if job_id else "idle",
                "progress": {},
                "started_at": None,
                "finished_at": None,
                "error": None,
            }
        etat = {
            "job_id": job["job_id"],
            "state": job["state"] or "idle",
            "progress": dict(job["progress"] or {}),
            "started_at": job.get("started_at"),
            "finished_at": job.get("finished_at"),
            "error": job.get("error"),
        }
        if etat["state"] in ("done", "cancelled") and job.get("result") is not None:
            etat["result"] = job["result"]
    return etat


def annuler_scan(job_id=None):
    """Demande l'annulation du scan en cours (ou de ``job_id``).

    Returns:
        dict: ``{cancelled, state, job_id}`` — ``cancelled`` est faux si aucun
        scan ne tourne pour ce job.
    """
    with _ETAT_LOCK:
        identifiant = job_id or _JOB_COURANT["id"]
        job = _JOBS.get(identifiant)
        en_cours = bool(job is not None and job.get("state") == "running")
        if en_cours:
            job["cancel"].set()
    return {
        "cancelled": en_cours,
        "state": "cancelling" if en_cours else "idle",
        "job_id": identifiant,
    }


def scan_synchrone(racines=None, *, min_size=MIN_SIZE_DEFAULT, base_path=None):
    """Scan bloquant (tests, scripts) : même sélection de racines que l'API."""
    racines_dispo = discover_roots(base_path)
    if racines:
        demandees = {str(item) for item in racines}
        selection = [
            racine
            for racine in racines_dispo
            if racine["id"] in demandees or racine["path"] in demandees
        ]
    else:
        selection = racines_dispo
    return scan_roots(selection, min_size=min_size)


# ── Actions sur les fichiers (confettis de sécurité : voir le module) ────


def _valider_fichier(chemin, racines):
    """Valide un chemin de FICHIER à modifier.

    Le chemin RENVOYÉ est le ``realpath`` — le chemin réellement validé. Les
    opérations doivent porter sur LUI, jamais sur l'``abspath`` d'origine :
    sinon un composant remplacé par un lien entre la validation et l'action
    ferait sortir l'opération des racines (TOCTOU).

    Returns:
        ``(chemin_reel, erreur)`` — ``erreur`` est ``None`` si le chemin est
        acceptable, sinon ``{"path", "code", "message"}``.
    """
    if not isinstance(chemin, str) or not chemin.strip():
        return None, {"path": str(chemin), "code": "chemin_vide", "message": "chemin vide"}
    if "\x00" in chemin:
        return None, {"path": chemin, "code": "chemin_invalide", "message": "caractère NUL"}
    absolu = os.path.abspath(chemin)
    try:
        reel = os.path.realpath(absolu)
    except OSError as exc:  # pragma: no cover - défense
        return None, {"path": absolu, "code": "chemin_invalide", "message": str(exc)}
    if not _est_dans_racines(reel, racines):
        return None, {
            "path": absolu,
            "code": "hors_racine",
            "message": "chemin hors des racines de modèles autorisées",
        }
    if os.path.islink(absolu) or os.path.islink(reel):
        return None, {
            "path": absolu,
            "code": "lien_symbolique",
            "message": "les liens symboliques ne sont pas modifiables",
        }
    if os.path.isdir(reel):
        return None, {
            "path": absolu,
            "code": "dossier",
            "message": "les dossiers ne peuvent pas être supprimés ni déplacés",
        }
    if not os.path.exists(reel):
        return None, {"path": absolu, "code": "introuvable", "message": "fichier introuvable"}
    if not os.path.isfile(reel):
        return None, {
            "path": absolu,
            "code": "pas_un_fichier",
            "message": "n'est pas un fichier ordinaire",
        }
    return reel, None


def _reverifier_avant_action(chemin_reel, racines):
    """Re-vérifie un chemin validé JUSTE AVANT l'action (anti-TOCTOU).

    Entre :func:`_valider_fichier` et ``unlink``/``rename``, un dossier du
    chemin peut avoir été remplacé par un lien symbolique. On recalcule donc
    le ``realpath`` : il doit être IDENTIQUE au chemin validé (aucun composant
    n'est un lien), ne plus être un lien lui-même, et rester — lui comme son
    dossier parent — dans les racines autorisées.

    Returns:
        ``(chemin_reel, erreur)``.
    """
    try:
        recalcule = os.path.realpath(chemin_reel)
        parent = os.path.realpath(os.path.dirname(chemin_reel))
    except OSError as exc:  # pragma: no cover - défense
        return None, {"path": chemin_reel, "code": "chemin_invalide", "message": str(exc)}
    if recalcule != chemin_reel or os.path.islink(chemin_reel):
        return None, {
            "path": chemin_reel,
            "code": "lien_symbolique",
            "message": "le chemin a changé pendant l'opération (lien symbolique)",
        }
    if not _est_dans_racines(recalcule, racines) or not _est_dans_racines(parent, racines):
        return None, {
            "path": chemin_reel,
            "code": "hors_racine",
            "message": "chemin hors des racines de modèles autorisées",
        }
    if not os.path.isfile(recalcule):
        return None, {"path": chemin_reel, "code": "introuvable", "message": "fichier introuvable"}
    return recalcule, None


def _reverifier_dossier_cible(dest_reel, racines):
    """Re-vérifie le dossier cible d'un déplacement (anti-TOCTOU)."""
    try:
        recalcule = os.path.realpath(dest_reel)
    except OSError as exc:  # pragma: no cover - défense
        return None, {"path": dest_reel, "code": "destination_invalide", "message": str(exc)}
    if recalcule != dest_reel or not _est_dans_racines(recalcule, racines):
        return None, {
            "path": dest_reel,
            "code": "destination_hors_racine",
            "message": "le dossier cible a changé pendant l'opération",
        }
    if not os.path.isdir(recalcule):
        return None, {
            "path": dest_reel,
            "code": "destination_absente",
            "message": "dossier cible introuvable",
        }
    return recalcule, None


def delete_files(chemins, *, purge=False, base_path=None, journal=None):
    """Supprime des FICHIERS des racines autorisées.

    Refus (collectés dans ``errors``, jamais d'exception) : chemin hors
    racine, dossier, lien symbolique, fichier introuvable, liste trop longue.

    Returns:
        dict : ``{deleted, freed, errors, purged}``.
    """
    resultat = {"deleted": [], "freed": 0, "errors": [], "purged": 0}
    if not isinstance(chemins, (list, tuple)):
        resultat["errors"].append(
            {"path": "", "code": "requete_invalide", "message": "liste de chemins attendue"}
        )
        return resultat
    if len(chemins) > MAX_DELETE_FILES:
        resultat["errors"].append(
            {
                "path": "",
                "code": "trop_de_fichiers",
                "message": f"au plus {MAX_DELETE_FILES} fichiers par requête",
            }
        )
        return resultat

    racines = allowed_roots(base_path)
    supprimes = []
    journalise = journal or logger.info
    for chemin in chemins:
        valide, erreur = _valider_fichier(chemin, racines)
        if erreur is not None:
            resultat["errors"].append(erreur)
            continue
        # L'action porte sur le chemin VALIDÉ (realpath), re-vérifié juste avant.
        reel, erreur = _reverifier_avant_action(valide, racines)
        if erreur is not None:
            resultat["errors"].append(erreur)
            continue
        try:
            taille = int(os.path.getsize(reel) or 0)
            os.remove(reel)
        except OSError as exc:
            resultat["errors"].append(
                {"path": reel, "code": _code_erreur(exc), "message": str(exc)}
            )
            continue
        resultat["deleted"].append(reel)
        resultat["freed"] += taille
        supprimes.append(reel)
        # Journal PAR FICHIER (chemin + taille, jamais de contenu).
        journalise("[AIH-Storage] supprimé: %s (%d o)", reel, taille)

    if purge and supprimes:
        resultat["purged"] = purge_model_knowledge(supprimes, base_path=base_path)

    journalise(
        "[AIH-Storage] suppression: %d fichier(s), %d o libérés, %d erreur(s)",
        len(resultat["deleted"]),
        resultat["freed"],
        len(resultat["errors"]),
    )
    for erreur in resultat["errors"]:
        logger.warning(
            "[AIH-Storage] suppression refusée (%s): %s", erreur.get("code"), erreur.get("path")
        )
    return resultat


def purge_model_knowledge(chemins, *, base_path=None, db_connect=None):
    """Retire les fiches ``model_knowledge`` des fichiers supprimés.

    Best-effort : toute erreur (base absente, table absente, verrou) est
    journalisée et rend ``0`` — la suppression des fichiers est déjà faite et
    ne doit pas être remise en cause.

    Returns:
        int: nombre de lignes ``models`` supprimées.
    """
    chemins = [chemin for chemin in (chemins or []) if chemin]
    if not chemins:
        return 0
    try:
        from aih.model_knowledge import canonical_model_path
    except Exception:  # pragma: no cover - défense
        return 0
    canoniques = []
    for chemin in chemins:
        try:
            canoniques.append(canonical_model_path(chemin, base_path))
        except Exception:
            continue
    if not canoniques:
        return 0

    connexion_ouverte = None
    try:
        if db_connect is not None:
            conn = db_connect()
        else:
            import holaf_database

            conn = holaf_database.open_own_connection()
            connexion_ouverte = conn
        marques = ",".join("?" for _ in canoniques)
        curseur = conn.cursor()
        curseur.execute(f"DELETE FROM models WHERE path_canon IN ({marques})", canoniques)
        supprime = curseur.rowcount if curseur.rowcount and curseur.rowcount > 0 else 0
        conn.commit()
        return int(supprime)
    except Exception as exc:
        logger.warning("[AIH-Storage] purge model_knowledge ignorée: %s", exc)
        return 0
    finally:
        if connexion_ouverte is not None:
            try:
                connexion_ouverte.close()
            except Exception:  # pragma: no cover - défense
                pass


def move_files(chemins, dest_dir, *, purge=False, base_path=None):
    """Déplace des FICHIERS vers ``dest_dir`` (dossier d'une racine autorisée).

    Refus : ``dest_dir`` hors racines / inexistant / pas un dossier, chemin
    source invalide (mêmes règles que :func:`delete_files`), cible déjà
    présente (JAMAIS d'écrasement), source et cible dans le même dossier.

    Purge ``model_knowledge`` : OPTIONNELLE et de MÊME forme que pour
    :func:`delete_files` (``purge=False`` par défaut, aucun effet de bord
    caché). Quand elle est demandée, ce sont les fiches des chemins
    SOURCES (déplacés) qui sont retirées : elles décrivent un emplacement qui
    n'existe plus. Le front l'active (``purge_cache: true``) comme pour la
    suppression.

    Returns:
        dict : ``{moved: [{from, to}], errors: [...], dest_dir, purged}``.
    """
    resultat = {"moved": [], "errors": [], "dest_dir": None, "purged": 0}
    if not isinstance(chemins, (list, tuple)):
        resultat["errors"].append(
            {"path": "", "code": "requete_invalide", "message": "liste de chemins attendue"}
        )
        return resultat
    if len(chemins) > MAX_MOVE_FILES:
        resultat["errors"].append(
            {
                "path": "",
                "code": "trop_de_fichiers",
                "message": f"au plus {MAX_MOVE_FILES} fichiers par requête",
            }
        )
        return resultat

    racines = allowed_roots(base_path)
    if not isinstance(dest_dir, str) or not dest_dir.strip():
        resultat["errors"].append(
            {"path": "", "code": "destination_invalide", "message": "dossier cible manquant"}
        )
        return resultat
    cible_reelle = os.path.realpath(os.path.abspath(dest_dir))
    if not _est_dans_racines(cible_reelle, racines):
        resultat["errors"].append(
            {
                "path": dest_dir,
                "code": "destination_hors_racine",
                "message": "le dossier cible est hors des racines autorisées",
            }
        )
        return resultat
    if not os.path.isdir(cible_reelle):
        resultat["errors"].append(
            {"path": dest_dir, "code": "destination_absente", "message": "dossier cible introuvable"}
        )
        return resultat
    resultat["dest_dir"] = cible_reelle

    for chemin in chemins:
        # Source : chemin VALIDÉ (realpath) puis re-vérifié juste avant l'action.
        source, erreur = _valider_fichier(chemin, racines)
        if erreur is not None:
            resultat["errors"].append(erreur)
            continue
        source, erreur = _reverifier_avant_action(source, racines)
        if erreur is not None:
            resultat["errors"].append(erreur)
            continue
        # Cible : dossier re-vérifié (il a pu devenir un lien pendant la boucle).
        dossier_cible, erreur = _reverifier_dossier_cible(cible_reelle, racines)
        if erreur is not None:
            resultat["errors"].append(erreur)
            continue
        cible = os.path.join(dossier_cible, os.path.basename(source))
        if os.path.normcase(os.path.dirname(source)) == os.path.normcase(dossier_cible):
            resultat["errors"].append(
                {
                    "path": source,
                    "code": "meme_dossier",
                    "message": "le fichier est déjà dans ce dossier",
                }
            )
            continue
        if os.path.islink(cible) or os.path.exists(cible):
            resultat["errors"].append(
                {"path": source, "code": "existe_deja", "message": f"cible déjà présente: {cible}"}
            )
            continue
        try:
            taille = int(os.path.getsize(source) or 0)
            shutil.move(source, cible)
        except OSError as exc:
            resultat["errors"].append(
                {"path": source, "code": _code_erreur(exc), "message": str(exc)}
            )
            continue
        resultat["moved"].append({"from": source, "to": cible})
        # Journal PAR FICHIER (chemins + taille, jamais de contenu).
        logger.info("[AIH-Storage] déplacé: %s → %s (%d o)", source, cible, taille)

    if purge and resultat["moved"]:
        resultat["purged"] = purge_model_knowledge(
            [deplacement["from"] for deplacement in resultat["moved"]], base_path=base_path
        )

    logger.info(
        "[AIH-Storage] déplacement: %d fichier(s) vers %s, %d erreur(s)",
        len(resultat["moved"]),
        cible_reelle,
        len(resultat["errors"]),
    )
    return resultat


# ── « Révéler le dossier » (best-effort, session graphique seulement) ────

#: Ouvreur de dossier disponibles sur un poste Linux avec session graphique.
_OPENERS = ("xdg-open", "gio")


def can_reveal():
    """Vrai si ce processus peut ouvrir un gestionnaire de fichiers local.

    Conditionné à une SESSION GRAPHIQUE (``DISPLAY`` ou ``WAYLAND_DISPLAY``) :
    dans un conteneur ComfyUI (le cas normal), il n'y en a pas et le bouton du
    panneau reste désactivé avec son explication.
    """
    if os.name != "posix":
        return False
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return False
    return any(shutil.which(opener) for opener in _OPENERS)


def reveal_path(chemin, *, base_path=None):
    """Ouvre le dossier CONTENANT ``chemin`` (réponse ``{ok, message}``)."""
    if not can_reveal():
        return {
            "ok": False,
            "message": "session graphique indisponible sur le serveur ComfyUI",
            "code": "indisponible",
        }
    racines = allowed_roots(base_path)
    if not isinstance(chemin, str) or not chemin.strip():
        return {"ok": False, "message": "chemin manquant", "code": "chemin_vide"}
    reel = os.path.realpath(os.path.abspath(chemin))
    if not _est_dans_racines(reel, racines):
        return {
            "ok": False,
            "message": "chemin hors des racines de modèles autorisées",
            "code": "hors_racine",
        }
    dossier = reel if os.path.isdir(reel) else os.path.dirname(reel)
    if not os.path.isdir(dossier):
        return {"ok": False, "message": "dossier introuvable", "code": "introuvable"}
    opener = next((candidat for candidat in _OPENERS if shutil.which(candidat)), None)
    if opener is None:  # pragma: no cover - couvert par can_reveal()
        return {"ok": False, "message": "aucun ouvreur disponible", "code": "indisponible"}
    argument = [opener, dossier]
    if opener == "gio":
        argument = ["gio", "open", dossier]
    try:
        subprocess.Popen(argument, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError as exc:
        return {"ok": False, "message": str(exc), "code": "echec"}
    logger.info("[AIH-Storage] révéler: %s", dossier)
    return {"ok": True, "message": dossier, "code": "ok"}


# ── Page autonome (onglet séparé, même skin — mécanisme de la galerie) ───

STORAGE_HTML = """
<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Stockage — AI Helper</title>
    <link rel="stylesheet" href="@@HOLAF_EXT_BASE@@/css/holaf_themes.css">
    <link rel="stylesheet" href="@@HOLAF_EXT_BASE@@/css/holaf_shared_panel.css">
    <link rel="stylesheet" href="@@HOLAF_EXT_BASE@@/css/holaf_storage_styles.css">
    <style>
        /* Même fond de page que la galerie autonome. On lit les variables de
           MODE directement (`--aih-bg` / `--aih-text`, posées sur <body> par
           `applyPersistedTheme`) : les alias `--holaf-*` sont résolus sur
           `:root`, donc l'héritage seul laisserait la page en sombre. */
        html, body { margin: 0; padding: 0; height: 100%; }
        body {
            background-color: var(--aih-bg, #1E1E1E);
            color: var(--aih-text, #E0E0E0);
            font-family: sans-serif;
            overflow: hidden;
        }
        /* Le panneau prend tout l'onglet : plus de fenêtre flottante. */
        body.holaf-standalone-mode #holaf-storage-panel {
            position: fixed !important;
            inset: 0 !important;
            top: 0 !important;
            left: 0 !important;
            transform: none !important;
            width: 100% !important;
            height: 100% !important;
            max-width: none !important;
            max-height: none !important;
            min-width: 0 !important;
            min-height: 0 !important;
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
        }
        body.holaf-standalone-mode .holaf-resize-handle { display: none !important; }
        body.holaf-standalone-mode .holaf-utility-close-button { display: none !important; }
    </style>
</head>
<body>
    <script>window.HOLAF_EXT_BASE = "@@HOLAF_EXT_BASE@@";</script>
    <script type="module">
        import { initStandaloneStorage } from '@@HOLAF_EXT_BASE@@/holaf_storage.js';
        initStandaloneStorage();
    </script>
</body>
</html>
""".replace("@@HOLAF_EXT_BASE@@", EXTENSION_ASSET_BASE)


# ── Routes HTTP ──────────────────────────────────────────────────────────


def enregistrer_routes(r):
    """Enregistre le groupe « storage » sur ``r`` (PromptServer ou RouteTableDef).

    Returns:
        int: nombre de routes enregistrées (8).
    """
    import asyncio

    def _erreur(message, status, code=None):
        corps = {"error": message}
        if code:
            corps["code"] = code
        return web.json_response(corps, status=status, headers={"Cache-Control": "no-store"})

    async def _corps_json(request):
        """Corps JSON de la requête (``{}`` si vide) — jamais d'exception."""
        try:
            data = await request.json()
        except Exception:
            return None
        return data if isinstance(data, dict) else None

    def _est_json(request):
        """Vrai si la requête déclare ``Content-Type: application/json``.

        Contrôle exigé par les routes DESTRUCTRICES : une page tierce peut
        POSTer en ``text/plain`` (mode ``no-cors``) sans préflight CORS, ce qui
        contourne la même-origine ; exiger le type JSON rend cette requête
        Cross-Origin refusée par le navigateur (415 ici).
        """
        return (request.content_type or "").lower() == "application/json"

    # ── 1. Racines + capacités ──────────────────────────────────────────
    @r.get("/aih/storage/roots")
    async def aih_storage_roots_route(request):
        try:
            racines = await asyncio.get_running_loop().run_in_executor(
                None, discover_roots, None
            )
        except Exception as exc:
            logger.warning("[AIH-Storage] découverte des racines impossible: %s", exc)
            return _erreur("racines de modèles indisponibles", 503, "decouverte_impossible")
        return web.json_response(
            {
                "roots": racines,
                "capabilities": {
                    "reveal": can_reveal(),
                    "delete": True,
                    "move": True,
                    "min_size_default": MIN_SIZE_DEFAULT,
                    "max_delete_files": MAX_DELETE_FILES,
                    "max_move_files": MAX_MOVE_FILES,
                },
            },
            headers={"Cache-Control": "no-store"},
        )

    # ── 2. Scan (asynchrone : job + progression ; cache court) ──────────
    @r.post("/aih/storage/scan")
    async def aih_storage_scan_route(request):
        data = await _corps_json(request)
        if data is None:
            return _erreur("corps JSON invalide", 400, "json_invalide")
        racines = data.get("roots")
        if racines is not None and not isinstance(racines, list):
            return _erreur("'roots' doit être une liste", 400, "requete_invalide")
        try:
            min_size = int(data.get("min_size", MIN_SIZE_DEFAULT))
        except (TypeError, ValueError):
            return _erreur("'min_size' doit être un entier", 400, "requete_invalide")
        force = bool(data.get("force"))
        attendre = bool(data.get("wait"))
        try:
            etat = await asyncio.get_running_loop().run_in_executor(
                None,
                lambda: demarrer_scan(racines, min_size=min_size, force=force),
            )
        except ScanConcurrent:
            return _erreur("un scan est déjà en cours", 409, "scan_en_cours")
        except Exception as exc:
            logger.exception("[AIH-Storage] démarrage du scan impossible: %s", exc)
            return _erreur("scan impossible", 500, "scan_impossible")
        if attendre and etat.get("result") is None and etat.get("state") == "running":
            # Attente BORNÉE : le front interroge déjà /scan/status.
            job_id = etat.get("job_id")
            boucle = asyncio.get_running_loop()
            fin = time.monotonic() + SCAN_WAIT_MAX_S
            while time.monotonic() < fin:
                await asyncio.sleep(0.15)
                etat = await boucle.run_in_executor(None, etat_scan, job_id)
                if etat.get("state") != "running":
                    break
        statut = 200 if etat.get("result") is not None else 202
        return web.json_response(etat, status=statut, headers={"Cache-Control": "no-store"})

    @r.get("/aih/storage/scan/status")
    async def aih_storage_scan_status_route(request):
        job_id = request.query.get("job") or None
        try:
            etat = await asyncio.get_running_loop().run_in_executor(None, etat_scan, job_id)
        except Exception as exc:  # pragma: no cover - défense
            logger.warning("[AIH-Storage] état de scan illisible: %s", exc)
            return _erreur("état de scan indisponible", 503, "etat_indisponible")
        return web.json_response(etat, headers={"Cache-Control": "no-store"})

    @r.post("/aih/storage/scan/cancel")
    async def aih_storage_scan_cancel_route(request):
        # Le job à annuler est optionnel (query ``?job=`` ou corps JSON).
        job_id = request.query.get("job") or None
        if job_id is None:
            data = await _corps_json(request) or {}
            candidat = data.get("job") or data.get("job_id")
            job_id = str(candidat) if candidat else None
        return web.json_response(
            annuler_scan(job_id), headers={"Cache-Control": "no-store"}
        )

    # ── 3. Suppression ──────────────────────────────────────────────────
    @r.post("/aih/storage/delete")
    async def aih_storage_delete_route(request):
        if not _est_json(request):
            return _erreur(
                "Content-Type application/json requis", 415, "content_type_invalide"
            )
        data = await _corps_json(request)
        if data is None:
            return _erreur("corps JSON invalide", 400, "json_invalide")
        chemins = data.get("paths")
        if not isinstance(chemins, list):
            return _erreur("'paths' doit être une liste", 400, "requete_invalide")
        if len(chemins) > MAX_DELETE_FILES:
            return _erreur(
                f"au plus {MAX_DELETE_FILES} fichiers par requête", 400, "trop_de_fichiers"
            )
        purge = bool(data.get("purge_cache"))
        resultat = await asyncio.get_running_loop().run_in_executor(
            None, lambda: delete_files(chemins, purge=purge)
        )
        return web.json_response(resultat, headers={"Cache-Control": "no-store"})

    # ── 4. Déplacement ──────────────────────────────────────────────────
    @r.post("/aih/storage/move")
    async def aih_storage_move_route(request):
        if not _est_json(request):
            return _erreur(
                "Content-Type application/json requis", 415, "content_type_invalide"
            )
        data = await _corps_json(request)
        if data is None:
            return _erreur("corps JSON invalide", 400, "json_invalide")
        chemins = data.get("paths")
        dest = data.get("dest_dir") or data.get("dest")
        if not isinstance(chemins, list):
            return _erreur("'paths' doit être une liste", 400, "requete_invalide")
        if not isinstance(dest, str) or not dest.strip():
            return _erreur("'dest_dir' manquant", 400, "requete_invalide")
        if len(chemins) > MAX_MOVE_FILES:
            return _erreur(
                f"au plus {MAX_MOVE_FILES} fichiers par requête", 400, "trop_de_fichiers"
            )
        purge = bool(data.get("purge_cache"))
        resultat = await asyncio.get_running_loop().run_in_executor(
            None, lambda: move_files(chemins, dest, purge=purge)
        )
        return web.json_response(resultat, headers={"Cache-Control": "no-store"})

    # ── 5. Révéler le dossier (best-effort) ─────────────────────────────
    @r.post("/aih/storage/reveal")
    async def aih_storage_reveal_route(request):
        data = await _corps_json(request)
        if data is None:
            return _erreur("corps JSON invalide", 400, "json_invalide")
        chemin = data.get("path")
        resultat = await asyncio.get_running_loop().run_in_executor(
            None, lambda: reveal_path(chemin)
        )
        return web.json_response(resultat, headers={"Cache-Control": "no-store"})

    # ── 6. Page autonome (même mécanisme que GET /holaf/view) ───────────
    @r.get("/aih/storage/view")
    async def aih_storage_view_route(request):
        return web.Response(text=STORAGE_HTML, content_type="text/html")

    return 8

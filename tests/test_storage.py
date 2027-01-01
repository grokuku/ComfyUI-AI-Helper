"""Outil « Stockage » (équivalent WinDirStat) — verrous du backend.

Le panneau ``Stockage`` lit les racines de modèles de ComfyUI et sait
SUPPRIMER / DÉPLACER des fichiers : ces tests sont donc autant des tests de
contrat HTTP que des garde-fous de sécurité.

Ce que ce fichier verrouille :

  1. DÉCOUVERTE DES RACINES : ``models/`` (source ``base``) + les dossiers de
     ``extra_model_paths.yaml`` (source ``extra_model_paths``, catégories
     associées), y compris quand le YAML est lu par le parseur de repli
     (sans PyYAML) ; CHAQUE dossier déclaré est une racine — aucun ancêtre
     commun n'est déduit (``os.path.commonpath`` de deux arbres différents
     valait « / », ce qui rendait TOUT fichier supprimable) ;
  2. SCAN : tailles / dates / catégories, agrégats par dossier, filtrage des
     fichiers < 1 Mio (paramétrable), ERREUR PAR RACINE (EACCES sur une
     racine ⇒ le reste du scan reste exploitable), bornes (fichiers, NŒUDS,
     erreurs ⇒ marqueur ``ETRONQUE``) et progression multi-racines (index de
     la racine en cours) ; la racine inexistante est signalée sans faire
     échouer le scan ;
  3. SUPPRESSION : refus d'un chemin hors racine, d'un DOSSIER, d'un LIEN
     SYMBOLIQUE qui sort de la racine, d'un LIEN INTERMÉDIAIRE
     (``models/lien → /ailleurs``), d'un lien apparu ENTRE la validation et
     l'action (TOCTOU), d'une liste trop longue ; suppression acceptée ⇒
     ``{deleted, freed, errors}`` exacts ; journal PAR FICHIER ; purge
     ``model_knowledge`` best-effort (base inaccessible ⇒ 0, jamais d'échec) ;
  4. DÉPLACEMENT : OK (le fichier arrive dans la cible), refus d'une cible
     hors racine, refus d'écrasement, refus d'un lien apparu pendant
     l'opération, purge ``model_knowledge`` optionnelle (même option que
     delete) ;
  5. SCANS CONCURRENTS : un Event d'annulation PAR job, remplacement propre
     du scan précédent (annulé puis attendu), 409 si l'ancien ne s'arrête pas ;
  6. ROUTES HTTP RÉELLES (app aiohttp + ``TestClient``) : ``GET
     /aih/storage/roots``, ``POST /aih/storage/scan``, ``POST
     /aih/storage/delete``, ``POST /aih/storage/move``, ``POST
     /aih/storage/reveal`` et la page autonome ``GET /aih/storage/view``
     (mêmes CSS que le panneau : identité de skin) ; les routes destructrices
     exigent ``Content-Type: application/json`` (sinon 415) ;
  7. AUCUNE authentification ajoutée (contrat ``tests/test_no_password.py``).

Usage : cd /tmp && /projects/AI-Helper/.venv/bin/python -m pytest \\
            tests/test_storage.py --import-mode=importlib --rootdir=tests -q
"""

import asyncio
import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
for _path in (str(PACKAGE_DIR), str(PACKAGE_DIR / "tests")):
    if _path not in sys.path:
        sys.path.insert(0, _path)

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from aih import storage  # noqa: E402

MIO = 1024 * 1024


# ── Harnais ──────────────────────────────────────────────────────────────


def _build_app(monkeypatch, base_path):
    """App aiohttp réelle : le groupe « storage » du pack, racines sur ``base_path``.

    ``discover_roots`` est figé sur le ``base_path`` du test : sans cela, la
    découverte chercherait ``folder_paths`` (absent ici) et les tests ne
    seraient pas rejouables.
    """
    orig = storage.discover_roots
    monkeypatch.setattr(
        storage,
        "discover_roots",
        lambda base_path_arg=None, **kwargs: orig(base_path, **kwargs),
    )
    routes = web.RouteTableDef()
    storage.enregistrer_routes(routes)
    application = web.Application()
    application.add_routes(routes)
    return application


@pytest.fixture()
def arbre(tmp_path):
    """Faux ``ComfyUI/models`` : deux catégories + fichiers de tailles connues."""
    models = tmp_path / "models"
    (models / "checkpoints").mkdir(parents=True)
    (models / "loras" / "sdxl").mkdir(parents=True)
    (models / "vae").mkdir(parents=True)
    (models / "embeddings").mkdir(parents=True)

    (models / "checkpoints" / "gros.safetensors").write_bytes(b"x" * (3 * MIO))
    (models / "checkpoints" / "vieux.ckpt").write_bytes(b"x" * (2 * MIO))
    (models / "loras" / "sdxl" / "style.safetensors").write_bytes(b"x" * (2 * MIO))
    (models / "vae" / "vae.safetensors").write_bytes(b"x" * (2 * MIO))
    (models / "embeddings" / "petit.txt").write_bytes(b"x" * 1024)  # < 1 Mio
    return tmp_path


def _client(build_app, scenario):
    async def run(app):
        client = TestClient(TestServer(app))
        await client.start_server()
        try:
            await scenario(client)
        finally:
            await client.close()

    return asyncio.run(run(build_app()))


# ── 1. Découverte des racines ───────────────────────────────────────────


def test_discover_roots_base_plus_extra_yaml(tmp_path):
    base = tmp_path / "ComfyUI"
    (base / "models" / "checkpoints").mkdir(parents=True)
    extra = tmp_path / "data" / "models"
    (extra / "loras").mkdir(parents=True)
    (extra / "checkpoints").mkdir(parents=True)
    yaml_text = (
        "comfyui:\n"
        "    base_path: %s\n"
        "    checkpoints: models/checkpoints\n"
        "    loras: models/loras\n" % (tmp_path / "data")
    )
    racines = storage.discover_roots(base_path=str(base), yaml_text=yaml_text)

    sources = [racine["source"] for racine in racines]
    assert sources == ["base", "extra_model_paths", "extra_model_paths"], "base d'abord, puis extra"

    racine_base = racines[0]
    assert racine_base["path"] == str(base / "models")
    assert racine_base["label"] == "models/"
    assert racine_base["exists"] is True
    assert "checkpoints" in racine_base["categories"]

    # CHAQUE dossier DÉCLARÉ est une racine : aucune remontée à un ancêtre
    # commun (façon dont « / » devenait une racine autorisée, cf. le test
    # « arbres différents » plus bas).
    extras = {racine["path"]: racine for racine in racines if racine["source"] == "extra_model_paths"}
    assert set(extras) == {str(extra / "checkpoints"), str(extra / "loras")}
    assert extras[str(extra / "checkpoints")]["categories"] == ["checkpoints"]
    assert extras[str(extra / "checkpoints")]["entry"] == "comfyui"
    assert extras[str(extra / "loras")]["categories"] == ["loras"]
    assert extras[str(extra / "loras")]["id"] == os.path.abspath(str(extra / "loras"))


def test_discover_roots_yaml_sans_pyyaml(monkeypatch, tmp_path):
    """Le parseur de REPLI (sans PyYAML) lit les blocs ``|`` du vrai fichier."""
    base = tmp_path / "ComfyUI"
    (base / "models").mkdir(parents=True)
    extra = tmp_path / "data"
    (extra / "models" / "loras").mkdir(parents=True)
    (extra / "models" / "vae").mkdir(parents=True)
    yaml_text = (
        "a111:\n"
        "    base_path: %s\n"
        "    loras: |\n"
        "        models/loras\n"
        "    vae: models/vae\n" % extra
    )
    sections = storage._parse_extra_paths_sans_yaml(yaml_text)
    assert [section["name"] for section in sections] == ["a111"]
    assert sections[0]["values"]["base_path"] == str(extra)

    racines = storage.discover_roots(base_path=str(base), yaml_text=yaml_text, yaml_loader=None)
    extra_roots = {r["path"]: r for r in racines if r["source"] == "extra_model_paths"}
    assert set(extra_roots) == {str(extra / "models" / "loras"), str(extra / "models" / "vae")}
    assert extra_roots[str(extra / "models" / "loras")]["categories"] == ["loras"]
    assert extra_roots[str(extra / "models" / "vae")]["categories"] == ["vae"]


def test_discover_roots_racine_absente_signalee(tmp_path):
    base = tmp_path / "ComfyUI"
    (base / "models").mkdir(parents=True)
    yaml_text = "disque:\n    checkpoints: %s\n" % (tmp_path / "absent")
    racines = storage.discover_roots(base_path=str(base), yaml_text=yaml_text)
    extra = [r for r in racines if r["source"] == "extra_model_paths"][0]
    assert extra["exists"] is False, "une racine absente est listée MAIS marquée inexistante"


def test_extra_yaml_lu_depuis_le_disque(tmp_path):
    """Chemin réel : ``<base>/extra_model_paths.yaml`` est lu sur le disque."""
    base = tmp_path / "ComfyUI"
    (base / "models").mkdir(parents=True)
    extra = tmp_path / "data"
    (extra / "models" / "loras").mkdir(parents=True)
    (extra / "models" / "vae").mkdir(parents=True)
    (base / "extra_model_paths.yaml").write_text(
        "data:\n    base_path: %s\n    loras: models/loras\n    vae: models/vae\n" % extra,
        encoding="utf-8",
    )
    racines = storage.discover_roots(base_path=str(base))
    extras = {r["path"] for r in racines if r["source"] == "extra_model_paths"}
    assert extras == {str(extra / "models" / "loras"), str(extra / "models" / "vae")}, (
        "chaque dossier déclaré dans le YAML est une racine (aucun ancêtre déduit)"
    )


def test_discover_racines_arbres_differents_jamais_d_ancetre_commun(tmp_path):
    """Deux arbres différents dans UNE section ⇒ « / » n'est JAMAIS une racine.

    ``os.path.commonpath`` de ``/mnt/disk1/ckpt`` et ``/home/alice/loras`` vaut
    ``/`` : ``_est_dans_racines`` acceptait alors TOUT chemin du disque
    (suppression de ``~/.ssh/id_rsa`` incluse).
    """
    base = tmp_path / "ComfyUI"
    (base / "models").mkdir(parents=True)
    arbre1 = tmp_path / "disk1"
    arbre2 = tmp_path / "ailleurs"
    (arbre1 / "ckpt").mkdir(parents=True)
    (arbre2 / "loras").mkdir(parents=True)
    (base / "extra_model_paths.yaml").write_text(
        "melange:\n    checkpoints: %s\n    loras: %s\n" % (arbre1 / "ckpt", arbre2 / "loras"),
        encoding="utf-8",
    )

    racines = storage.discover_roots(base_path=str(base))
    extras = {r["path"] for r in racines if r["source"] == "extra_model_paths"}
    assert extras == {str(arbre1 / "ckpt"), str(arbre2 / "loras")}

    autorisees = storage.allowed_roots(base_path=str(base))
    assert "/" not in autorisees, "« / » ne doit JAMAIS être une racine autorisée"
    assert str(tmp_path) not in autorisees, "aucun ancêtre commun n'est déduit"

    # Un fichier voisin des arbres déclarés n'est pas supprimable.
    voisin = tmp_path / "secret.txt"
    voisin.write_bytes(b"x" * 16)
    resultat = storage.delete_files([str(voisin)], base_path=str(base))
    assert resultat["deleted"] == []
    assert resultat["errors"][0]["code"] == "hors_racine"
    assert voisin.exists(), "le fichier voisin est INTACT"
    assert Path("/etc/passwd").exists()


def test_allowed_roots_refuse_toujours_la_racine_de_volume(monkeypatch):
    """Défense en profondeur : même découverte forcée sur « / » est refusée."""
    monkeypatch.setattr(
        storage,
        "discover_roots",
        lambda *a, **k: [
            {
                "id": "/",
                "label": "/",
                "path": "/",
                "source": "extra_model_paths",
                "entry": "force",
                "categories": [],
            }
        ],
    )
    assert storage.allowed_roots(base_path="/tmp") == []


# ── 2. Catégorisation ───────────────────────────────────────────────────


def test_categories_deduites_du_dossier_et_de_l_extension():
    assert storage.category_of(("checkpoints",), "flux.safetensors") == "safetensors"
    assert storage.category_of(("checkpoints",), "sd15.ckpt") == "ckpt"
    assert storage.category_of(("LLM",), "qwen.gguf") == "gguf"
    assert storage.category_of(("clip_vision",), "pytorch_model.bin") == "pytorch_model.bin"
    assert storage.category_of(("ipadapter",), "truc.bin") == "bin"
    # Le DOSSIER prime sur l'extension (une LoRA est un .safetensors).
    assert storage.category_of(("loras", "sdxl"), "style.safetensors") == "lora"
    assert storage.category_of(("vae",), "ae.safetensors") == "vae"
    assert storage.category_of(("autre",), "notes.txt") == "other"


# ── 3. Scan ─────────────────────────────────────────────────────────────


def test_scan_tailles_categories_et_agregats(arbre):
    racines = storage.discover_roots(base_path=str(arbre))
    resultat = storage.scan_roots(racines)

    assert resultat["total"] == 9 * MIO, "3 + 2 + 2 + 2 Mio, le fichier de 1 Kio est ignoré"
    assert resultat["file_count"] == 4
    assert resultat["categories"]["safetensors"] == 3 * MIO
    assert resultat["categories"]["ckpt"] == 2 * MIO
    assert resultat["categories"]["lora"] == 2 * MIO
    assert resultat["categories"]["vae"] == 2 * MIO

    racine = resultat["roots"][0]
    assert racine["total"] == 9 * MIO
    assert racine["file_count"] == 4
    assert racine["errors"] == []

    # Arborescence : dossiers triés par taille décroissante, fichiers idem.
    noeud = resultat["tree"]["children"][0]["children"][0]
    assert noeud["name"] == "checkpoints"
    assert noeud["size"] == 5 * MIO
    assert [c["name"] for c in noeud["children"]] == ["gros.safetensors", "vieux.ckpt"]
    assert noeud["children"][0]["kind"] == "file"
    assert noeud["children"][0]["category"] == "safetensors"
    assert noeud["children"][0]["mtime"] > 0


def test_scan_ignore_les_petits_fichiers_selon_le_parametre(arbre):
    racines = storage.discover_roots(base_path=str(arbre))
    tout = storage.scan_roots(racines, min_size=0)
    assert tout["file_count"] == 5, "avec min_size=0 le fichier de 1 Kio est compté"
    assert tout["total"] == 9 * MIO + 1024


def test_scan_erreur_par_racine_sans_casser_le_reste(tmp_path, monkeypatch):
    base = tmp_path / "ComfyUI"
    (base / "models" / "checkpoints").mkdir(parents=True)
    (base / "models" / "checkpoints" / "ok.safetensors").write_bytes(b"x" * (2 * MIO))
    protege = tmp_path / "protege"
    (protege / "vae").mkdir(parents=True)
    (protege / "vae" / "cache.safetensors").write_bytes(b"x" * (3 * MIO))

    racines = [
        {"id": str(base / "models"), "label": "models/", "path": str(base / "models"),
         "source": "base", "entry": None, "categories": ["checkpoints"]},
        {"id": str(protege), "label": "protege/", "path": str(protege),
         "source": "extra_model_paths", "entry": "data", "categories": ["vae"]},
    ]

    vrai_scandir = os.scandir

    def scandir_avec_eacces(chemin):
        if os.path.normcase(str(chemin)) == os.path.normcase(str(protege)):
            raise PermissionError(13, "Permission denied", str(chemin))
        return vrai_scandir(chemin)

    monkeypatch.setattr(os, "scandir", scandir_avec_eacces)
    resultat = storage.scan_roots(racines)

    assert resultat["total"] == 2 * MIO, "la racine en erreur ne fait pas échouer le scan"
    assert resultat["file_count"] == 1
    en_erreur = [r for r in resultat["roots"] if r["id"] == str(protege)][0]
    assert en_erreur["errors"] and en_erreur["errors"][0]["code"] == "EACCES"
    assert any(e["code"] == "EACCES" for e in resultat["errors"])
    assert resultat["roots"][0]["total"] == 2 * MIO


def test_scan_racine_inexistante(tmp_path):
    racines = [
        {"id": str(tmp_path / "absent"), "label": "absent/", "path": str(tmp_path / "absent"),
         "source": "extra_model_paths", "entry": "data", "categories": []},
    ]
    resultat = storage.scan_roots(racines)
    assert resultat["total"] == 0
    assert resultat["roots"][0]["exists"] is False
    assert resultat["errors"][0]["code"] == "ENOENT"


def test_scan_borne_le_nombre_de_noeuds(arbre, monkeypatch):
    """Un plafond de NŒUDS (pas seulement de fichiers) + marqueur ETRONQUE."""
    monkeypatch.setattr(storage, "MAX_SCAN_NODES", 3)
    racines = storage.discover_roots(base_path=str(arbre))
    resultat = storage.scan_roots(racines, min_size=0)
    assert resultat["truncated"] is True, "le scan est marqué tronqué"
    assert any(e["code"] == "ETRONQUE" for e in resultat["errors"]), "marqueur ETRONQUE"
    assert resultat["file_count"] < 5, "les fichiers au-delà du plafond sont ignorés"


def test_scan_borne_le_nombre_d_erreurs(monkeypatch):
    """Le carnet d'erreurs est plafonné (une arborescence EACCES peut être énorme)."""
    monkeypatch.setattr(storage, "MAX_SCAN_ERRORS", 2)
    ctx = {"errors": [], "truncated": False, "erreurs_pleines": False}
    for index in range(10):
        storage._ajouter_erreur(
            ctx, {"path": f"/x/{index}", "code": "EACCES", "message": "refusé"}
        )
    assert [erreur["code"] for erreur in ctx["errors"]] == ["EACCES", "EACCES", "ETRONQUE"]
    assert ctx["truncated"] is True


def test_progression_multi_racines_suit_l_index(tmp_path):
    """La progression porte l'index de la racine EN COURS (pas toujours 0)."""
    racines = []
    for nom in ("a", "b"):
        dossier = tmp_path / nom
        dossier.mkdir()
        for index in range(30):  # 25 fichiers déclenchent un progrès
            (dossier / f"f{index}.bin").write_bytes(b"x" * 16)
        racines.append(
            {
                "id": str(dossier),
                "label": f"{nom}/",
                "path": str(dossier),
                "source": "extra_model_paths",
                "entry": "test",
                "categories": [],
            }
        )
    vus = []
    storage.scan_roots(racines, min_size=0, progress=lambda ctx: vus.append(ctx["root_index"]))
    assert 0 in vus and 1 in vus, "l'index de la racine en cours est transmis"
    assert vus == sorted(vus), "l'index ne recule jamais"
    assert storage._progression_estimee(
        {"file_count": 0, "bytes": 0, "current": ""}, 2, 1, time.time()
    )["pct"] >= 50, "une racine sur deux terminée = au moins 50 %"


# ── 4. Suppression (garde-fous) ─────────────────────────────────────────


def test_delete_ok_et_freed(arbre):
    cible = arbre / "models" / "checkpoints" / "gros.safetensors"
    resultat = storage.delete_files([str(cible)], base_path=str(arbre))
    assert resultat["deleted"] == [str(cible)]
    assert resultat["freed"] == 3 * MIO
    assert resultat["errors"] == []
    assert not cible.exists()


def test_delete_refuse_un_chemin_hors_racine(arbre, tmp_path):
    dehors = tmp_path / "secret.txt"
    dehors.write_bytes(b"x" * 10)
    resultat = storage.delete_files([str(dehors)], base_path=str(arbre))
    assert resultat["deleted"] == []
    assert resultat["freed"] == 0
    assert resultat["errors"][0]["code"] == "hors_racine"
    assert dehors.exists(), "le fichier hors racine est INTACT"


def test_delete_refuse_une_traversee_par_dotdot(arbre, tmp_path):
    dehors = tmp_path / "secret.txt"
    dehors.write_bytes(b"x" * 10)
    ruse = str(arbre / "models" / ".." / ".." / "secret.txt")
    resultat = storage.delete_files([ruse], base_path=str(arbre))
    assert resultat["deleted"] == []
    assert resultat["errors"][0]["code"] == "hors_racine"
    assert dehors.exists()


def test_delete_refuse_un_dossier(arbre):
    dossier = arbre / "models" / "checkpoints"
    resultat = storage.delete_files([str(dossier)], base_path=str(arbre))
    assert resultat["deleted"] == []
    assert resultat["errors"][0]["code"] == "dossier"
    assert dossier.is_dir()


def test_delete_refuse_un_symlink_qui_sort(arbre, tmp_path):
    dehors = tmp_path / "secret.txt"
    dehors.write_bytes(b"x" * 4096)
    lien = arbre / "models" / "checkpoints" / "raccourci.safetensors"
    lien.symlink_to(dehors)

    resultat = storage.delete_files([str(lien)], base_path=str(arbre))
    assert resultat["deleted"] == []
    codes = {erreur["code"] for erreur in resultat["errors"]}
    assert codes & {"hors_racine", "lien_symbolique"}, "un lien sortant est refusé"
    assert dehors.exists(), "la cible du lien est INTACTE"
    assert lien.is_symlink(), "le lien lui-même n'est pas supprimé"


def test_delete_refuse_un_symlink_interne(arbre):
    """Même un lien DANS la racine n'est pas supprimé (règle simple et sûre)."""
    source = arbre / "models" / "checkpoints" / "gros.safetensors"
    lien = arbre / "models" / "loras" / "alias.safetensors"
    lien.symlink_to(source)
    resultat = storage.delete_files([str(lien)], base_path=str(arbre))
    assert resultat["deleted"] == []
    assert resultat["errors"][0]["code"] == "lien_symbolique"
    assert source.exists()


def test_delete_refuse_une_liste_trop_longue(arbre):
    chemins = [str(arbre / "models" / "checkpoints" / "gros.safetensors")] * (
        storage.MAX_DELETE_FILES + 1
    )
    resultat = storage.delete_files(chemins, base_path=str(arbre))
    assert resultat["deleted"] == []
    assert resultat["errors"][0]["code"] == "trop_de_fichiers"
    assert (arbre / "models" / "checkpoints" / "gros.safetensors").exists()


def test_delete_refuse_un_lien_symbolique_intermediaire(arbre, tmp_path):
    """``models/lien → /ailleurs`` : le realpath sort des racines ⇒ refus."""
    dehors = tmp_path / "ailleurs"
    dehors.mkdir()
    (dehors / "secret.txt").write_bytes(b"x" * 128)
    lien = arbre / "models" / "lien"
    lien.symlink_to(dehors)

    resultat = storage.delete_files([str(lien / "secret.txt")], base_path=str(arbre))
    assert resultat["deleted"] == []
    assert resultat["errors"][0]["code"] == "hors_racine"
    assert (dehors / "secret.txt").exists(), "la cible du lien est INTACTE"


def test_delete_refuse_un_symlink_apparu_apres_la_validation(arbre, tmp_path, monkeypatch):
    """TOCTOU : le dossier validé devient un lien AVANT la suppression."""
    cible = arbre / "models" / "checkpoints" / "gros.safetensors"
    dehors = tmp_path / "ailleurs"
    dehors.mkdir()
    (dehors / "gros.safetensors").write_bytes(b"y" * 4096)
    vrai_valider = storage._valider_fichier

    def valider_puis_echanger(chemin, racines):
        resultat = vrai_valider(chemin, racines)
        dossier = arbre / "models" / "checkpoints"
        if dossier.is_dir() and not dossier.is_symlink():
            dossier.rename(arbre / "models" / "checkpoints_bak")
            dossier.symlink_to(dehors)
        return resultat

    monkeypatch.setattr(storage, "_valider_fichier", valider_puis_echanger)
    resultat = storage.delete_files([str(cible)], base_path=str(arbre))
    assert resultat["deleted"] == []
    assert {e["code"] for e in resultat["errors"]} & {"lien_symbolique", "hors_racine"}
    assert (dehors / "gros.safetensors").read_bytes() == b"y" * 4096, "fichier hors racine INTACT"
    assert (arbre / "models" / "checkpoints_bak" / "gros.safetensors").exists()


def test_delete_journalise_chaque_fichier(arbre):
    """Journal PAR FICHIER : chemin + taille, jamais de contenu."""
    cible = arbre / "models" / "checkpoints" / "gros.safetensors"
    lignes = []
    storage.delete_files(
        [str(cible)],
        base_path=str(arbre),
        journal=lambda message, *args: lignes.append(message % args if args else message),
    )
    assert any(
        "supprimé:" in ligne and str(cible) in ligne and "o)" in ligne for ligne in lignes
    ), "une ligne par fichier supprimé"


def test_delete_avec_purge_del_egue_le_cache_de_connaissances(arbre, monkeypatch):
    """``purge_cache`` transmet les fichiers supprimés à la purge."""
    cible = arbre / "models" / "checkpoints" / "gros.safetensors"
    vus = []
    monkeypatch.setattr(
        storage, "purge_model_knowledge", lambda chemins, **kw: vus.append(list(chemins)) or 1
    )
    resultat = storage.delete_files([str(cible)], purge=True, base_path=str(arbre))
    assert resultat["deleted"] == [str(cible)]
    assert resultat["purged"] == 1
    assert vus == [[str(cible)]], "la purge reçoit les fichiers réellement supprimés"


def test_purge_model_knowledge_appelle_le_delete_sql_et_ne_leve_jamais(arbre):
    appels = {}

    class _Curseur:
        rowcount = 2

        def execute(self, sql, params):
            appels["sql"] = sql
            appels["params"] = list(params)

    class _Conn:
        def cursor(self):
            return _Curseur()

        def commit(self):
            appels["commit"] = True

        def close(self):
            appels["close"] = True

    chemins = [str(arbre / "models" / "vae" / "vae.safetensors")]
    assert storage.purge_model_knowledge(chemins, base_path=str(arbre), db_connect=_Conn) == 2
    assert appels["sql"].startswith("DELETE FROM models WHERE path_canon IN")
    assert appels["commit"] is True

    # Base injoignable ⇒ 0, jamais d'exception (la suppression est déjà faite).
    def _boom():
        raise RuntimeError("base verrouillée")

    assert storage.purge_model_knowledge(chemins, base_path=str(arbre), db_connect=_boom) == 0
    assert storage.purge_model_knowledge([], base_path=str(arbre)) == 0


# ── 5. Déplacement ──────────────────────────────────────────────────────


def test_move_ok(arbre):
    source = arbre / "models" / "checkpoints" / "vieux.ckpt"
    cible_dir = arbre / "models" / "loras"
    resultat = storage.move_files([str(source)], str(cible_dir), base_path=str(arbre))
    assert resultat["errors"] == []
    assert resultat["moved"] == [{"from": str(source), "to": str(cible_dir / "vieux.ckpt")}]
    assert (cible_dir / "vieux.ckpt").exists()
    assert not source.exists()


def test_move_refuse_une_cible_hors_racine(arbre, tmp_path):
    source = arbre / "models" / "checkpoints" / "vieux.ckpt"
    dehors = tmp_path / "ailleurs"
    dehors.mkdir()
    resultat = storage.move_files([str(source)], str(dehors), base_path=str(arbre))
    assert resultat["moved"] == []
    assert resultat["errors"][0]["code"] == "destination_hors_racine"
    assert source.exists()


def test_move_refuse_d_ecraser(arbre):
    source = arbre / "models" / "checkpoints" / "vieux.ckpt"
    cible_dir = arbre / "models" / "vae"
    (cible_dir / "vieux.ckpt").write_bytes(b"y" * 100)
    resultat = storage.move_files([str(source)], str(cible_dir), base_path=str(arbre))
    assert resultat["moved"] == []
    assert resultat["errors"][0]["code"] == "existe_deja"
    assert source.exists(), "la source reste en place"
    assert (cible_dir / "vieux.ckpt").read_bytes() == b"y" * 100, "la cible n'est PAS écrasée"


def test_move_refuse_le_meme_dossier(arbre):
    source = arbre / "models" / "checkpoints" / "gros.safetensors"
    resultat = storage.move_files([str(source)], str(arbre / "models" / "checkpoints"),
                                  base_path=str(arbre))
    assert resultat["moved"] == []
    assert resultat["errors"][0]["code"] == "meme_dossier"


def test_move_refuse_un_symlink_apparu_apres_la_validation(arbre, tmp_path, monkeypatch):
    """TOCTOU : la SOURCE passe hors racine entre la validation et le renommage."""
    source = arbre / "models" / "checkpoints" / "vieux.ckpt"
    cible_dir = arbre / "models" / "loras"
    dehors = tmp_path / "ailleurs"
    dehors.mkdir()
    (dehors / "vieux.ckpt").write_bytes(b"z" * 1024)
    vrai_valider = storage._valider_fichier

    def valider_puis_echanger(chemin, racines):
        resultat = vrai_valider(chemin, racines)
        dossier = arbre / "models" / "checkpoints"
        if dossier.is_dir() and not dossier.is_symlink():
            dossier.rename(arbre / "models" / "checkpoints_bak")
            dossier.symlink_to(dehors)
        return resultat

    monkeypatch.setattr(storage, "_valider_fichier", valider_puis_echanger)
    resultat = storage.move_files([str(source)], str(cible_dir), base_path=str(arbre))
    assert resultat["moved"] == []
    assert {e["code"] for e in resultat["errors"]} & {"lien_symbolique", "hors_racine"}
    assert (dehors / "vieux.ckpt").read_bytes() == b"z" * 1024, "fichier hors racine INTACT"
    assert (arbre / "models" / "checkpoints_bak" / "vieux.ckpt").exists()
    assert not (cible_dir / "vieux.ckpt").exists(), "rien n'a été déplacé"


def test_move_avec_purge_retire_les_fiches_des_sources(arbre, monkeypatch):
    """Purge ``model_knowledge`` de move = même option que delete (``purge``)."""
    source = arbre / "models" / "checkpoints" / "vieux.ckpt"
    cible_dir = arbre / "models" / "loras"
    vus = []
    monkeypatch.setattr(
        storage, "purge_model_knowledge", lambda chemins, **kw: vus.append(list(chemins)) or 1
    )
    resultat = storage.move_files(
        [str(source)], str(cible_dir), purge=True, base_path=str(arbre)
    )
    assert resultat["moved"] == [{"from": str(source), "to": str(cible_dir / "vieux.ckpt")}]
    assert resultat["purged"] == 1
    assert vus == [[str(source)]], "la purge reçoit les CHEMINS SOURCES déplacés"
    # Sans purge demandée : aucun effet de bord.
    autre = arbre / "models" / "vae" / "vae.safetensors"
    assert storage.move_files([str(autre)], str(cible_dir), base_path=str(arbre))["purged"] == 0
    assert vus == [[str(source)]], "aucune purge sans demande explicite"


# ── 6. Scans concurrents (jobs indépendants) ───────────────────────────


def _resultat_scan_vide():
    return {
        "scanned_at": time.time(),
        "duration_ms": 0,
        "min_size": 0,
        "total": 0,
        "file_count": 0,
        "dir_count": 0,
        "categories": {},
        "roots": [],
        "tree": {
            "kind": "dir",
            "name": "all",
            "path": "",
            "size": 0,
            "file_count": 0,
            "dir_count": 0,
            "children": [],
        },
        "errors": [],
        "cancelled": False,
        "truncated": False,
    }


def _attendre_fin(job_id, delai=5.0):
    fin = time.monotonic() + delai
    etat = storage.etat_scan(job_id)
    while etat.get("state") == "running" and time.monotonic() < fin:
        time.sleep(0.02)
        etat = storage.etat_scan(job_id)
    return etat


def test_deux_scans_concurrents_remplacement_propre(arbre):
    """Politique explicite : le nouveau scan annule le précédent ET démarre."""
    premier = storage.demarrer_scan(base_path=str(arbre), min_size=0, force=True)
    second = storage.demarrer_scan(base_path=str(arbre), min_size=1, force=True)
    assert second["job_id"] != premier["job_id"], "nouveau job (Event d'annulation propre)"

    etat_second = _attendre_fin(second["job_id"])
    assert etat_second["state"] == "done", "le second scan aboutit"
    assert etat_second["result"]["file_count"] == 5, "min_size=1 ⇒ les 5 fichiers"

    # Le premier job n'est plus « running » et garde SON état (pas d'écrasement mutuel).
    etat_premier = _attendre_fin(premier["job_id"])
    assert etat_premier["job_id"] == premier["job_id"]
    assert etat_premier["state"] in ("cancelled", "done")


def test_scan_concurrent_refuse_si_le_precedent_ne_s_arrete_pas(arbre, monkeypatch):
    monkeypatch.setattr(storage, "SCAN_CANCEL_WAIT_S", 0.2)
    demarre = threading.Event()
    libere = threading.Event()

    def scan_bloque(racines, **kwargs):
        demarre.set()
        libere.wait(5)
        return _resultat_scan_vide()

    monkeypatch.setattr(storage, "scan_roots", scan_bloque)
    premier = storage.demarrer_scan(base_path=str(arbre), min_size=3, force=True)
    assert demarre.wait(5), "le premier scan a démarré"
    try:
        with pytest.raises(storage.ScanConcurrent):
            storage.demarrer_scan(base_path=str(arbre), min_size=4, force=True)
        # Un autre job peut être annulé individuellement sans toucher aux autres.
        assert storage.annuler_scan(premier["job_id"])["cancelled"] is True
    finally:
        libere.set()
        _attendre_fin(premier["job_id"])


# ── 7. « Révéler » (best-effort) ────────────────────────────────────────


def test_can_reveal_sans_session_graphique(monkeypatch):
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    assert storage.can_reveal() is False
    resultat = storage.reveal_path("/tmp")
    assert resultat["ok"] is False
    assert resultat["code"] == "indisponible"


# ── 8. Routes HTTP réelles ──────────────────────────────────────────────


def test_route_roots(monkeypatch, arbre):
    captured = {}

    async def scenario(client):
        reponse = await client.get("/aih/storage/roots")
        captured["status"] = reponse.status
        captured["body"] = await reponse.json()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["status"] == 200
    racines = captured["body"]["roots"]
    assert racines and racines[0]["path"] == str(arbre / "models")
    assert captured["body"]["capabilities"]["delete"] is True
    assert "reveal" in captured["body"]["capabilities"]


def test_route_scan_puis_status(monkeypatch, arbre):
    captured = {}

    async def scenario(client):
        reponse = await client.post("/aih/storage/scan", json={"wait": True})
        captured["status"] = reponse.status
        captured["body"] = await reponse.json()
        # Second appel : cache court ⇒ pas de nouveau thread.
        second = await client.post("/aih/storage/scan", json={})
        captured["second"] = await second.json()
        statut = await client.get("/aih/storage/scan/status")
        captured["statut"] = await statut.json()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    body = captured["body"]
    assert captured["status"] == 200
    assert body["state"] == "done"
    assert body["result"]["total"] == 9 * MIO
    assert captured["second"].get("cached") is True, "cache court réutilisé"
    assert captured["statut"]["state"] == "done"


def test_route_delete_puis_fichier_absent(monkeypatch, arbre):
    cible = str(arbre / "models" / "checkpoints" / "gros.safetensors")
    captured = {}

    async def scenario(client):
        reponse = await client.post(
            "/aih/storage/delete", json={"paths": [cible], "purge_cache": False}
        )
        captured["body"] = await reponse.json()
        hors = await client.post("/aih/storage/delete", json={"paths": ["/etc/passwd"]})
        captured["hors"] = await hors.json()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["body"]["deleted"] == [cible]
    assert captured["body"]["freed"] == 3 * MIO
    assert not Path(cible).exists()
    assert captured["hors"]["deleted"] == []
    assert captured["hors"]["errors"][0]["code"] == "hors_racine"
    assert Path("/etc/passwd").exists()


def test_route_delete_refuse_liste_trop_longue(monkeypatch, arbre):
    captured = {}

    async def scenario(client):
        reponse = await client.post(
            "/aih/storage/delete",
            json={"paths": [str(arbre / "models" / "vae" / "vae.safetensors")]
                  * (storage.MAX_DELETE_FILES + 1)},
        )
        captured["status"] = reponse.status
        captured["body"] = await reponse.json()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["status"] == 400
    assert captured["body"]["code"] == "trop_de_fichiers"


def test_route_move(monkeypatch, arbre):
    source = str(arbre / "models" / "checkpoints" / "vieux.ckpt")
    cible = str(arbre / "models" / "vae")
    captured = {}

    async def scenario(client):
        reponse = await client.post(
            "/aih/storage/move", json={"paths": [source], "dest_dir": cible}
        )
        captured["body"] = await reponse.json()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["body"]["errors"] == []
    assert Path(cible, "vieux.ckpt").exists()


def test_route_scan_body_invalide(monkeypatch, arbre):
    captured = {}

    async def scenario(client):
        reponse = await client.post("/aih/storage/scan", data="pas du json",
                                    headers={"Content-Type": "application/json"})
        captured["status"] = reponse.status
        captured["body"] = await reponse.json()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["status"] == 400
    assert captured["body"]["code"] == "json_invalide"


def test_route_delete_et_move_exigent_content_type_json(monkeypatch, arbre):
    """CSRF simple : un POST ``text/plain`` (no-cors) est refusé en 415."""
    cible = arbre / "models" / "checkpoints" / "gros.safetensors"
    cible_dir = arbre / "models" / "vae"
    captured = {}

    async def scenario(client):
        texte = {"Content-Type": "text/plain"}
        refus = await client.post(
            "/aih/storage/delete", data=json.dumps({"paths": [str(cible)]}), headers=texte
        )
        captured["delete"] = refus.status
        captured["code"] = (await refus.json()).get("code")
        refus_move = await client.post(
            "/aih/storage/move",
            data=json.dumps({"paths": [str(cible)], "dest_dir": str(cible_dir)}),
            headers=texte,
        )
        captured["move"] = refus_move.status
        captured["intact"] = cible.exists()
        # Avec le bon Content-Type, la même requête passe.
        ok = await client.post(
            "/aih/storage/delete",
            data=json.dumps({"paths": [str(cible)], "purge_cache": False}),
            headers={"Content-Type": "application/json"},
        )
        captured["ok"] = ok.status
        captured["deleted"] = (await ok.json()).get("deleted")

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["delete"] == 415
    assert captured["code"] == "content_type_invalide"
    assert captured["move"] == 415
    assert captured["intact"] is True, "aucune suppression avant le 415"
    assert captured["ok"] == 200
    assert captured["deleted"] == [str(cible)]


def test_route_scan_concurrent_rend_409(monkeypatch, arbre):
    monkeypatch.setattr(storage, "SCAN_CANCEL_WAIT_S", 0.1)
    libere = threading.Event()

    def scan_bloque(racines, **kwargs):
        libere.wait(5)
        return _resultat_scan_vide()

    monkeypatch.setattr(storage, "scan_roots", scan_bloque)
    captured = {}

    async def scenario(client):
        try:
            await client.post("/aih/storage/scan", json={"min_size": 11, "force": True})
            reponse = await client.post(
                "/aih/storage/scan", json={"min_size": 12, "force": True}
            )
            captured["status"] = reponse.status
            captured["body"] = await reponse.json()
        finally:
            libere.set()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    assert captured["status"] == 409
    assert captured["body"]["code"] == "scan_en_cours"


def test_attente_du_scan_plafonnee_a_dix_secondes():
    """``scan?wait=true`` n'attend plus 120 s (le front poll ``/scan/status``)."""
    assert 0 < storage.SCAN_WAIT_MAX_S <= 10.0
    source = (PACKAGE_DIR / "aih" / "storage.py").read_text(encoding="utf-8")
    assert "120.0" not in source, "plus d'attente de deux minutes dans la route de scan"


def test_route_page_autonome_partage_le_skin_du_panneau(monkeypatch, arbre):
    """La page autonome charge les MÊMES feuilles que le panneau overlay."""
    captured = {}

    async def scenario(client):
        reponse = await client.get("/aih/storage/view")
        captured["status"] = reponse.status
        captured["type"] = reponse.headers.get("Content-Type", "")
        captured["html"] = await reponse.text()

    _client(lambda: _build_app(monkeypatch, str(arbre)), scenario)
    html = captured["html"]
    assert captured["status"] == 200
    assert "text/html" in captured["type"]
    for feuille in (
        "css/holaf_themes.css",
        "css/holaf_shared_panel.css",
        "css/holaf_storage_styles.css",
    ):
        assert feuille in html, f"feuille manquante dans la page autonome : {feuille}"
    assert "holaf_storage.js" in html
    assert "initStandaloneStorage" in html, "même mécanisme que initStandaloneGallery()"
    assert "@@HOLAF_EXT_BASE@@" not in html, "le jeton de base est substitué"


def test_groupe_enregistre_dans_aih_routes():
    """Le groupe est câblé via ``_safe`` dans ``aih/routes.py`` (contrat du pack)."""
    source = (PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8")
    assert '_safe("storage", _register_storage_group, r)' in source
    assert "def _register_storage_group(r)" in source


def test_aucune_garde_d_auth_dans_le_groupe_storage():
    """Contrat ``tests/test_no_password.py`` : aucune garde d'auth ajoutée."""
    source = (PACKAGE_DIR / "aih" / "storage.py").read_text(encoding="utf-8")
    # Jetons d'auth surveillés par tests/test_no_password.py (AUTH_TOKENS).
    for jeton in (
        "holaf_auth",
        "require_auth",
        "holaf_session",
        "session_secret",
        "ensureAuthenticated",
        "expireSession",
        "authFetch",
        "postAuthenticated",
        "withAuthRetry",
        "HolafAuth",
        "is_authenticated",
        "/holaf/auth",
        "password_hash",
    ):
        assert jeton not in source, f"référence d'auth interdite : {jeton}"

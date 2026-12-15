# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Passerelle MCP — LOT ③ : les outils MÉTIER (workflow, nœuds, groupes, file,
# modèles, canvas) + le contrôle des permissions dans l'interface web.
#
# Ce que ces tests verrouillent :
#
#   1. ``tools/list`` n'annonce QUE les outils dont la permission est ouverte —
#      et la permission ``ecriture`` (fermée par défaut) fait disparaître
#      ``workflow_run`` et TOUTES les mutations ;
#   2. ``workflow_run`` de bout en bout : workflow UI → conversion → POST /prompt
#      ⇒ ``prompt_id``, puis ``run_result`` récupère les images via
#      ``/history/{id}`` + ``/view`` (serveur local SIMULÉ : aucun réseau) ;
#   3. toute écriture crée un ``.bak`` et AUCUN outil ne sort du dossier
#      ``<ComfyUI>/user/default/workflows/`` (traversée ``..``, chemin absolu) ;
#   4. les mutations de graphe (``node_add`` / ``node_connect`` /
#      ``node_remove`` …) modifient le JSON correctement et refusent un
#      identifiant inexistant sans rien écrire ;
#   5. la file (``queue_status`` / ``queue_cancel`` / ``queue_clear`` /
#      ``interrupt``) appelle les BONS endpoints ;
#   6. les outils de lecture (``workflow_summary``, ``node_*`` en lecture)
#      fonctionnent avec la seule permission ``lecture`` ;
#   7. réglages : CHAQUE permission du registre a un contrôle dans l'interface
#      (mapping complet, aucun orphelin) et basculer une case change réellement
#      le comportement du serveur.
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python AIH_SKIP_JS=1 ./run_tests.sh

import asyncio
import base64
import json
import sys
import types
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

JS_SETTINGS = PACKAGE_DIR / "js" / "aih_mcp_settings.js"
JS_STRINGS = PACKAGE_DIR / "js" / "aih_strings.js"

#: Identifiant de prompt renvoyé par le serveur simulé.
PROMPT_ID = "pid-lot3-0001"


# ═══════════════════════════ Jeu de données ═════════════════════════════════


def workflow_ui():
    """Workflow au format UI du frontend (deux nœuds, un lien)."""
    return {
        "version": 0.4,
        "nodes": [
            {
                "id": 1,
                "type": "CheckpointLoaderSimple",
                "pos": [0, 0],
                "size": [210, 60],
                "flags": {},
                "order": 0,
                "mode": 0,
                "inputs": [],
                "outputs": [
                    {"name": "MODEL", "type": "MODEL", "links": [1], "slot_index": 0},
                    {"name": "CLIP", "type": "CLIP", "links": [], "slot_index": 1},
                    {"name": "VAE", "type": "VAE", "links": [], "slot_index": 2},
                ],
                "properties": {"Node name for S&R": "CheckpointLoaderSimple"},
                "widgets_values": ["model.safetensors"],
            },
            {
                "id": 2,
                "type": "KSampler",
                "pos": [300, 0],
                "size": [300, 260],
                "flags": {},
                "order": 1,
                "mode": 0,
                "inputs": [{"name": "model", "type": "MODEL", "link": 1}],
                "outputs": [{"name": "LATENT", "type": "LATENT", "links": [], "slot_index": 0}],
                "properties": {"Node name for S&R": "KSampler"},
                "widgets_values": [42, "fixed", 20, 7.0, "euler", "normal", 1.0],
            },
        ],
        "links": [[1, 1, 0, 2, 0, "MODEL"]],
        "groups": [{"title": "Base", "bounding": [0, -60, 600, 400], "font_size": 24, "flags": {}}],
    }


def catalogue_noeuds():
    """Réduction d'``object_info`` pour les deux types du workflow de test."""
    return {
        "CheckpointLoaderSimple": {
            "display_name": "Load Checkpoint",
            "category": "loaders",
            "input": {"required": {"ckpt_name": [["model.safetensors", "autre.ckpt"], {}]}},
            "output": ["MODEL", "CLIP", "VAE"],
            "output_name": ["MODEL", "CLIP", "VAE"],
        },
        "KSampler": {
            "display_name": "KSampler",
            "category": "sampling",
            "input": {
                "required": {
                    "model": ["MODEL", {"forceInput": True}],
                    "seed": ["INT", {"default": 0}],
                    "control_after_generate": [["fixed", "increment"], {}],
                    "steps": ["INT", {"default": 20}],
                    "cfg": ["FLOAT", {"default": 8.0}],
                    "sampler_name": [["euler", "dpmpp_2m"], {}],
                    "scheduler": [["normal", "karras"], {}],
                    "denoise": ["FLOAT", {"default": 1.0}],
                }
            },
            "output": ["LATENT"],
            "output_name": ["LATENT"],
        },
    }


#: Fichiers rendus par ``folder_paths.get_filename_list`` (modèles).
FICHIERS_MODELES = {
    "checkpoints": ["model.safetensors", "autre.ckpt"],
    "vae": ["vae-ft.safetensors"],
    "clip": ["clip-l.safetensors"],
}


class FauxServeur:
    """Serveur ComfyUI LOCAL simulé : enregistre chaque appel, aucune socket."""

    def __init__(self):
        self.appels = []
        self.historique = None
        self.image = b"\x89PNG\r\n\x1a\n-fausse-image-"
        self.file = {
            "queue_running": [[1, "en-cours", {}, {}, []]],
            "queue_pending": [[2, "en-attente", {}, {}, []]],
        }

    def __call__(self, methode, chemin, corps=None, delai=None, lecture_max=None):
        self.appels.append({"method": methode, "path": chemin, "body": corps})
        if chemin == "/prompt":
            return 200, {"prompt_id": PROMPT_ID, "number": 3, "node_errors": {}}
        if chemin.startswith("/history/"):
            identifiant = chemin.rsplit("/", 1)[-1]
            if self.historique is None:
                return 200, {}
            return 200, {identifiant: self.historique}
        if chemin.startswith("/view"):
            return 200, self.image
        if chemin == "/queue":
            if methode == "POST":
                return 200, {}
            return 200, self.file
        if chemin == "/interrupt":
            return 200, {}
        if chemin == "/object_info":
            return 200, catalogue_noeuds()
        return 404, {}

    def chemins(self):
        return [(appel["method"], appel["path"]) for appel in self.appels]


# ═══════════════════════════ Harnais de test ════════════════════════════════


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """Environnement isolé : ``blobby.json`` et dossier workflows sous tmp_path."""
    faux_folder_paths = types.ModuleType("folder_paths")
    faux_folder_paths.get_user_directory = lambda: str(tmp_path)
    faux_folder_paths.get_filename_list = lambda categorie: list(
        FICHIERS_MODELES.get(categorie, [])
    )
    monkeypatch.setitem(sys.modules, "folder_paths", faux_folder_paths)
    monkeypatch.setenv("AIH_SKIP_USER_MIGRATION", "1")
    monkeypatch.delenv("AIH_USER_ROOT", raising=False)

    from aih import mcp_comfy
    from aih import mcp_gateway
    from aih import routes as aih_routes

    blobby_file = tmp_path / "blobby.json"
    monkeypatch.setattr(aih_routes, "_get_blobby_file", lambda: str(blobby_file))
    workflows_dir = tmp_path / "workflows"
    workflows_dir.mkdir()
    monkeypatch.setattr(aih_routes, "_get_workflows_dir", lambda: str(workflows_dir))

    # Registre de nœuds et serveur local SIMULÉS (aucun réseau, aucune socket).
    monkeypatch.setattr(mcp_comfy, "catalogue_noeuds", lambda: (catalogue_noeuds(), "test"))
    monkeypatch.setattr(
        mcp_comfy, "definition_noeud", lambda type_noeud: catalogue_noeuds().get(type_noeud)
    )
    faux = FauxServeur()
    requete_reelle = mcp_comfy.requete
    monkeypatch.setattr(mcp_comfy, "requete", faux)
    # Diffusion canvas : on n'exige PAS de vrai PromptServer, on l'observe.
    diffusions = []
    monkeypatch.setattr(
        mcp_comfy, "diffuser",
        lambda evenement, donnees: diffusions.append((evenement, donnees)) or True,
    )

    mcp_gateway.reinitialiser_clients()
    return types.SimpleNamespace(
        gateway=mcp_gateway,
        routes=aih_routes,
        comfy=mcp_comfy,
        graph=mcp_comfy,
        server=faux,
        requete_reelle=requete_reelle,
        diffusions=diffusions,
        blobby_file=blobby_file,
        workflows_dir=workflows_dir,
        tmp_path=tmp_path,
    )


def _ecrire_reglages(env, **valeurs):
    """Écrit ``blobby.json`` (jeton + activation + réglages demandés)."""
    base = {"blobbyMcpEnabled": True, "blobbyMcpToken": "jeton-de-test-0123456789"}
    base.update(valeurs)
    env.blobby_file.write_text(json.dumps(base), encoding="utf-8")
    return base["blobbyMcpToken"]


@pytest.fixture()
def actif(env):
    """Passerelle ACTIVÉE, jeton connu, permission ``ecriture`` FERMÉE."""
    env.jeton = _ecrire_reglages(env)
    return env


@pytest.fixture()
def mcp_app(env):
    """Alias de l'environnement : une app aiohttp neuve est montée PAR APPEL.

    ⚠️ ``web.Application`` est lié à sa boucle d'événements : réutiliser la même
    instance dans deux ``asyncio.run`` échoue (aiohttp refuse). Chaque appel
    d'outil construit donc son application sur les VRAIES routes MCP.
    """
    return env


def _app_pour(env):
    table = web.RouteTableDef()
    env.gateway.enregistrer_routes(table)
    app = web.Application()
    app.add_routes(table)
    return app


def _executer(env, scenario):
    app = _app_pour(env)

    async def run():
        client = TestClient(TestServer(app))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(run())


async def _rpc(client, message, jeton=None):
    entetes = {"Authorization": "Bearer " + jeton} if jeton else {}
    async with client.post("/mcp", json=message, headers=entetes) as reponse:
        texte = await reponse.text()
        return reponse.status, (json.loads(texte) if texte.strip() else None), texte


def _appeler(env, nom, arguments, jeton):
    """Appelle un outil par le transport JSON-RPC RÉEL (permission appliquée)."""
    env.jeton = jeton or env.jeton

    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": nom, "arguments": arguments},
        }, jeton=env.jeton)

    return _executer(env, scenario)


def _lister(env, jeton=None):
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 2, "method": "tools/list",
        }, jeton=jeton or env.jeton)

    return _executer(env, scenario)


def _post_json(app, chemin, payload):
    """POST JSON sur l'app (réglages MCP) : ``(statut, corps)``."""

    async def scenario(client):
        async with client.post(chemin, json=payload) as reponse:
            return reponse.status, await reponse.json()

    return _executer(app, scenario)


def _corps(outil_resultat):
    """Texte de la PREMIÈRE partie d'un résultat ``tools/call``."""
    return outil_resultat["content"][0]["text"]


def _donnees(outil_resultat):
    """JSON décodé de la première partie (les outils rendent du JSON)."""
    return json.loads(_corps(outil_resultat))


def _creer_workflow(env, nom="demo.json", contenu=None):
    chemin = env.workflows_dir / nom
    chemin.write_text(json.dumps(contenu or workflow_ui(), indent=2), encoding="utf-8")
    return chemin


# ═══════════════════════ ① Permissions + tools/list ════════════════════════

OUTILS_LECTURE = {
    "workflow_actif", "workflow_actif_json",
    "workflows_list", "workflow_read", "workflow_summary",
    "nodes_list", "node_schema", "node_get", "node_widgets", "node_connections",
    "groups_list", "queue_status", "run_result",
    "models_list", "model_knowledge", "validate_model_stack",
    "server_info",
}

OUTILS_ECRITURE = {
    "workflow_actif_save",
    "workflow_write", "workflow_create", "workflow_run",
    "node_add", "node_remove", "node_connect", "node_disconnect",
    "node_set_widget", "node_set_title", "node_move", "node_set_mode",
    "group_create", "group_edit",
    "queue_cancel", "queue_clear", "interrupt",
    "focus_view", "select_node", "open_subgraph", "close_subgraph",
}


def test_tools_list_annonce_tous_les_outils_du_lot_avec_ecriture(actif, mcp_app):
    """Permissions ouvertes ⇒ les 37 outils métier + ``server_info``."""
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    statut, corps, _ = _lister(actif, jeton)
    noms = {outil["name"] for outil in corps["result"]["tools"]}
    assert statut == 200
    assert noms == OUTILS_LECTURE | OUTILS_ECRITURE
    assert len(noms) == 38


def test_ecriture_refusee_masque_mutations_et_run(actif, mcp_app):
    """⚠️ TEST CENTRAL : sans ``ecriture``, aucune mutation ni exécution exposée."""
    statut, corps, _ = _lister(actif)
    noms = {outil["name"] for outil in corps["result"]["tools"]}
    assert statut == 200
    assert noms == OUTILS_LECTURE
    assert noms & OUTILS_ECRITURE == set()
    # Appel DIRECT d'un outil d'écriture ⇒ même réponse qu'un outil inconnu.
    _, appel, _ = _appeler(actif, "workflow_run", {"file": "demo.json"}, actif.jeton)
    assert appel["error"]["code"] == -32602


def test_lecture_refusee_cache_tout(actif, mcp_app):
    """``lecture`` fermée ⇒ plus AUCUN outil (fail-closed, même server_info)."""
    jeton = _ecrire_reglages(actif, blobbyMcpPermLecture=False)
    _, corps, _ = _lister(actif, jeton)
    assert corps["result"]["tools"] == []


def test_permission_ecriture_ouverte_rend_workflow_run_appelable(actif, mcp_app):
    """Ouvrir ``ecriture`` rend ``workflow_run`` réellement appelable."""
    _creer_workflow(actif)
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    statut, corps, _ = _appeler(actif, "workflow_run", {"file": "demo.json"}, jeton)
    assert statut == 200
    assert corps["result"]["isError"] is False
    assert _donnees(corps["result"])["prompt_id"] == PROMPT_ID


def test_aucune_permission_orpheline_dans_le_catalogue(actif):
    """Chaque permission du registre a une entrée de catalogue, et inversement."""
    catalogue = {entree["id"] for entree in actif.gateway.PERMISSION_CATALOGUE}
    assert catalogue == set(actif.gateway.PERMISSIONS)
    for entree in actif.gateway.PERMISSION_CATALOGUE:
        assert isinstance(entree["cle"], str) and entree["cle"]
        assert entree["label_key"].startswith("settings.")
        assert entree["help_key"].startswith("settings.")
    # Aucun outil n'utilise une permission hors registre.
    for nom, definition in actif.gateway.OUTILS.items():
        assert definition["permission"] in actif.gateway.PERMISSIONS, nom


def test_client_local_refuse_un_hote_externe(actif, monkeypatch):
    """⚠️ Aucun appel sortant : seul ``127.0.0.1``/``localhost`` est joignable."""
    monkeypatch.setattr(actif.comfy, "url_base", lambda: "http://example.com:8080")
    with pytest.raises(actif.comfy.ErreurComfy) as capture:
        actif.requete_reelle("GET", "/queue")
    assert "hôte refusé" in str(capture.value)


def test_liste_declaree_des_outils_correspond_au_registre(actif):
    """Garde : la liste documentée des modules = registre réel (aucun oubli)."""
    from aih import mcp_outils
    from aih import mcp_shell
    from aih import mcp_web

    declares = (
        set(mcp_outils.NOMS_OUTILS)
        | set(mcp_shell.NOMS_OUTILS)
        | set(mcp_web.NOMS_OUTILS)
        | {"server_info"}
    )
    assert declares == set(actif.gateway.OUTILS)
    assert len(mcp_outils.NOMS_OUTILS) == 37
    # Lot ④ : deux outils durcis, un par permission barrière.
    assert mcp_shell.NOMS_OUTILS == ("shell_run",)
    assert mcp_web.NOMS_OUTILS == ("web_download",)


def test_status_expose_l_etat_effectif_des_permissions(actif, mcp_app):
    """La route d'état rend l'état EFFECTIF + les outils de chaque permission."""

    async def scenario(client):
        async with client.get("/aih/mcp/status") as reponse:
            return reponse.status, await reponse.json()

    statut, corps = _executer(actif, scenario)
    assert statut == 200
    permissions = corps["permissions"]
    assert set(permissions) == set(actif.gateway.PERMISSIONS)
    assert permissions["lecture"]["value"] is True
    assert permissions["ecriture"]["value"] is False
    assert permissions["shell"]["shared"] is True  # barrière partagée avec Blobby
    assert permissions["lecture"]["tools"]
    assert "workflow_run" in permissions["ecriture"]["tools"]
    assert sorted(corps["tools_visible"]) == sorted(OUTILS_LECTURE)


def test_route_permissions_bascule_le_comportement_du_serveur(actif, mcp_app):
    """⚠️ Basculer une case de l'UI change VRAIMENT ce que le serveur expose."""
    statut, corps = _post_json(mcp_app, "/aih/mcp/permissions",
                               {"permissions": {"ecriture": True}})
    assert statut == 200
    assert corps["permissions"]["ecriture"]["value"] is True
    _, listing, _ = _lister(actif)
    assert "workflow_run" in {outil["name"] for outil in listing["result"]["tools"]}

    statut, corps = _post_json(mcp_app, "/aih/mcp/permissions",
                               {"permissions": {"ecriture": False}})
    assert statut == 200
    assert corps["permissions"]["ecriture"]["value"] is False
    _, listing, _ = _lister(actif)
    assert "workflow_run" not in {outil["name"] for outil in listing["result"]["tools"]}


def test_route_permissions_refuse_une_permission_inconnue(actif, mcp_app):
    async def scenario(client):
        async with client.post("/aih/mcp/permissions",
                               json={"permissions": {"root": True}}) as reponse:
            return reponse.status, await reponse.json()

    statut, corps = _executer(actif, scenario)
    assert statut == 400
    assert "inconnue" in corps["error"]


def test_ui_a_un_controle_pour_chaque_permission(actif):
    """⚠️ Garde : aucun réglage du lot absent de l'interface web."""
    source = JS_SETTINGS.read_text(encoding="utf-8")
    # Les cases sont construites à PARTIR de l'état serveur (aucune liste en dur).
    assert "data.permissions" in source
    assert "data-mcp-permission" in source
    assert "mcpPermLecture" not in source  # pas de clé écrite en dur dans l'UI
    assert "blobbyMcpPermEcriture" not in source
    # …et aucune permission n'est nommée en dur côté client.
    for identifiant in actif.gateway.PERMISSIONS:
        assert f'"{identifiant}"' not in source, identifiant


def test_ui_traductions_presentes_pour_chaque_permission(actif):
    """Les libellés/aides du catalogue existent en français ET en anglais."""
    source = JS_STRINGS.read_text(encoding="utf-8")
    for entree in actif.gateway.PERMISSION_CATALOGUE:
        for cle in (entree["label_key"], entree["help_key"]):
            assert source.count(f'"{cle}"') >= 2, cle


# ══════════════════ ② workflow_run + run_result bout en bout ═══════════════


def test_workflow_run_convertit_et_post_prompt(actif, mcp_app):
    """Workflow UI → prompt API (subgraphs/widgets) → ``POST /prompt`` ⇒ prompt_id."""
    _creer_workflow(actif)
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    _, corps, _ = _appeler(actif, "workflow_run", {"file": "demo.json"}, jeton)
    resultat = corps["result"]
    assert resultat["isError"] is False
    donnees = _donnees(resultat)
    assert donnees["prompt_id"] == PROMPT_ID
    assert donnees["nodes"] == 2
    # Le prompt envoyé est bien au format API (class_type + inputs nommés).
    appels = [a for a in actif.server.appels if a["path"] == "/prompt"]
    assert len(appels) == 1
    prompt = appels[0]["body"]["prompt"]
    assert prompt["2"]["class_type"] == "KSampler"
    assert prompt["2"]["inputs"]["steps"] == 20
    assert prompt["2"]["inputs"]["seed"] == 42
    assert prompt["2"]["inputs"]["model"] == ["1", 0]
    assert prompt["1"]["inputs"]["ckpt_name"] == "model.safetensors"


def test_run_result_recupere_les_images(actif, mcp_app):
    """``/history`` puis ``/view`` : les images reviennent en blocs MCP."""
    actif.server.historique = {
        "status": {"status_str": "success", "completed": True},
        "outputs": {
            "9": {"images": [
                {"filename": "ComfyUI_0001.png", "subfolder": "", "type": "output"},
                {"filename": "ComfyUI_0002.png", "subfolder": "sous", "type": "output"},
            ]}
        },
    }
    _, corps, _ = _appeler(actif, "run_result", {"prompt_id": PROMPT_ID, "wait_seconds": 0},
                           actif.jeton)
    resultat = corps["result"]
    assert resultat["isError"] is False
    blocs = resultat["content"]
    assert blocs[0]["type"] == "text"
    meta = json.loads(blocs[0]["text"])
    assert meta["completed"] is True
    assert meta["image_count"] == 2
    assert meta["status"] == "success"
    images = [bloc for bloc in blocs if bloc["type"] == "image"]
    assert len(images) == 2
    assert images[0]["mimeType"] == "image/png"
    assert base64.b64decode(images[0]["data"]) == actif.server.image
    assert ("GET", "/view?filename=ComfyUI_0001.png&subfolder=&type=output") in actif.server.chemins()


def test_run_result_borne_le_nombre_d_images(actif, mcp_app):
    actif.server.historique = {
        "status": {"status_str": "success"},
        "outputs": {"9": {"images": [
            {"filename": f"img_{i}.png", "subfolder": "", "type": "output"}
            for i in range(10)
        ]}},
    }
    _, corps, _ = _appeler(actif, "run_result",
                           {"prompt_id": PROMPT_ID, "wait_seconds": 0, "max_images": 3},
                           actif.jeton)
    resultat = corps["result"]
    assert len([b for b in resultat["content"] if b["type"] == "image"]) == 3
    # Le plafond déclaré au schéma est aussi appliqué par l'outil lui-même.
    _, refuse, _ = _appeler(actif, "run_result",
                            {"prompt_id": PROMPT_ID, "max_images": 99}, actif.jeton)
    assert refuse["result"]["isError"] is True
    assert "max_images" in _corps(refuse["result"])


def test_run_result_sans_resultat_ne_bloque_pas(actif, mcp_app):
    """Aucune entrée d'historique ⇒ réponse « en cours », pas une erreur."""
    actif.server.historique = None
    _, corps, _ = _appeler(actif, "run_result",
                           {"prompt_id": PROMPT_ID, "wait_seconds": 0}, actif.jeton)
    donnees = _donnees(corps["result"])
    assert donnees["completed"] is False
    assert donnees["images"] == []
    assert "run_result" in donnees["hint"]


# ═════════════════ ③ Chemin des workflows : .bak et refus ══════════════════


def test_workflow_write_cree_un_bak(actif, mcp_app):
    chemin = _creer_workflow(actif)
    ancien = json.loads(chemin.read_text(encoding="utf-8"))
    nouveau = workflow_ui()
    nouveau["nodes"][1]["title"] = "Échantillonneur"
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    _, corps, _ = _appeler(actif, "workflow_write",
                           {"file": "demo.json", "workflow": nouveau}, jeton)
    donnees = _donnees(corps["result"])
    assert donnees["backup"] == "demo.json.bak"
    sauvegarde = actif.workflows_dir / "demo.json.bak"
    assert sauvegarde.is_file()
    assert json.loads(sauvegarde.read_text(encoding="utf-8")) == ancien
    assert json.loads(chemin.read_text(encoding="utf-8"))["nodes"][1]["title"] == "Échantillonneur"


@pytest.mark.parametrize("chemin", [
    "../evasion.json",
    "../../etc/passwd.json",
    "/etc/passwd.json",
    "sous/../../evasion.json",
    "fichier.txt",
])
def test_workflow_write_refuse_un_chemin_hors_dossier(actif, mcp_app, chemin):
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    _, corps, _ = _appeler(actif, "workflow_write",
                           {"file": chemin, "workflow": workflow_ui()}, jeton)
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "refusé" in _corps(resultat)
    # Rien n'a été créé hors du dossier des workflows.
    assert not (actif.tmp_path / "evasion.json").exists()
    assert list(actif.workflows_dir.iterdir()) == []


def test_workflow_create_refuse_d_ecraser_sans_overwrite(actif, mcp_app):
    _creer_workflow(actif)
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    _, corps, _ = _appeler(actif, "workflow_create",
                           {"file": "demo.json", "workflow": workflow_ui()}, jeton)
    assert corps["result"]["isError"] is True
    assert "existe déjà" in _corps(corps["result"])


def test_workflow_create_refuse_un_contenu_invalide(actif, mcp_app):
    jeton = _ecrire_reglages(actif, blobbyMcpPermEcriture=True)
    _, corps, _ = _appeler(actif, "workflow_create",
                           {"file": "neuf.json", "workflow": {"pas": "de noeuds"}}, jeton)
    assert corps["result"]["isError"] is True
    assert not (actif.workflows_dir / "neuf.json").exists()


def test_aucun_outil_ne_sort_du_dossier(actif):
    """⚠️ Tous les outils à chemin refusent une évasion (aucune écriture)."""
    outils_a_chemin = [
        (nom, definition) for nom, definition in actif.gateway.OUTILS.items()
        if "file" in (definition["schema_json"].get("properties") or {})
    ]
    assert len(outils_a_chemin) >= 20  # garde : la liste n'a pas rétréci
    for nom, definition in outils_a_chemin:
        arguments = _arguments_minimaux(definition["schema_json"])
        arguments["file"] = "../evasion.json"
        resultat = definition["handler"](arguments)
        assert resultat["isError"] is True, nom
        assert "refusé" in resultat["content"][0]["text"], nom
    assert not (actif.tmp_path / "evasion.json").exists()


def _arguments_minimaux(schema):
    """Arguments requis d'un schéma, remplis avec des valeurs plausibles."""
    arguments = {}
    for cle in schema.get("required") or []:
        specification = (schema.get("properties") or {}).get(cle) or {}
        type_declare = specification.get("type")
        if isinstance(type_declare, list):
            type_declare = next((t for t in type_declare if t != "null"), "string")
        if type_declare == "integer":
            arguments[cle] = specification.get("minimum", 0)
        elif type_declare == "number":
            arguments[cle] = specification.get("minimum", 0) or 1
        elif type_declare == "boolean":
            arguments[cle] = False
        elif type_declare == "array":
            arguments[cle] = []
        elif type_declare == "object":
            arguments[cle] = {}
        else:
            arguments[cle] = "x"
    return arguments


# ══════════════════════ ④ Mutations de graphe (JSON) ═══════════════════════


def _reglages_ecriture(actif):
    return _ecrire_reglages(actif, blobbyMcpPermEcriture=True)


def test_node_add_puis_connect_puis_remove(actif, mcp_app):
    """Ajout → connexion → suppression : le JSON sur disque suit exactement."""
    chemin = _creer_workflow(actif)
    jeton = _reglages_ecriture(actif)

    _, corps, _ = _appeler(actif, "node_add",
                           {"file": "demo.json", "type": "KSampler", "x": 10, "y": 20},
                           jeton)
    ajout = _donnees(corps["result"])
    nouvel_id = ajout["changes"]["node"]["id"]
    assert ajout["changes"]["node"]["type"] == "KSampler"
    assert ajout["backup"] == "demo.json.bak"
    disque = json.loads(chemin.read_text(encoding="utf-8"))
    assert any(noeud["id"] == nouvel_id for noeud in disque["nodes"])

    _, corps, _ = _appeler(actif, "node_connect", {
        "file": "demo.json", "origin_id": nouvel_id, "origin_slot": 0,
        "target_id": 2, "target_slot": 0,
    }, jeton)
    lien = _donnees(corps["result"])["changes"]
    assert lien["link_id"] >= 1
    disque = json.loads(chemin.read_text(encoding="utf-8"))
    # L'ancien lien (1 → 2:0) a été REMPLACÉ, pas dupliqué.
    entrants = [l for l in disque["links"] if l[3] == 2 and l[4] == 0]
    assert len(entrants) == 1
    assert entrants[0][1] == nouvel_id
    assert lien["replaced_links"] == [1]

    _, corps, _ = _appeler(actif, "node_remove",
                           {"file": "demo.json", "node_id": nouvel_id}, jeton)
    suppression = _donnees(corps["result"])["changes"]
    assert suppression["removed_node"] == nouvel_id
    disque = json.loads(chemin.read_text(encoding="utf-8"))
    assert not any(noeud["id"] == nouvel_id for noeud in disque["nodes"])
    assert [l for l in disque["links"] if l[1] == nouvel_id] == []


def test_node_remove_refuse_un_id_inexistant_sans_ecrire(actif, mcp_app):
    chemin = _creer_workflow(actif)
    avant = chemin.read_text(encoding="utf-8")
    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "node_remove",
                           {"file": "demo.json", "node_id": 999}, jeton)
    assert corps["result"]["isError"] is True
    assert "introuvable" in _corps(corps["result"])
    assert chemin.read_text(encoding="utf-8") == avant
    assert not (actif.workflows_dir / "demo.json.bak").exists()


def test_node_set_widget_par_nom_et_refus_inconnu(actif, mcp_app):
    chemin = _creer_workflow(actif)
    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "node_set_widget", {
        "file": "demo.json", "node_id": 2, "widget": "steps", "value": 33,
    }, jeton)
    changement = _donnees(corps["result"])["changes"]
    assert changement["widget"] == "steps"
    assert changement["previous"] == 20
    disque = json.loads(chemin.read_text(encoding="utf-8"))
    noeud = next(n for n in disque["nodes"] if n["id"] == 2)
    assert noeud["widgets_values"][2] == 33

    _, corps, _ = _appeler(actif, "node_set_widget", {
        "file": "demo.json", "node_id": 2, "widget": "inexistant", "value": 1,
    }, jeton)
    assert corps["result"]["isError"] is True
    assert "widget inconnu" in _corps(corps["result"])


def test_node_set_title_move_mode(actif, mcp_app):
    chemin = _creer_workflow(actif)
    jeton = _reglages_ecriture(actif)
    for nom, arguments in (
        ("node_set_title", {"node_id": 2, "title": "Échantillonneur"}),
        ("node_move", {"node_id": 2, "x": 111, "y": 222}),
        ("node_set_mode", {"node_id": 2, "mode": "bypass"}),
    ):
        _, corps, _ = _appeler(actif, nom, {"file": "demo.json", **arguments}, jeton)
        assert corps["result"]["isError"] is False, nom
    disque = json.loads(chemin.read_text(encoding="utf-8"))
    noeud = next(n for n in disque["nodes"] if n["id"] == 2)
    assert noeud["title"] == "Échantillonneur"
    assert noeud["pos"] == [111.0, 222.0]
    assert noeud["mode"] == 4


def test_dry_run_n_ecrit_rien(actif, mcp_app):
    chemin = _creer_workflow(actif)
    avant = chemin.read_text(encoding="utf-8")
    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "node_move", {
        "file": "demo.json", "node_id": 2, "x": 5, "y": 5, "dry_run": True,
    }, jeton)
    donnees = _donnees(corps["result"])
    assert donnees["applied"] is False
    assert donnees["dry_run"] is True
    assert donnees["workflow"]["nodes"][1]["pos"] == [5.0, 5.0]
    assert chemin.read_text(encoding="utf-8") == avant
    assert not (actif.workflows_dir / "demo.json.bak").exists()


def test_groupes_lecture_creation_edition(actif, mcp_app):
    chemin = _creer_workflow(actif)
    _, corps, _ = _appeler(actif, "groups_list", {"file": "demo.json"}, actif.jeton)
    assert _donnees(corps["result"])["count"] == 1

    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "group_create", {
        "file": "demo.json", "title": "Nouveau", "x": 0, "y": 0,
        "width": 100, "height": 80,
    }, jeton)
    assert _donnees(corps["result"])["changes"]["group"]["title"] == "Nouveau"

    _, corps, _ = _appeler(actif, "group_edit", {
        "file": "demo.json", "index": 0, "title": "Renommé", "color": "#3f789e",
    }, jeton)
    assert _donnees(corps["result"])["changes"]["group"]["title"] == "Renommé"
    disque = json.loads(chemin.read_text(encoding="utf-8"))
    assert disque["groups"][0]["title"] == "Renommé"
    assert len(disque["groups"]) == 2


# ═══════════════════════════ ⑤ File d'exécution ════════════════════════════


def test_queue_status_appelle_get_queue(actif, mcp_app):
    _, corps, _ = _appeler(actif, "queue_status", {}, actif.jeton)
    donnees = _donnees(corps["result"])
    assert donnees["running_count"] == 1
    assert donnees["pending_count"] == 1
    assert donnees["running"][0]["prompt_id"] == "en-cours"
    assert ("GET", "/queue") in actif.server.chemins()


def test_queue_cancel_clear_interrupt_appellent_les_bons_endpoints(actif, mcp_app):
    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "queue_cancel",
                           {"prompt_ids": ["a", "b"]}, jeton)
    assert corps["result"]["isError"] is False
    _, _, _ = _appeler(actif, "queue_clear", {}, jeton)
    _, _, _ = _appeler(actif, "interrupt", {}, jeton)
    appels = actif.server.appels
    assert {"method": "POST", "path": "/queue", "body": {"delete": ["a", "b"]}} in appels
    assert {"method": "POST", "path": "/queue", "body": {"clear": True}} in appels
    assert {"method": "POST", "path": "/interrupt", "body": {}} in appels


def test_queue_cancel_refuse_une_liste_vide(actif, mcp_app):
    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "queue_cancel", {"prompt_ids": []}, jeton)
    assert corps["result"]["isError"] is True


# ═════════════════ ⑥ Lecture seule : résumé, nœuds, modèles ═══════════════


def test_lecture_seule_suffit_pour_resume_et_noeuds(actif, mcp_app):
    """Aucune permission ``ecriture`` : les outils de lecture fonctionnent."""
    _creer_workflow(actif)
    for nom, arguments in (
        ("workflow_summary", {"file": "demo.json"}),
        ("node_get", {"file": "demo.json", "node_id": 2}),
        ("node_widgets", {"file": "demo.json", "node_id": 2}),
        ("node_connections", {"file": "demo.json", "node_id": 2}),
        ("nodes_list", {}),
        ("node_schema", {"type": "KSampler"}),
        ("models_list", {}),
    ):
        _, corps, _ = _appeler(actif, nom, arguments, actif.jeton)
        assert corps["result"]["isError"] is False, nom
    _, corps, _ = _appeler(actif, "workflow_summary", {"file": "demo.json"}, actif.jeton)
    resume = _donnees(corps["result"])
    assert resume["totals"]["nodes"] == 2
    assert resume["totals"]["links"] == 1
    assert {"type": "KSampler", "count": 1} in resume["node_types"]
    assert resume["validation_errors"] == 0

    _, corps, _ = _appeler(actif, "node_widgets", {"file": "demo.json", "node_id": 2}, actif.jeton)
    widgets = _donnees(corps["result"])
    assert widgets["widgets"]["steps"] == 20
    assert widgets["widget_names"][:3] == ["seed", "control_after_generate", "steps"]

    _, corps, _ = _appeler(actif, "models_list", {}, actif.jeton)
    modeles = _donnees(corps["result"])
    assert modeles["categories"]["checkpoints"]["files"] == ["autre.ckpt", "model.safetensors"]


def test_validate_model_stack_sans_base_ne_cree_rien(actif, mcp_app):
    """Sans base de connaissance, la validation reste possible et n'écrit rien."""
    _creer_workflow(actif)
    _, corps, _ = _appeler(actif, "validate_model_stack", {"file": "demo.json"}, actif.jeton)
    assert corps["result"]["isError"] is False
    assert not (actif.tmp_path / "holaf_utilities.sqlite").exists()


# ═════════════════════════ ⑦ Canvas (WebSocket) ════════════════════════════


def test_canvas_diffuse_les_evenements(actif, mcp_app):
    jeton = _reglages_ecriture(actif)
    for nom, arguments, attendu in (
        ("focus_view", {"node_id": 2}, "aih-mcp-focus-view"),
        ("select_node", {"node_id": 2}, "aih-mcp-select-node"),
        ("open_subgraph", {"subgraph_name": "Sub"}, "aih-mcp-open-subgraph"),
        ("close_subgraph", {}, "aih-mcp-close-subgraph"),
    ):
        _, corps, _ = _appeler(actif, nom, arguments, jeton)
        donnees = _donnees(corps["result"])
        assert donnees["delivered"] is True, nom
        assert donnees["event"] == attendu
    assert [evenement for evenement, _ in actif.diffusions] == [
        "aih-mcp-focus-view", "aih-mcp-select-node",
        "aih-mcp-open-subgraph", "aih-mcp-close-subgraph",
    ]


def test_focus_view_sans_cible_est_refuse(actif, mcp_app):
    jeton = _reglages_ecriture(actif)
    _, corps, _ = _appeler(actif, "focus_view", {}, jeton)
    assert corps["result"]["isError"] is True

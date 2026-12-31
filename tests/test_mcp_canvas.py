# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Passerelle MCP — LOT « CANVAS ACTIF » : le pont BIDIRECTIONNEL entre la page
# ComfyUI et le serveur MCP.
#
# Ce que ces tests verrouillent (chacun ÉCHOUE sans le nouveau code) :
#
#   1. lecture — l'état publié par la page (POST /aih/mcp/canvas) est résumé
#      par ``workflow_actif`` (nœuds, widgets, liens, groupes, nom, modifié,
#      âge) et rendu intégralement par ``workflow_actif_json`` ;
#   2. aucune page ouverte (ou état périmé) ⇒ message LISIBLE en ``isError``,
#      jamais une exception ni une erreur JSON-RPC -32603 ;
#   3. ordre — un outil qui vise le canvas actif dépose un ordre ; la page le
#      récupère, l'exécute sur le graphe vivant, renvoie son résultat, et
#      l'appel MCP rend CE résultat ;
#   4. page muette ⇒ erreur lisible « pas de réponse de la page » (attente
#      bornée) ;
#   5. cible='fichier' continue de fonctionner exactement comme avant ;
#   6. ``workflow_actif_save`` écrit le contenu de la PAGE (relu à l'instant)
#      dans le fichier, avec sauvegarde .bak ;
#   7. corps trop volumineux ⇒ 413 ; résultat d'ordre inconnu ⇒ ignoré ;
#   8. permissions : ``lecture`` suffit aux outils de lecture du canvas,
#      ``ecriture`` est REQUISE pour une mutation du canvas actif.
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python AIH_SKIP_JS=1 ./run_tests.sh

import asyncio
import json
import sys
import time
import types
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

JETON = "jeton-canvas-0123456789abcdef"


def workflow_ouvert():
    """Graphe OUVERT simulé (format UI) : deux nœuds, un lien, un groupe."""
    return {
        "version": 0.4,
        "nodes": [
            {
                "id": 1,
                "type": "CheckpointLoaderSimple",
                "title": "Chargeur",
                "pos": [0, 0],
                "size": [210, 60],
                "mode": 0,
                "inputs": [],
                "outputs": [{"name": "MODEL", "type": "MODEL", "links": [1], "slot_index": 0}],
                "widgets_values": ["model.safetensors"],
            },
            {
                "id": 2,
                "type": "KSampler",
                "title": "Sampleur",
                "pos": [300, 0],
                "size": [300, 260],
                "mode": 0,
                "inputs": [{"name": "model", "type": "MODEL", "link": 1}],
                "outputs": [],
                "widgets_values": [42, "fixed", 20, 7.0, "euler", "normal", 1.0],
            },
        ],
        "links": [[1, 1, 0, 2, 0, "MODEL"]],
        "groups": [{"title": "Base", "bounding": [0, -60, 600, 400], "color": "#335"}],
    }


# ═══════════════════════════════ Environnement ══════════════════════════════


@pytest.fixture()
def env(tmp_path, monkeypatch):
    faux_folder_paths = types.ModuleType("folder_paths")
    faux_folder_paths.get_user_directory = lambda: str(tmp_path)
    faux_folder_paths.get_filename_list = lambda categorie: []
    monkeypatch.setitem(sys.modules, "folder_paths", faux_folder_paths)
    monkeypatch.setenv("AIH_SKIP_USER_MIGRATION", "1")
    monkeypatch.delenv("AIH_USER_ROOT", raising=False)

    from aih import mcp_canvas
    from aih import mcp_comfy
    from aih import mcp_gateway
    from aih import routes as aih_routes

    blobby_file = tmp_path / "blobby.json"
    monkeypatch.setattr(aih_routes, "_get_blobby_file", lambda: str(blobby_file))
    workflows_dir = tmp_path / "workflows"
    workflows_dir.mkdir()
    monkeypatch.setattr(aih_routes, "_get_workflows_dir", lambda: str(workflows_dir))

    mcp_gateway.reinitialiser_clients()
    mcp_canvas.reinitialiser()
    yield types.SimpleNamespace(
        gateway=mcp_gateway,
        canvas=mcp_canvas,
        comfy=mcp_comfy,
        routes=aih_routes,
        blobby_file=blobby_file,
        workflows_dir=workflows_dir,
        tmp_path=tmp_path,
    )
    mcp_canvas.reinitialiser()


def _reglages(env, **valeurs):
    donnees = {"blobbyMcpEnabled": True, "blobbyMcpToken": JETON}
    donnees.update(valeurs)
    env.blobby_file.write_text(json.dumps(donnees), encoding="utf-8")
    return JETON


def _app_pour(env):
    """⚠️ ``web.Application`` est lié à sa boucle : une instance PAR APPEL."""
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
        return reponse.status, (json.loads(texte) if texte.strip() else None)


def _appeler(env, nom, arguments, **reglages):
    """Appelle un outil par le transport JSON-RPC RÉEL (permissions appliquées)."""
    _reglages(env, **reglages)

    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": nom, "arguments": arguments},
        }, jeton=JETON)

    return _executer(env, scenario)


def _outil(env, nom, arguments, **reglages):
    """``(resultat_outil, donnees_json)`` — ``donnees_json`` vaut None si erreur."""
    _, corps = _appeler(env, nom, arguments, **reglages)
    resultat = corps["result"]
    if resultat.get("isError"):
        return resultat, None
    return resultat, json.loads(resultat["content"][0]["text"])


def _texte(resultat):
    return resultat["content"][0]["text"]


def _publier(env, **charge):
    """POST /aih/mcp/canvas (ce que fait le pont JS à chaque tick)."""
    corps = {"client": "page-de-test", "workflow": workflow_ouvert(),
             "signature": "fnv1a:abc", "nom_fichier": "workflows/demo.json",
             "modifie": True}
    corps.update(charge)

    async def scenario(client):
        async with client.post("/aih/mcp/canvas", json=corps) as reponse:
            return reponse.status, await reponse.json()

    return _executer(env, scenario)


def _post_json(env, chemin, payload):
    async def scenario(client):
        async with client.post(chemin, json=payload) as reponse:
            return reponse.status, await reponse.json()

    return _executer(env, scenario)


#: Opérations que la « page » simulée sait exécuter (miroir du pont JS).
def _appliquer(graphe, ordre):
    """Exécute un ordre sur le graphe simulé (comme le fait Blobby dans la page)."""
    operation = ordre["operation"]
    args = ordre.get("arguments") or {}
    if operation == "graph_json":
        return True, graphe, None
    if operation == "set_widget_value":
        for noeud in graphe["nodes"]:
            if noeud["id"] == args.get("id"):
                valeurs = noeud["widgets_values"]
                index = args.get("widget")
                if not isinstance(index, int):
                    index = 2 if noeud["type"] == "KSampler" else 0
                if index >= len(valeurs):
                    return False, None, "index de widget hors bornes"
                valeurs[index] = args.get("value")
                return True, {"data": {"node": noeud["id"], "widget": index,
                                       "value": args.get("value")},
                              "snapshot_id": "u1-test"}, None
        return False, None, "nœud introuvable"
    if operation == "move_node":
        for noeud in graphe["nodes"]:
            if noeud["id"] == args.get("id"):
                noeud["pos"] = [args.get("x"), args.get("y")]
                return True, {"data": {"node": noeud["id"], "pos": noeud["pos"]},
                              "snapshot_id": "u2-test"}, None
        return False, None, "nœud introuvable"
    return False, None, "opération non simulée: " + str(operation)


async def _page(client, etat):
    """Page ComfyUI simulée : publie l'état, exécute les ordres, renvoie tout."""
    while not etat["stop"]:
        charge = {
            "client": "page-de-test",
            "workflow": etat["graphe"],
            "signature": "fnv1a:%d" % etat["ticks"],
            "nom_fichier": "workflows/demo.json",
            "modifie": True,
        }
        async with client.post("/aih/mcp/canvas", json=charge) as reponse:
            corps = await reponse.json()
        for ordre in (corps.get("ordres") or []):
            etat["ordres"].append(ordre)
            ok, donnees, erreur = _appliquer(etat["graphe"], ordre)
            async with client.post("/aih/mcp/canvas/resultat", json={
                "id": ordre["id"], "ok": ok, "donnees": donnees, "erreur": erreur,
            }) as reponse2:
                await reponse2.json()
        etat["ticks"] += 1
        await asyncio.sleep(0.02)


def _appeler_avec_page(env, nom, arguments, **reglages):
    """Appelle un outil pendant qu'une page simulée tourne (chaîne complète)."""
    _reglages(env, **reglages)
    etat = {"stop": False, "ordres": [], "graphe": workflow_ouvert(), "ticks": 0}

    async def scenario(client):
        tache = asyncio.create_task(_page(client, etat))
        # La page a TOUJOURS publié au moins une fois avant l'appel MCP (sinon
        # « aucune page ouverte » est la bonne réponse, et le test testerait
        # une course, pas le pont).
        for _ in range(200):
            if etat["ticks"] >= 1:
                break
            await asyncio.sleep(0.01)
        try:
            statut, corps = await _rpc(client, {
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": nom, "arguments": arguments},
            }, jeton=JETON)
        finally:
            etat["stop"] = True
            await tache
        return statut, corps

    return _executer(env, scenario), etat


# ═══════════════ ① Lecture du canvas actif : état publié ═══════════════════


def test_aucune_page_ouverte_rend_un_message_lisible(env):
    """Sans publication : ``isError`` + message, jamais une erreur JSON-RPC."""
    statut, corps = _appeler(env, "workflow_actif", {})
    assert statut == 200, "le transport ne doit pas échouer"
    assert "error" not in corps, "aucune erreur JSON-RPC : l'outil répond"
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "aucune page ComfyUI ouverte" in _texte(resultat)


def test_publication_puis_resume_du_canvas_actif(env):
    """Le graphe publié par la page est résumé (nœuds, widgets, liens, groupes)."""
    statut, corps = _publier(env)
    assert statut == 200
    assert corps["ok"] is True
    assert corps["ordres"] == []

    resultat, donnees = _outil(env, "workflow_actif", {})
    assert resultat["isError"] is False, _texte(resultat)
    assert donnees["nom_fichier"] == "demo.json", "préfixe workflows/ retiré"
    assert donnees["modifie"] is True
    assert donnees["publie_il_y_a_s"] < 5
    assert donnees["nodes_total"] == 2
    assert [n["id"] for n in donnees["nodes"]] == [1, 2]
    assert donnees["nodes"][1]["type"] == "KSampler"
    assert donnees["nodes"][1]["title"] == "Sampleur"
    assert "20" in [str(v) for v in donnees["nodes"][1]["widgets"].values()], \
        "les valeurs de widgets sont dans le résumé"
    assert donnees["links_total"] == 1
    assert donnees["links"][0]["origin_id"] == 1
    assert donnees["groups"][0]["title"] == "Base"
    assert donnees["graph"]["totals"]["nodes"] == 2


def test_workflow_actif_json_rend_le_graphe_complet(env):
    _publier(env)
    resultat, donnees = _outil(env, "workflow_actif_json", {})
    assert resultat["isError"] is False, _texte(resultat)
    assert donnees["target"] == "actif"
    assert len(donnees["workflow"]["nodes"]) == 2
    assert donnees["nom_fichier"] == "demo.json"


def test_workflow_read_et_summary_suivent_la_cible(env):
    """``cible='actif'`` (défaut sans file) lit le canvas ; ``file`` le fichier."""
    _publier(env)
    (env.workflows_dir / "demo.json").write_text("{}", encoding="utf-8")
    fichier = env.workflows_dir / "demo.json"
    fichier.write_text(json.dumps(workflow_ouvert()), encoding="utf-8")

    _, resume_canvas = _outil(env, "workflow_summary", {})
    assert resume_canvas["target"] == "actif"
    assert resume_canvas["totals"]["nodes"] == 2

    _, resume_fichier = _outil(env, "workflow_summary", {"file": "demo.json"})
    assert resume_fichier["file"] == "demo.json"
    assert "target" not in resume_fichier, "un fichier ne porte pas de cible canvas"

    _, lu_canvas = _outil(env, "workflow_read", {})
    assert lu_canvas["target"] == "actif"

    _, lu_fichier = _outil(env, "workflow_read", {"file": "demo.json"})
    assert lu_fichier["file"] == "demo.json"


def test_etat_perime_dit_perime(env, monkeypatch):
    """Au-delà de la péremption : message lisible (pas de faux « page ouverte »)."""
    _publier(env)
    monkeypatch.setattr(env.canvas, "PEREMPTION_S", 0.05)
    time.sleep(0.1)
    statut, corps = _appeler(env, "workflow_actif", {})
    assert statut == 200 and "error" not in corps
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "PÉRIMÉ" in _texte(resultat)
    assert "aucune page ComfyUI ouverte" in _texte(resultat)


def test_json_trop_gros_refuse_lisiblement(env, monkeypatch):
    _publier(env)
    monkeypatch.setattr(env.canvas, "MAX_JSON_RENDU", 10)
    _, corps = _appeler(env, "workflow_actif_json", {})
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "borne de rendu" in _texte(resultat)


# ═══════════════ ② Canal d'ordres : page → résultat → MCP ══════════════════


def test_ordre_depose_part_et_le_resultat_revient_au_mcp(env):
    """⚠️ TEST CENTRAL : l'ordre part, la page l'exécute, le résultat revient."""
    (_, corps), etat = _appeler_avec_page(
        env, "node_set_widget",
        {"node_id": 2, "widget": 2, "value": 33}, blobbyMcpPermEcriture=True,
    )
    resultat = corps["result"]
    assert resultat["isError"] is False, _texte(resultat)
    donnees = json.loads(resultat["content"][0]["text"])
    assert donnees["target"] == "actif"
    assert donnees["operation"] == "set_widget_value", "l'ordre vise l'opération Blobby"
    assert donnees["result"]["data"]["value"] == 33
    assert donnees["snapshot_id"] == "u1-test", "mutation annulable : snapshot remonté"

    assert len(etat["ordres"]) == 1
    ordre = etat["ordres"][0]
    assert ordre["operation"] == "set_widget_value"
    assert ordre["arguments"]["id"] == 2
    assert ordre["arguments"]["widget"] == 2
    assert ordre["arguments"]["value"] == 33
    assert ordre["arguments"]["subgraph"] == "root"

    # Le graphe VIVANT de la page a réellement changé.
    valeurs = etat["graphe"]["nodes"][1]["widgets_values"]
    assert valeurs[2] == 33, "la mutation a changé le graphe de la page"


def test_page_muette_rend_une_erreur_lisible(env, monkeypatch):
    """Un ordre sans réponse expire : erreur lisible, jamais un blocage."""
    _publier(env)
    monkeypatch.setattr(env.canvas, "ATTENTE_ORDRE_S", 0.2)
    statut, corps = _appeler(env, "node_move", {"node_id": 1, "x": 5, "y": 6},
                             blobbyMcpPermEcriture=True)
    assert statut == 200
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "pas de réponse de la page ComfyUI" in _texte(resultat)


def test_mutation_sans_page_ouverte_est_lisible(env):
    _, corps = _appeler(env, "node_remove", {"node_id": 1},
                        blobbyMcpPermEcriture=True)
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "aucune page ComfyUI ouverte" in _texte(resultat)


def test_page_qui_refuse_l_operation_remonte_son_message(env):
    """Un refus exécuté dans la page devient un ``isError`` avec SON message."""
    (_, corps), _etat = _appeler_avec_page(
        env, "node_move", {"node_id": 999, "x": 1, "y": 2},
        blobbyMcpPermEcriture=True,
    )
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "nœud introuvable" in _texte(resultat)


def test_dry_run_refuse_sur_le_canvas(env):
    _publier(env)
    _, corps = _appeler(env, "node_set_widget",
                        {"node_id": 2, "widget": 2, "value": 1, "dry_run": True},
                        blobbyMcpPermEcriture=True)
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "dry_run" in _texte(resultat)


def test_resultat_d_ordre_inconnu_est_ignore(env):
    statut, corps = _post_json(env, "/aih/mcp/canvas/resultat",
                               {"id": "inconnu-1", "ok": True, "donnees": {}})
    assert statut == 200
    assert corps["known"] is False


def test_corps_trop_volumineux_refuse_413(env, monkeypatch):
    monkeypatch.setattr(env.canvas, "MAX_CORPS_OCTETS", 64)
    statut, corps = _publier(env)
    assert statut == 413
    assert "trop volumineux" in corps["error"]


def test_corps_au_dela_de_la_borne_refuse_413(env, monkeypatch):
    """Borne dépassée par un corps de PLUSIEURS tampons (compteur, pas annonce)."""
    monkeypatch.setattr(env.canvas, "MAX_CORPS_OCTETS", 256 * 1024)
    graphe = _graphe_volumineux("a" * (300 * 1024))
    statut, corps = _publier(env, workflow=graphe)
    assert statut == 413
    assert "trop volumineux" in corps["error"]


#: Un corps plus gros que le premier tampon d'un ``StreamReader`` (~64–128 Kio).
GROS_CORPS = (300 * 1024, 1024 * 1024)


def _graphe_volumineux(texte):
    """Graphe OUVERT dont la sérialisation dépasse la taille de ``texte``."""
    graphe = workflow_ouvert()
    graphe["nodes"][0]["widgets_values"] = [texte]
    return graphe


@pytest.mark.parametrize("taille", GROS_CORPS)
def test_corps_volumineux_est_lu_en_entier(env, taille):
    """RÉGRESSION : ``request.content.read(MAX+1)`` tronquait le corps au-delà
    du premier tampon (JSON illisible ⇒ 400 « corps JSON invalide »)."""
    graphe = _graphe_volumineux("g" * taille)
    attendu = len(json.dumps(graphe, ensure_ascii=False))
    assert attendu > taille

    statut, corps = _publier(env, workflow=graphe)
    assert statut == 200 and corps["ok"] is True, corps
    # Le graphe est arrivé ENTIER : sa taille sérialisée le prouve.
    assert env.canvas.etat_courant()["octets"] == attendu
    assert env.canvas.etat_courant()["workflow"] == graphe


def test_resultat_d_ordre_volumineux_est_lu_en_entier(env):
    """Même correction sur ``POST /aih/mcp/canvas/resultat``."""
    charge = {"id": "ordre-inexistant", "ok": True,
              "donnees": {"graphe": "r" * (300 * 1024)}}
    statut, corps = _post_json(env, "/aih/mcp/canvas/resultat", charge)
    assert statut == 200 and corps["ok"] is True, corps
    assert corps["known"] is False


def test_publication_invalide_refusee_400(env):
    statut, corps = _post_json(env, "/aih/mcp/canvas", {"workflow": "pas un objet"})
    assert statut == 400
    assert "objet JSON" in corps["error"]


def test_battement_sans_graphe_garde_l_etat_publie(env):
    """Un tick sans graphe (signature inchangée) rafraîchit la présence."""
    _publier(env)
    statut, corps = _post_json(env, "/aih/mcp/canvas",
                               {"client": "page-de-test", "signature": "fnv1a:abc"})
    assert statut == 200 and corps["ok"] is True
    _, donnees = _outil(env, "workflow_actif", {})
    assert donnees["nodes_total"] == 2, "le graphe précédent est conservé"


# ═══════════════ ③ Cible « fichier » : inchangée ═══════════════════════════


def test_cible_fichier_ecrit_toujours_le_fichier_avec_bak(env):
    fichier = env.workflows_dir / "demo.json"
    fichier.write_text(json.dumps(workflow_ouvert()), encoding="utf-8")
    resultat, donnees = _outil(
        env, "node_set_widget",
        {"file": "demo.json", "node_id": 2, "widget": 2, "value": 55},
        blobbyMcpPermEcriture=True,
    )
    assert resultat["isError"] is False, _texte(resultat)
    assert donnees["applied"] is True
    assert donnees["file"] == "demo.json"
    assert (env.workflows_dir / "demo.json.bak").exists()
    ecrit = json.loads(fichier.read_text(encoding="utf-8"))
    assert ecrit["nodes"][1]["widgets_values"][2] == 55


def test_cible_fichier_explicite_avec_file(env):
    """``cible='fichier'`` + ``file`` reste le chemin d'écriture historique."""
    fichier = env.workflows_dir / "demo.json"
    fichier.write_text(json.dumps(workflow_ouvert()), encoding="utf-8")
    resultat, donnees = _outil(
        env, "node_move",
        {"file": "demo.json", "cible": "fichier", "node_id": 1, "x": 9, "y": 9},
        blobbyMcpPermEcriture=True,
    )
    assert resultat["isError"] is False, _texte(resultat)
    assert donnees["applied"] is True


def test_cible_fichier_sans_file_refuse_lisiblement(env):
    _, corps = _appeler(env, "node_get", {"cible": "fichier", "node_id": 1})
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "file" in _texte(resultat)


# ═══════════════ ④ workflow_actif_save ═════════════════════════════════════


def test_workflow_actif_save_ecrit_le_contenu_de_la_page(env):
    """Le contenu écrit est celui RELU dans la page, pas la publication."""
    ancien = workflow_ouvert()
    ancien["nodes"] = ancien["nodes"][:1]
    cible = env.workflows_dir / "demo.json"
    cible.write_text(json.dumps(ancien), encoding="utf-8")

    (_, corps), etat = _appeler_avec_page(env, "workflow_actif_save", {},
                                          blobbyMcpPermEcriture=True)
    resultat = corps["result"]
    assert resultat["isError"] is False, _texte(resultat)
    donnees = json.loads(resultat["content"][0]["text"])
    assert donnees["file"] == "demo.json"
    assert donnees["backup"] and donnees["backup"].endswith(".bak")
    ecrit = json.loads(cible.read_text(encoding="utf-8"))
    assert len(ecrit["nodes"]) == 2, "le fichier porte le graphe VIVANT de la page"
    assert any(o["operation"] == "graph_json" for o in etat["ordres"])


def test_workflow_actif_save_exige_un_nom_ou_file(env):
    (_, corps), _etat = _appeler_avec_page(
        env, "workflow_actif_save", {}, blobbyMcpPermEcriture=True,
    )  # la page simulée publie nom_fichier = workflows/demo.json
    resultat = corps["result"]
    assert resultat["isError"] is False, _texte(resultat)
    assert (env.workflows_dir / "demo.json").exists()


def test_workflow_actif_save_refuse_une_evasion_de_chemin(env):
    _, corps = _appeler(env, "workflow_actif_save", {"file": "../evasion.json"},
                        blobbyMcpPermEcriture=True)
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "refusé" in _texte(resultat)
    assert not (env.tmp_path / "evasion.json").exists()


# ═══════════════ ⑤ Permissions ═════════════════════════════════════════════


def test_lecture_suffit_pour_lire_le_canvas(env):
    """Avec la seule permission ``lecture`` : les deux outils de lecture marchent."""
    _publier(env)
    for nom in ("workflow_actif", "workflow_actif_json"):
        resultat, _donnees = _outil(env, nom, {})
        assert resultat["isError"] is False, nom + " : " + _texte(resultat)


def test_ecriture_requise_pour_une_mutation_du_canvas(env):
    """Sans ``ecriture``, une mutation du canvas est refusée par la passerelle."""
    _publier(env)
    _, corps = _appeler(env, "node_set_widget",
                        {"node_id": 2, "widget": 2, "value": 1})
    assert corps["error"]["code"] == -32602
    _, corps2 = _appeler(env, "workflow_actif_save", {})
    assert corps2["error"]["code"] == -32602


def test_les_outils_canvas_sont_documentes_comme_distincts_des_fichiers(env):
    """``tools/list`` dit que le canvas actif n'est pas un fichier (2 sources)."""
    _reglages(env, blobbyMcpPermEcriture=True)

    async def scenario(client):
        statut, corps = await _rpc(client, {
            "jsonrpc": "2.0", "id": 2, "method": "tools/list",
        }, jeton=JETON)
        return {o["name"]: o for o in corps["result"]["tools"]}

    outils = _executer(env, scenario)
    assert "canvas" in outils["workflow_actif"]["description"].lower()
    assert "DISTINCTE" in outils["workflow_actif"]["description"]
    schema = outils["node_set_widget"]["inputSchema"]["properties"]
    assert schema["cible"]["enum"] == ["actif", "fichier"]
    assert "file" not in outils["node_set_widget"]["inputSchema"].get("required", [])

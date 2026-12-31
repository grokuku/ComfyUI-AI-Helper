# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Passerelle MCP — LOT ② : transport + authentification + protocole JSON-RPC.
#
# Verrouille le CONTRAT COMPLET de ``aih/mcp_gateway.py`` (aucun outil métier) :
#
#   1. transport « Streamable HTTP » : POST /mcp répond en JSON, GET /mcp ⇒ 405
#      + ``Allow: POST`` (aucun flux SSE dans ce lot), serveur SANS ÉTAT ;
#   2. protocole JSON-RPC 2.0 : ``initialize`` (protocolVersion, capabilities,
#      serverInfo), ``notifications/initialized`` (202 sans corps), ``ping``,
#      ``tools/list``, ``tools/call`` et les erreurs standard (-32700, -32600,
#      -32601, -32602) — toujours des erreurs PROPRES, jamais de trace ;
#   3. authentification (PREMIÈRE du pack) : Bearer + ``hmac.compare_digest``,
#      jeton ≥ 32 octets stocké dans ``blobby.json``, sans/mauvais jeton ⇒ 401
#      SANS détail, régénération ⇒ l'ancien jeton ne vaut plus rien ;
#   4. interrupteurs : ``blobbyMcpEnabled`` (dédié) et mode companion « Inactif »
#      ⇒ 503 même avec le bon jeton ;
#   5. registre : outil à permission refusée JAMAIS listé (et non appelable) ;
#   6. sécurité : POST /mcp EXCLU du middleware CSRF du pack (le contrôle
#      ``Origin`` est fait par la passerelle ⇒ 403), corps borné, aucun jeton
#      dans les journaux ;
#   7. conformité 2025-06-18 : versions supportées « 2025-06-18 »/« 2025-03-26 »
#      (PAS « 2024-11-05 », transport HTTP+SSE), en-tête ``MCP-Protocol-Version``
#      inconnu ⇒ 400 (``initialize`` exempté, absent toléré), en-tête ``Origin``
#      étranger ⇒ 403 sur POST **et** GET /mcp.
#
# Les tests exercent le CODE RÉEL : l'app aiohttp est montée sur les routes
# réellement enregistrées par ``mcp_gateway.enregistrer_routes`` et le
# middleware CSRF est extrait par AST du ``__init__.py`` racine (qui importe
# ``server`` de ComfyUI et n'est donc pas importable ici).
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python AIH_SKIP_JS=1 ./run_tests.sh

import ast
import asyncio
import json
import logging
import secrets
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

INIT_FILE = PACKAGE_DIR / "__init__.py"


# ═══════════════════════════ Harnais de test ════════════════════════════════


@pytest.fixture()
def gateway(tmp_path, monkeypatch):
    """Charge ``aih.mcp_gateway`` avec ``blobby.json`` pointé sur ``tmp_path``.

    Même technique que ``test_blobby_shell_access.py`` : ``folder_paths`` est
    simulé, la migration des données utilisateur est neutralisée, et le chemin
    de ``blobby.json`` est injecté sur ``aih.routes`` (source unique de la
    résolution du chemin, réutilisée par la passerelle).
    """
    fake_folder_paths = types.ModuleType("folder_paths")
    fake_folder_paths.get_user_directory = lambda: str(tmp_path)
    monkeypatch.setitem(sys.modules, "folder_paths", fake_folder_paths)
    monkeypatch.setenv("AIH_SKIP_USER_MIGRATION", "1")
    monkeypatch.delenv("AIH_USER_ROOT", raising=False)

    from aih import mcp_gateway
    from aih import routes as aih_routes

    blobby_file = tmp_path / "blobby.json"
    monkeypatch.setattr(aih_routes, "_get_blobby_file", lambda: str(blobby_file))

    mcp_gateway.reinitialiser_clients()
    yield types.SimpleNamespace(
        gateway=mcp_gateway,
        routes=aih_routes,
        blobby_file=blobby_file,
    )
    mcp_gateway.reinitialiser_clients()


def _write_settings(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")


@pytest.fixture()
def actif(gateway):
    """Passerelle ACTIVÉE avec un jeton connu (état de départ nominal)."""
    jeton = gateway.gateway.generer_jeton()
    _write_settings(gateway.blobby_file, {
        "blobbyMcpEnabled": True,
        "blobbyMcpToken": jeton,
    })
    gateway.jeton = jeton
    return gateway


@pytest.fixture()
def mcp_app(gateway):
    """App aiohttp sur les routes MCP RÉELLES (sans middleware CSRF)."""
    table = web.RouteTableDef()
    gateway.gateway.enregistrer_routes(table)
    app = web.Application()
    app.add_routes(table)
    return app


def _extract_csrf_middleware(namespace):
    """Extrait le VRAI middleware CSRF du ``__init__.py`` racine (par AST).

    Le paquet racine importe ``server`` (ComfyUI) : il n'est pas importable
    ici. On n'exécute donc QUE les nœuds nécessaires (constante d'exemption +
    middleware et ses helpers de comparaison d'hôtes).
    """
    tree = ast.parse(INIT_FILE.read_text(encoding="utf-8"))
    fonctions = {
        "holaf_csrf_middleware",
        "_holaf_is_csrf_exempt",
        "_holaf_normalize_host",
        "_holaf_allowed_hosts",
    }
    constantes = {"HOLAF_CSRF_EXEMPT_PATHS"}
    picked = []
    for noeud in tree.body:
        if isinstance(noeud, (ast.FunctionDef, ast.AsyncFunctionDef)) and noeud.name in fonctions:
            noeud.decorator_list = []
            picked.append(noeud)
        elif isinstance(noeud, ast.Assign):
            cibles = {c.id for c in noeud.targets if isinstance(c, ast.Name)}
            if cibles & constantes:
                picked.append(noeud)
    trouvees = {n.name for n in picked if hasattr(n, "name")}
    assert trouvees == fonctions, f"middleware CSRF introuvable dans {INIT_FILE}"

    fake_config = types.SimpleNamespace(
        get_config_parser=lambda: types.SimpleNamespace(
            get=lambda *args, **kwargs: ""
        )
    )
    namespace.update({"web": web, "holaf_config": fake_config})
    module = ast.Module(body=picked, type_ignores=[])
    exec(compile(ast.fix_missing_locations(module), str(INIT_FILE), "exec"), namespace)
    return namespace["holaf_csrf_middleware"], namespace["HOLAF_CSRF_EXEMPT_PATHS"]


@pytest.fixture()
def csrf_app(gateway):
    """App aiohttp AVEC le middleware CSRF réel du pack + routes MCP réelles."""
    table = web.RouteTableDef()
    gateway.gateway.enregistrer_routes(table)

    async def _control(request):
        return web.json_response({"ok": True})

    table.post("/aih/controle-csrf")(_control)

    brute, _ = _extract_csrf_middleware({})
    # L'AST a retiré le décorateur : on le réapplique (aiohttp ≥ 3.9 distingue
    # les middlewares « old style » (app, handler) des « new style »).
    middleware = web.middleware(brute)
    app = web.Application(middlewares=[middleware])
    app.add_routes(table)
    return app


def _executer(app, scenario):
    """Joue ``scenario(client)`` dans UNE SEULE boucle asyncio (puis ferme)."""

    async def run():
        client = TestClient(TestServer(app))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(run())


def _auth(jeton):
    return {"Authorization": f"Bearer {jeton}"}


async def _rpc(client, message, jeton=None, headers=None):
    """POST /mcp d'un message JSON-RPC ; renvoie (statut, corps décodé, texte)."""
    entetes = dict(headers or {})
    if jeton is not None:
        entetes.update(_auth(jeton))
    async with client.post("/mcp", json=message, headers=entetes) as reponse:
        texte = await reponse.text()
        donnees = json.loads(texte) if texte.strip() else None
        return reponse.status, donnees, texte


# ═════════════════════ ① Transport + protocole JSON-RPC ═════════════════════


def test_initialize_repond_conformement(actif, mcp_app):
    """``initialize`` ⇒ protocolVersion + capabilities.tools + serverInfo."""
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "test", "version": "0"}},
        }, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    resultat = corps["result"]
    assert corps["jsonrpc"] == "2.0"
    assert corps["id"] == 1
    assert resultat["protocolVersion"] == "2025-06-18"
    assert resultat["capabilities"] == {"tools": {"listChanged": False}}
    assert resultat["serverInfo"]["name"] == actif.gateway.NOM_SERVEUR
    assert resultat["serverInfo"]["version"] == actif.gateway.VERSION_SERVEUR


def test_initialize_negocie_une_version_inconnue(actif, mcp_app):
    """Version demandée inconnue ⇒ le serveur impose la sienne (jamais d'écho nu)."""
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 8, "method": "initialize",
            "params": {"protocolVersion": "1999-01-01"},
        }, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"]["protocolVersion"] == actif.gateway.PROTOCOLE_VERSION


# ── Conformité 2025-06-18 : versions de protocole annoncées ────────────────


def test_protocoles_supportes_sans_http_sse(actif):
    """« 2024-11-05 » (transport HTTP+SSE) n'est PAS une version supportée."""
    assert actif.gateway.PROTOCOLES_SUPPORTES == ("2025-06-18", "2025-03-26")
    assert "2024-11-05" not in actif.gateway.PROTOCOLES_SUPPORTES


def test_initialize_2024_11_05_retombe_sur_la_version_du_serveur(actif, mcp_app):
    """Un client qui demande 2024-11-05 reçoit la version du serveur (repli)."""
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 9, "method": "initialize",
            "params": {"protocolVersion": "2024-11-05"},
        }, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"]["protocolVersion"] == actif.gateway.PROTOCOLE_VERSION
    assert corps["result"]["protocolVersion"] != "2024-11-05"


def test_entete_version_non_supportee_400(actif, mcp_app):
    """MUST (spec 2025-06-18) : ``MCP-Protocol-Version`` inconnue ⇒ 400 -32600."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 3, "method": "ping"},
                          jeton=actif.jeton,
                          headers={"MCP-Protocol-Version": "1999-01-01"})

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 400
    assert corps["jsonrpc"] == "2.0"
    assert corps["id"] is None
    assert corps["error"]["code"] == -32600
    assert corps["error"]["message"] == "MCP-Protocol-Version non supportée"
    assert corps["error"]["data"]["supported"] == ["2025-06-18", "2025-03-26"]


def test_entete_version_2024_11_05_refusee_400(actif, mcp_app):
    """La version HTTP+SSE n'est plus acceptée non plus dans l'en-tête."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 4, "method": "tools/list"},
                          jeton=actif.jeton,
                          headers={"MCP-Protocol-Version": "2024-11-05"})

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 400
    assert corps["error"]["code"] == -32600
    assert "2024-11-05" not in corps["error"]["data"]["supported"]


def test_entete_version_supportee_acceptee(actif, mcp_app):
    """Version annoncée connue (les deux) ⇒ traitement normal (200)."""
    async def scenario(client):
        resultats = []
        for version in ("2025-06-18", "2025-03-26"):
            resultats.append(await _rpc(
                client, {"jsonrpc": "2.0", "id": 5, "method": "ping"},
                jeton=actif.jeton,
                headers={"MCP-Protocol-Version": version}))
        return resultats

    for statut, corps, _ in _executer(mcp_app, scenario):
        assert statut == 200
        assert corps["result"] == {}


def test_entete_version_absente_toleree(actif, mcp_app):
    """En-tête absent ⇒ accepté (obligatoire côté client APRÈS négociation)."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 6, "method": "ping"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"] == {}


def test_entete_version_initialize_exempte(actif, mcp_app):
    """``initialize`` est exempté : aucune version n'est négociée avant lui."""
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 7, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18"},
        }, jeton=actif.jeton,
            headers={"MCP-Protocol-Version": "1999-01-01"})

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"]["protocolVersion"] == "2025-06-18"


def test_entete_version_invalide_sur_get(actif, mcp_app):
    """Le contrôle vaut AUSSI pour ``GET /mcp`` ⇒ 400 avant le 405."""
    async def scenario(client):
        entetes = _auth(actif.jeton)
        entetes["MCP-Protocol-Version"] = "1999-01-01"
        async with client.get("/mcp", headers=entetes) as reponse:
            return reponse.status, await reponse.json()

    statut, corps = _executer(mcp_app, scenario)
    assert statut == 400
    assert corps["error"]["code"] == -32600
    assert corps["error"]["data"]["supported"] == ["2025-06-18", "2025-03-26"]


def test_notification_initialized_sans_corps(actif, mcp_app):
    """``notifications/initialized`` ⇒ 202 sans corps (JSON-RPC 2.0)."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "method": "notifications/initialized"},
                          jeton=actif.jeton)

    statut, corps, texte = _executer(mcp_app, scenario)
    assert statut == 202
    assert texte == ""
    assert corps is None


def test_ping(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 2, "method": "ping"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps == {"jsonrpc": "2.0", "id": 2, "result": {}}


def test_get_mcp_sans_flux_sse(actif, mcp_app):
    """Aucun flux serveur→client dans ce lot ⇒ 405 + ``Allow: POST``."""
    async def scenario(client):
        async with client.get("/mcp", headers=_auth(actif.jeton)) as reponse:
            return reponse.status, reponse.headers.get("Allow")

    statut, allow = _executer(mcp_app, scenario)
    assert statut == 405
    assert allow == "POST"


# ═══════════════════════════ ② Authentification ═════════════════════════════


def test_sans_jeton_401_sans_detail(actif, mcp_app):
    """Sans jeton ⇒ 401, corps qui ne révèle RIEN de l'état du serveur."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "initialize"})

    statut, corps, texte = _executer(mcp_app, scenario)
    assert statut == 401
    assert corps == {"error": "unauthorized"}
    # Ni jeton, ni activation, ni nom de serveur : aucun indice exploitable.
    assert "token" not in texte.lower()
    assert "enabled" not in texte.lower()
    assert actif.jeton not in texte


def test_mauvais_jeton_401(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton="mauvais-" + secrets.token_urlsafe(8))

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 401
    assert corps == {"error": "unauthorized"}


def test_bon_jeton_200(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"] == {}


def test_entete_non_bearer_refuse(actif, mcp_app):
    """Un schéma autre que Bearer (Basic, jeton nu) ne passe pas."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          headers={"Authorization": f"Basic {actif.jeton}"})

    statut, _, _ = _executer(mcp_app, scenario)
    assert statut == 401


def test_regeneration_invalide_ancien_jeton(actif, mcp_app):
    """Régénérer ⇒ ancien 401, nouveau 200 (un seul jeton valide à la fois)."""
    async def scenario(client):
        async with client.post("/aih/mcp/token", json={}) as reponse:
            statut, corps = reponse.status, await reponse.json()
        ancien = await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                            jeton=actif.jeton)
        neuf = await _rpc(client, {"jsonrpc": "2.0", "id": 2, "method": "ping"},
                          jeton=corps["token"])
        return statut, corps, ancien, neuf

    statut, corps, ancien, neuf = _executer(mcp_app, scenario)
    assert statut == 200
    nouveau = corps["token"]
    assert nouveau and nouveau != actif.jeton
    assert len(nouveau) >= 43  # ≥ 32 octets d'entropie (base64url)
    assert ancien[0] == 401
    assert neuf[0] == 200
    assert neuf[1]["result"] == {}


def test_jeton_persiste_dans_blobby_json(actif):
    """Le jeton vit dans ``blobby.json`` (même fichier que les barrières)."""
    donnees = json.loads(actif.blobby_file.read_text(encoding="utf-8"))
    assert donnees["blobbyMcpToken"] == actif.jeton
    assert donnees["blobbyMcpEnabled"] is True


def test_premiere_activation_cree_le_jeton(gateway, mcp_app):
    """Aucun jeton ⇒ l'ACTIVATION en crée un (≥32 octets) et le persiste."""
    async def scenario(client):
        async with client.post("/aih/mcp/enabled", json={"enabled": True}) as reponse:
            return reponse.status, await reponse.json()

    statut, corps = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["enabled"] is True
    assert corps["token_created"] is True
    assert corps["token_present"] is True
    jeton = gateway.gateway.jeton_actuel()
    assert len(jeton) >= 43
    assert jeton not in corps["token_masked"]  # masqué côté réponse de réglages


def test_serveur_desactive_refuse_meme_bon_jeton(actif, mcp_app):
    """``blobbyMcpEnabled`` faux ⇒ 503, même avec le jeton correct."""
    _write_settings(actif.blobby_file, {
        "blobbyMcpEnabled": False,
        "blobbyMcpToken": actif.jeton,
    })

    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton=actif.jeton)

    statut, corps, texte = _executer(mcp_app, scenario)
    assert statut == 503
    assert corps == {"error": "service unavailable"}
    assert actif.jeton not in texte


def test_activation_stricte_est_fail_closed(actif, mcp_app):
    """``"true"``/``1``/``"on"`` n'activent PAS la passerelle (strict ``is True``)."""
    async def scenario(client):
        statuts = []
        for valeur in ("true", 1, "on"):
            _write_settings(actif.blobby_file, {
                "blobbyMcpEnabled": valeur,
                "blobbyMcpToken": actif.jeton,
            })
            statut, _, _ = await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                                      jeton=actif.jeton)
            statuts.append((valeur, statut))
        return statuts

    for valeur, statut in _executer(mcp_app, scenario):
        assert statut == 503, f"activation acceptée à tort: {valeur!r}"


def test_mode_inactif_refuse(actif, mcp_app):
    """Mode companion publié et ≠ ``active`` ⇒ 503 même avec le bon jeton."""
    async def scenario(client):
        _write_settings(actif.blobby_file, {
            "blobbyMcpEnabled": True,
            "blobbyMcpToken": actif.jeton,
            "blobbyMode": "inactive",
        })
        inactif = await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                             jeton=actif.jeton)
        _write_settings(actif.blobby_file, {
            "blobbyMcpEnabled": True,
            "blobbyMcpToken": actif.jeton,
            "blobbyMode": "active",
        })
        actif_ = await _rpc(client, {"jsonrpc": "2.0", "id": 2, "method": "ping"},
                            jeton=actif.jeton)
        return inactif, actif_

    inactif, reactif = _executer(mcp_app, scenario)
    assert inactif[0] == 503
    assert reactif[0] == 200


def test_activation_distincte_des_permissions_outil(actif, mcp_app):
    """``blobbyShellAccess``/``blobbyWebDownload`` ne pilotent PAS l'accès serveur."""
    _write_settings(actif.blobby_file, {
        "blobbyMcpEnabled": True,
        "blobbyMcpToken": actif.jeton,
        "blobbyShellAccess": False,
        "blobbyWebDownload": False,
    })

    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton=actif.jeton)

    assert _executer(mcp_app, scenario)[0] == 200


# ═══════════════════════════ ③ Registre d'outils ════════════════════════════


def test_tools_list_contient_outil_trivial(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 3, "method": "tools/list"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    outils = corps["result"]["tools"]
    noms = [outil["name"] for outil in outils]
    assert "server_info" in noms
    entree = next(o for o in outils if o["name"] == "server_info")
    assert entree["description"]
    assert entree["inputSchema"]["type"] == "object"


def test_outil_permission_refusee_non_liste(actif, mcp_app, monkeypatch):
    """Un outil dont la permission est refusée n'est NI listé NI appelable."""
    gate = actif.gateway
    monkeypatch.setitem(gate.OUTILS, "outil_shell", {
        "description": "outil soumis à blobbyShellAccess",
        "schema_json": {"type": "object", "properties": {}},
        "handler": lambda arguments: [{"type": "text", "text": "ne doit pas passer"}],
        "permission": "shell",
    })

    async def lister(client, id_message):
        _, corps, _ = await _rpc(client, {"jsonrpc": "2.0", "id": id_message,
                                          "method": "tools/list"}, jeton=actif.jeton)
        return [outil["name"] for outil in corps["result"]["tools"]]

    async def scenario(client):
        # Barrière shell FERMÉE (défaut) ⇒ outil absent de la liste.
        _write_settings(actif.blobby_file, {
            "blobbyMcpEnabled": True,
            "blobbyMcpToken": actif.jeton,
            "blobbyShellAccess": False,
        })
        ferme = await lister(client, 4)
        # Appel direct de l'outil refusé ⇒ même réponse qu'un outil INCONNU.
        appel = await _rpc(client, {
            "jsonrpc": "2.0", "id": 5, "method": "tools/call",
            "params": {"name": "outil_shell", "arguments": {}},
        }, jeton=actif.jeton)
        # Contrôle NÉGATIF : la même barrière ouverte ⇒ l'outil apparaît.
        _write_settings(actif.blobby_file, {
            "blobbyMcpEnabled": True,
            "blobbyMcpToken": actif.jeton,
            "blobbyShellAccess": True,
        })
        ouvert = await lister(client, 6)
        return ferme, appel, ouvert

    ferme, appel, ouvert = _executer(mcp_app, scenario)
    assert "server_info" in ferme
    assert "outil_shell" not in ferme
    assert appel[0] == 200
    assert appel[1]["error"]["code"] == -32602
    assert "outil_shell" in ouvert


def test_permission_inconnue_est_refusee(actif):
    """Fail-closed : un nom de permission absent de la table ⇒ refus."""
    assert actif.gateway.permission_accordee({"permission": "inconnue"}) is False
    assert actif.gateway.permission_accordee({"permission": "lecture"}) is True
    assert actif.gateway.permission_accordee({}) is True


def test_tools_call_outil_trivial(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": {"name": "server_info", "arguments": {}},
        }, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    resultat = corps["result"]
    assert isinstance(resultat["content"], list) and resultat["content"]
    bloc = resultat["content"][0]
    assert bloc["type"] == "text"
    assert isinstance(bloc["text"], str) and bloc["text"]
    # Le contenu est un JSON exploitable (identité + permissions actives).
    donnees = json.loads(bloc["text"])
    assert donnees["server"]["version"] == actif.gateway.VERSION_SERVEUR
    assert donnees["server"]["protocolVersion"] == actif.gateway.PROTOCOLE_VERSION
    assert donnees["permissions"]["lecture"] is True
    assert "server_info" in donnees["tools"]


def test_tools_call_outil_inconnu_32602(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 9, "method": "tools/call",
            "params": {"name": "n_existe_pas", "arguments": {}},
        }, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["error"]["code"] == -32602


def test_tools_call_sans_nom_32602(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 10, "method": "tools/call",
                                   "params": {}}, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["error"]["code"] == -32602


def test_tools_call_arguments_inconnus_refuses(actif, mcp_app):
    """``additionalProperties: false`` : argument inattendu ⇒ -32602."""
    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 11, "method": "tools/call",
            "params": {"name": "server_info", "arguments": {"bavard": 1}},
        }, jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["error"]["code"] == -32602


def test_outil_qui_leve_ne_fuite_pas_de_trace(actif, mcp_app, monkeypatch):
    """Une exception d'outil ⇒ -32603 PROPRE (aucune trace dans la réponse)."""

    def _boum(arguments):
        raise RuntimeError("secret-interne-a-ne-pas-fuite")

    monkeypatch.setitem(actif.gateway.OUTILS, "outil_casse", {
        "description": "outil qui échoue",
        "schema_json": {"type": "object", "properties": {}},
        "handler": _boum,
        "permission": None,
    })

    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 12, "method": "tools/call",
            "params": {"name": "outil_casse", "arguments": {}},
        }, jeton=actif.jeton)

    statut, corps, texte = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["error"]["code"] == -32603
    assert "secret-interne-a-ne-pas-fuite" not in texte
    assert "Traceback" not in texte


# ══════════════════════ ④ Erreurs standard + robustesse ═════════════════════


def test_methode_inconnue_32601(actif, mcp_app):
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 13, "method": "resources/list"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["error"]["code"] == -32601
    assert corps["id"] == 13


def test_json_invalide_32700(actif, mcp_app):
    async def scenario(client):
        async with client.post("/mcp", data=b"{ceci n'est pas du json",
                                headers=_auth(actif.jeton)) as reponse:
            return reponse.status, await reponse.text()

    statut, texte = _executer(mcp_app, scenario)
    assert statut == 400
    assert json.loads(texte)["error"]["code"] == -32700


def test_requete_invalide_32600(actif, mcp_app):
    async def scenario(client):
        premier = await _rpc(client, {"foo": "bar"}, jeton=actif.jeton)
        second = await _rpc(client, {"jsonrpc": "1.0", "id": 1, "method": "ping"},
                            jeton=actif.jeton)
        return premier, second

    (statut, corps, _), (statut2, corps2, _) = _executer(mcp_app, scenario)
    assert statut == 400
    assert corps["error"]["code"] == -32600
    assert statut2 == 400
    assert corps2["error"]["code"] == -32600


def test_lot_json_rpc_refuse(actif, mcp_app):
    """Les lots JSON-RPC (retirés de MCP) sont refusés proprement."""
    async def scenario(client):
        return await _rpc(client, [{"jsonrpc": "2.0", "id": 1, "method": "ping"}],
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 400
    assert corps["error"]["code"] == -32600


def test_corps_borne(actif, mcp_app, monkeypatch):
    """Corps au-delà du plafond ⇒ 413 (refus AVANT tout traitement)."""
    monkeypatch.setattr(actif.gateway, "MAX_CORPS_OCTETS", 64)
    gros = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping",
                       "params": {"x": "a" * 200}}).encode("utf-8")
    assert len(gros) > 64

    async def scenario(client):
        async with client.post("/mcp", data=gros, headers=_auth(actif.jeton)) as reponse:
            return reponse.status, await reponse.text()

    statut, texte = _executer(mcp_app, scenario)
    assert statut == 413
    assert "trop volumineux" in texte


def test_corps_borne_au_dela_du_premier_tampon_refuse_413(actif, mcp_app, monkeypatch):
    """Corps de PLUSIEURS tampons au-delà du plafond ⇒ 413 (jamais tronqué)."""
    monkeypatch.setattr(actif.gateway, "MAX_CORPS_OCTETS", 256 * 1024)
    gros = _message_volumineux(300 * 1024)
    assert len(gros) > 256 * 1024

    async def scenario(client):
        async with client.post("/mcp", data=gros, headers=_auth(actif.jeton)) as reponse:
            return reponse.status, await reponse.text()

    statut, texte = _executer(mcp_app, scenario)
    assert statut == 413
    assert "trop volumineux" in texte


#: Tailles d'un corps PLUS GROS que le premier tampon d'un ``StreamReader``.
GROS_CORPS = (300 * 1024, 1024 * 1024)


def _message_volumineux(taille):
    """Message JSON-RPC valide dont le corps sérialisé dépasse ``taille``."""
    return json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping",
                       "params": {"gros": "p" * taille}}, ensure_ascii=False).encode("utf-8")


@pytest.mark.parametrize("taille", GROS_CORPS)
def test_corps_volumineux_est_lu_en_entier(actif, mcp_app, monkeypatch, taille):
    """RÉGRESSION : ``request.content.read(MAX+1)`` tronquait le message au-delà
    du premier tampon — JSON illisible ⇒ -32700 « corps illisible » au lieu du
    résultat. Le message doit être traité EN ENTIER."""
    # Le plafond par défaut (1 Mio) est trop juste pour le cas 1 Mio : on le
    # relève pour que ce test mesure la LECTURE, pas la borne.
    monkeypatch.setattr(actif.gateway, "MAX_CORPS_OCTETS", 8 * 1024 * 1024)
    gros = _message_volumineux(taille)
    assert len(gros) > taille

    async def scenario(client):
        async with client.post("/mcp", data=gros, headers=_auth(actif.jeton)) as reponse:
            texte = await reponse.text()
            return reponse.status, (json.loads(texte) if texte.strip() else None)

    statut, corps = _executer(mcp_app, scenario)
    assert statut == 200, corps
    assert corps["result"] == {}


def test_service_sans_etat_ignore_session_id(actif, mcp_app):
    """Serveur SANS ÉTAT : ``Mcp-Session-Id`` est ignoré, jamais exigé."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 14, "method": "ping"},
                          jeton=actif.jeton,
                          headers={"Mcp-Session-Id": "session-inventee"})

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"] == {}


# ═══════════════════════════ ⑤ Réglages exposés ═════════════════════════════


def test_status_masque_le_jeton(actif, mcp_app):
    async def scenario(client):
        async with client.get("/aih/mcp/status") as masque:
            statut, corps = masque.status, await masque.json()
        async with client.get("/aih/mcp/status?reveal=1") as clair:
            return statut, corps, clair.status, await clair.json()

    statut, corps, statut2, corps2 = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["enabled"] is True
    assert corps["token_present"] is True
    assert actif.jeton not in corps["token"]
    assert corps["token"].endswith(actif.jeton[-4:])
    assert corps["protocol_version"] == actif.gateway.PROTOCOLE_VERSION
    assert statut2 == 200
    assert corps2["token"] == actif.jeton


def test_compteur_clients(actif, mcp_app):
    """« N clients connectés » : compteur mémoire, un incrément par client."""
    assert actif.gateway.clients_connectes() == 0

    async def scenario(client):
        await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"}, jeton=actif.jeton)
        await _rpc(client, {"jsonrpc": "2.0", "id": 2, "method": "ping"}, jeton=actif.jeton)
        async with client.get("/aih/mcp/status") as reponse:
            return await reponse.json()

    corps = _executer(mcp_app, scenario)
    assert actif.gateway.clients_connectes() == 1  # même pair ⇒ un seul client
    assert corps["clients"] == 1


def test_enabled_refuse_un_corps_invalide(actif, mcp_app):
    async def scenario(client):
        async with client.post("/aih/mcp/enabled", json={"enabled": "oui"}) as reponse:
            premier = reponse.status
        async with client.post("/aih/mcp/enabled", json={}) as reponse:
            return premier, reponse.status

    premier, second = _executer(mcp_app, scenario)
    assert premier == 400
    assert second == 400


def test_desactivation_refuse_ensuite(actif, mcp_app):
    """Désactivation via les réglages ⇒ la passerelle refuse immédiatement."""
    async def scenario(client):
        async with client.post("/aih/mcp/enabled", json={"enabled": False}) as reponse:
            statut, corps = reponse.status, await reponse.json()
        appel = await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                           jeton=actif.jeton)
        return statut, corps, appel

    statut, corps, appel = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["enabled"] is False
    assert appel[0] == 503


# ═════════════════════ ⑥ Sécurité : CSRF, corps, journaux ═══════════════════


def test_route_mcp_non_bloquee_par_csrf(actif, csrf_app):
    """POST /mcp SANS ``Origin``/``Referer`` ⇒ accepté (client non navigateur)."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(csrf_app, scenario)
    assert statut == 200
    assert corps["result"] == {}


def test_route_mcp_exemptee_du_csrf_mais_origin_filtre_par_la_passerelle(actif, csrf_app):
    """Le middleware CSRF laisse passer /mcp ; c'est la PASSERELLE qui refuse."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 2, "method": "ping"},
                          jeton=actif.jeton,
                          headers={"Origin": "https://attaquant.example"})

    statut, corps, texte = _executer(csrf_app, scenario)
    assert statut == 403
    # 403 de la ROUTE (corps JSON-RPC), jamais celui du middleware CSRF
    # (« Cross-site request rejected. », sans « jsonrpc »).
    assert "jsonrpc" in texte
    assert corps["error"]["code"] == -32600
    assert "id" not in corps


# ── Conformité 2025-06-18 : contrôle de l'en-tête Origin ────────────────────


def test_origin_boucle_locale_accepte(actif, mcp_app):
    """``Origin`` sur la boucle locale (localhost, 127.0.0.1, [::1]) ⇒ 200."""
    origines = ("http://localhost:8188", "http://127.0.0.1:8188", "http://[::1]:8188")

    async def scenario(client):
        return [await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                           jeton=actif.jeton, headers={"Origin": origine})
                for origine in origines]

    for statut, corps, _ in _executer(mcp_app, scenario):
        assert statut == 200
        assert corps["result"] == {}


def test_origin_hote_du_serveur_accepte(actif, mcp_app):
    """``Origin`` = hôte du serveur (Host de la requête) ⇒ 200, même hors boucle locale."""
    async def scenario(client):
        entetes = {"Host": "mcp.exemple.test:8188",
                   "Origin": "http://mcp.exemple.test:8188"}
        entetes.update(_auth(actif.jeton))
        async with client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
                               headers=entetes) as reponse:
            return reponse.status, await reponse.json()

    statut, corps = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"] == {}


def test_origin_etranger_403(actif, mcp_app):
    """MUST : ``Origin`` étranger ⇒ 403 + erreur JSON-RPC SANS ``id``."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton=actif.jeton,
                          headers={"Origin": "https://attaquant.example"})

    statut, corps, texte = _executer(mcp_app, scenario)
    assert statut == 403
    assert "jsonrpc" in texte
    assert corps["jsonrpc"] == "2.0"
    assert "id" not in corps
    assert corps["error"]["message"] == "Origin non autorisée"


def test_origin_etranger_refuse_meme_avec_le_bon_host(actif, mcp_app):
    """Un ``Host`` du serveur ne blanchit pas un ``Origin`` étranger ⇒ 403."""
    async def scenario(client):
        entetes = {"Host": "mcp.exemple.test:8188",
                   "Origin": "https://attaquant.example"}
        entetes.update(_auth(actif.jeton))
        async with client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
                               headers=entetes) as reponse:
            return reponse.status, await reponse.json()

    statut, corps = _executer(mcp_app, scenario)
    assert statut == 403
    assert "id" not in corps


def test_origin_etranger_403_sur_get(actif, mcp_app):
    """Le contrôle ``Origin`` vaut AUSSI pour ``GET /mcp`` ⇒ 403 (avant le 405)."""
    async def scenario(client):
        entetes = _auth(actif.jeton)
        entetes["Origin"] = "https://attaquant.example"
        async with client.get("/mcp", headers=entetes) as reponse:
            texte = await reponse.text()
            return reponse.status, texte

    statut, texte = _executer(mcp_app, scenario)
    assert statut == 403
    assert "jsonrpc" in texte


def test_origin_absent_accepte(actif, mcp_app):
    """Client non navigateur (aucun ``Origin``) ⇒ accepté."""
    async def scenario(client):
        return await _rpc(client, {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          jeton=actif.jeton)

    statut, corps, _ = _executer(mcp_app, scenario)
    assert statut == 200
    assert corps["result"] == {}


def test_controle_csrf_toujours_actif_ailleurs(actif, csrf_app):
    """Contrôle NÉGATIF : le middleware bloque toujours les AUTRES routes POST."""
    async def scenario(client):
        async with client.post("/aih/controle-csrf", json={},
                               headers={"Origin": "https://attaquant.example"}) as reponse:
            return reponse.status

    assert _executer(csrf_app, scenario) == 403


def test_aucun_jeton_dans_les_journaux(actif, mcp_app, caplog):
    """Journalisation : méthode, outil, durée, statut — JAMAIS le jeton."""
    caplog.set_level(logging.INFO)

    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "server_info", "arguments": {}},
        }, jeton=actif.jeton)

    _executer(mcp_app, scenario)
    journal = caplog.text
    assert "[MCP]" in journal
    assert "tool=server_info" in journal
    assert actif.jeton not in journal
    assert actif.jeton[:12] not in journal


def test_jeton_url_safe_et_sans_espace(actif):
    """Jeton utilisable tel quel dans un en-tête ``Authorization``."""
    jeton = actif.gateway.generer_jeton()
    assert len(jeton) >= 43
    assert " " not in jeton
    assert jeton == jeton.strip()
    assert all(c.isalnum() or c in "-_" for c in jeton)


def test_compare_digest_utilise(actif):
    """La comparaison passe par ``hmac.compare_digest`` (jamais ``==``)."""
    appelé = {"n": 0}
    original = actif.gateway.hmac.compare_digest

    def _espion(a, b):
        appelé["n"] += 1
        return original(a, b)

    actif.gateway.hmac.compare_digest = _espion
    try:
        assert actif.gateway.autorisation(_auth(actif.jeton)) == 200
    finally:
        actif.gateway.hmac.compare_digest = original
    assert appelé["n"] >= 1

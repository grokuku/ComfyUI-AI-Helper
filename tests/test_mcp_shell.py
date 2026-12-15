# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Passerelle MCP — LOT ④ : outil shell DURCI (``shell_run``) + outil web
# (``web_download``), réglages éditables dans l'onglet « AIH · MCP ».
#
# Ce que ces tests verrouillent (chacun ÉCHOUE sans le nouveau code) :
#
#   1. ``shell_run`` n'est ni listé ni appelable sans la permission ``shell`` ;
#   2. délai borné : une commande trop longue rend une ERREUR MCP explicite
#      (jamais un blocage, jamais un succès vide), et un délai demandé au-delà
#      du plafond réglé est refusé avant exécution ;
#   3. sortie énorme ⇒ ``truncated: true`` + ``stdout_bytes``/``stderr_bytes``
#      réels (aucune coupe silencieuse) ;
#   4. ``cwd`` confiné : ``..`` ou chemin absolu hors racine ⇒ refus ;
#   5. commande interactive (``vim``, ``top``, ``ssh`` sans ``-T``…) ⇒ refus
#      LISIBLE, sans attendre le timeout ;
#   6. code retour remonté tel quel ; ``stdin`` fermé ⇒ une commande qui lit
#      l'entrée standard ne pend pas ;
#   7. journal STRUCTURÉ : commande (tronquée), durée, code retour, client ;
#   8. environnement minimal : un secret du process ComfyUI n'est pas visible ;
#   9. ``web_download`` : permission ``web`` fail-closed + politique anti-SSRF
#      du pack (boucle locale, métadonnées cloud, ``file:``) ;
#  10. GARDE PTY : aucun outil MCP ne route vers ``/holaf/terminal``, et l'aide
#      de l'onglet le dit ;
#  11. réglages : CHAQUE réglage du catalogue serveur a un contrôle dans
#      l'interface (mapping complet, aucun orphelin) et le changer change
#      réellement le comportement de l'outil.
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python AIH_SKIP_JS=1 ./run_tests.sh

import asyncio
import inspect
import json
import logging
import os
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

JS_SETTINGS = PACKAGE_DIR / "js" / "aih_mcp_settings.js"
JS_STRINGS = PACKAGE_DIR / "js" / "aih_strings.js"

# Catalogue des réglages shell (paramétrage du test de mapping complet).
# L'import est fait au chargement du module : il ne dépend d'aucun fixture
# (aucun ``folder_paths`` requis à l'import des modules MCP).
from aih import mcp_shell as _mcp_shell  # noqa: E402

_CATALOGUE_POUR_PARAMETRAGE = _mcp_shell.REGLAGES_CATALOGUE

#: Fichier volumineux créé dans la racine de test (sortie plafonnée).
GROS_OCTETS = 200_000


# ═══════════════════════════════ Environnement ══════════════════════════════


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """``blobby.json`` + racine d'exécution isolés sous ``tmp_path``."""
    comfy = tmp_path / "comfy"
    comfy.mkdir()
    entree = tmp_path / "input"
    entree.mkdir()
    faux_folder_paths = types.ModuleType("folder_paths")
    faux_folder_paths.get_user_directory = lambda: str(tmp_path)
    faux_folder_paths.base_path = str(comfy)
    faux_folder_paths.get_input_directory = lambda: str(entree)
    faux_folder_paths.get_filename_list = lambda categorie: []
    monkeypatch.setitem(sys.modules, "folder_paths", faux_folder_paths)
    monkeypatch.setenv("AIH_SKIP_USER_MIGRATION", "1")
    monkeypatch.delenv("AIH_USER_ROOT", raising=False)

    from aih import mcp_gateway
    from aih import mcp_shell
    from aih import mcp_web
    from aih import routes as aih_routes

    blobby_file = tmp_path / "blobby.json"
    monkeypatch.setattr(aih_routes, "_get_blobby_file", lambda: str(blobby_file))

    sandbox = tmp_path / "sandbox"
    sandbox.mkdir()
    (sandbox / "sous").mkdir()
    (sandbox / "gros.txt").write_bytes(b"a" * GROS_OCTETS)

    mcp_gateway.reinitialiser_clients()
    return types.SimpleNamespace(
        gateway=mcp_gateway,
        shell=mcp_shell,
        web=mcp_web,
        routes=aih_routes,
        blobby_file=blobby_file,
        sandbox=sandbox,
        tmp_path=tmp_path,
        input_dir=entree,
    )


def _reglages(env, **valeurs):
    """Écrit ``blobby.json`` (jeton + réglages voulus) et renvoie le jeton."""
    jeton = valeurs.pop("jeton", "jeton-lot4-0123456789abcdef")
    donnees = {"blobbyMcpEnabled": True, "blobbyMcpToken": jeton}
    donnees.update(valeurs)
    env.blobby_file.write_text(json.dumps(donnees), encoding="utf-8")
    return jeton


def _shell_ouvert(env, **valeurs):
    """Permission ``shell`` ouverte + racine confinée au bac à sable du test."""
    valeurs.setdefault("blobbyShellAccess", True)
    valeurs.setdefault("blobbyMcpShellRoot", str(env.sandbox))
    return _reglages(env, **valeurs)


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


def _appeler(env, nom, arguments):
    """Appelle un outil par le transport JSON-RPC RÉEL (permissions appliquées)."""
    jeton = ""

    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": nom, "arguments": arguments},
        }, jeton=jeton)

    # Le jeton est relu APRÈS que les réglages ont été (re)écrits par le test.
    jeton = env.blobby_file.exists() and json.loads(
        env.blobby_file.read_text(encoding="utf-8")
    ).get("blobbyMcpToken") or ""
    return _executer(env, scenario)


def _lister(env):
    jeton = json.loads(env.blobby_file.read_text(encoding="utf-8"))["blobbyMcpToken"]

    async def scenario(client):
        return await _rpc(client, {
            "jsonrpc": "2.0", "id": 2, "method": "tools/list",
        }, jeton=jeton)

    return _executer(env, scenario)


def _post_json(env, chemin, payload):
    async def scenario(client):
        async with client.post(chemin, json=payload) as reponse:
            return reponse.status, await reponse.json()

    return _executer(env, scenario)


def _get_json(env, chemin):
    async def scenario(client):
        async with client.get(chemin) as reponse:
            return reponse.status, await reponse.json()

    return _executer(env, scenario)


def _donnees(resultat_outil):
    """JSON décodé de la première partie d'un ``tools/call``."""
    return json.loads(resultat_outil["content"][0]["text"])


def _shell(env, **arguments):
    """Appelle ``shell_run`` et renvoie ``(resultat, donnees)``."""
    _, corps = _appeler(env, "shell_run", arguments)
    resultat = corps["result"]
    return resultat, _donnees(resultat)


# ═══════════════════ ① Permissions : liste et appel ════════════════════════


def test_shell_run_absent_sans_permission(env):
    """⚠️ Permission ``shell`` fermée ⇒ outil NI listé NI appelable."""
    _reglages(env, blobbyMcpPermEcriture=True)
    _, corps = _lister(env)
    noms = {outil["name"] for outil in corps["result"]["tools"]}
    assert "shell_run" not in noms
    # Appel direct : même réponse qu'un outil inconnu (aucune fuite).
    _, appel = _appeler(env, "shell_run", {"command": "echo coucou"})
    assert appel["error"]["code"] == -32602


def test_shell_run_liste_et_appelable_avec_permission(env):
    _shell_ouvert(env)
    _, corps = _lister(env)
    assert "shell_run" in {outil["name"] for outil in corps["result"]["tools"]}
    resultat, donnees = _shell(env, command="echo coucou")
    assert resultat["isError"] is False
    assert donnees["returncode"] == 0
    assert "coucou" in donnees["stdout"]


def test_web_download_absent_sans_permission(env):
    _reglages(env)
    _, corps = _lister(env)
    assert "web_download" not in {outil["name"] for outil in corps["result"]["tools"]}
    _, appel = _appeler(env, "web_download", {"url": "https://example.com/a.png"})
    assert appel["error"]["code"] == -32602


def test_web_download_liste_avec_permission(env):
    _reglages(env, blobbyWebDownload=True)
    _, corps = _lister(env)
    assert "web_download" in {outil["name"] for outil in corps["result"]["tools"]}


# ═══════════════════════ ② Délai borné (timeout) ═══════════════════════════


def test_commande_trop_longue_rend_une_erreur_mcp(env):
    """⚠️ Pas de blocage, pas de succès vide : erreur explicite après le délai."""
    _shell_ouvert(env)
    debut = time.monotonic()
    resultat, donnees = _shell(env, command="sleep 10", timeout=1)
    ecoule = time.monotonic() - debut
    assert ecoule < 8, f"l'appel a bloqué {ecoule:.1f} s (délai non appliqué)"
    assert resultat["isError"] is True
    assert donnees["code"] == "delai_depasse"
    assert donnees["timed_out"] is True
    assert "délai" in donnees["error"]


def test_delai_au_dela_du_plafond_refuse_avant_execution(env):
    """Le plafond est un réglage : 999 s est refusé AVANT de lancer quoi que ce soit."""
    _shell_ouvert(env, blobbyMcpShellTimeoutMax=30)
    resultat, donnees = _shell(env, command="sleep 5", timeout=999)
    assert resultat["isError"] is True
    assert donnees["code"] == "delai_hors_bornes"
    assert donnees["timeout_max_s"] == 30


def test_delai_par_defaut_vient_du_reglage(env):
    """Réglage « délai par défaut » = 1 s ⇒ une commande de 10 s expire."""
    _shell_ouvert(env, blobbyMcpShellTimeout=1, blobbyMcpShellTimeoutMax=2)
    debut = time.monotonic()
    resultat, donnees = _shell(env, command="sleep 10")
    assert time.monotonic() - debut < 8
    assert donnees["code"] == "delai_depasse"
    assert resultat["isError"] is True


# ═══════════════════ ③ Sortie plafonnée + troncature ═══════════════════════


def test_sortie_geante_tronquee_avec_tailles_reelles(env):
    """⚠️ ``truncated: true`` + tailles réelles : jamais de coupe silencieuse."""
    _shell_ouvert(env, blobbyMcpShellOutputMax=4096)
    resultat, donnees = _shell(env, command="cat gros.txt")
    assert resultat["isError"] is False
    assert donnees["truncated"] is True
    assert donnees["stdout_bytes"] == GROS_OCTETS
    assert len(donnees["stdout"]) == 4096
    assert donnees["output_max_bytes"] == 4096


def test_sortie_courte_n_est_pas_tronquee(env):
    _shell_ouvert(env)
    _, donnees = _shell(env, command="echo court")
    assert donnees["truncated"] is False
    assert donnees["stdout_bytes"] == len("court\n")


# ═══════════════════════ ④ cwd confiné à la racine ═════════════════════════


@pytest.mark.parametrize("cwd", ["..", "../..", "/etc", "/tmp"])
def test_cwd_hors_racine_refuse(env, cwd):
    _shell_ouvert(env)
    resultat, donnees = _shell(env, command="echo interdit", cwd=cwd)
    assert resultat["isError"] is True
    assert donnees["code"] == "cwd_hors_racine"
    assert "racine" in donnees["error"]


def test_cwd_relatif_accepte(env):
    _shell_ouvert(env)
    _, donnees = _shell(env, command="pwd", cwd="sous")
    assert donnees["returncode"] == 0
    assert donnees["cwd"] == str((env.sandbox / "sous").resolve())


def test_racine_du_reglage_est_le_repertoire_par_defaut(env):
    _shell_ouvert(env)
    _, donnees = _shell(env, command="pwd")
    assert donnees["cwd"] == str(env.sandbox.resolve())
    assert str(env.sandbox) in donnees["stdout"]


# ═══════════════════ ⑤ Commandes interactives refusées ═════════════════════


@pytest.mark.parametrize("commande", [
    "vim fichier.txt",
    "top",
    "less /etc/hosts",
    "nano x",
    "ssh machine ls",
    "ls | less",
    "sudo -u root top",
])
def test_commande_interactive_refusee_lisiblement(env, commande):
    """⚠️ Refus AVANT exécution : erreur lisible, pas une attente de 15 s."""
    _shell_ouvert(env)
    debut = time.monotonic()
    resultat, donnees = _shell(env, command=commande)
    assert time.monotonic() - debut < 3
    assert resultat["isError"] is True
    assert donnees["code"] == "commande_interactive"
    assert "interacti" in donnees["error"]


def test_ssh_mode_non_interactif_accepte(env):
    """``ssh -T`` est une commande non interactive : elle n'est pas refusée."""
    raison = env.shell.detecter_commande_interactive("ssh -T machine ls")
    assert raison is None


# ═══════════════ ⑥ Code retour + stdin non bloquant ════════════════════════


def test_code_retour_non_nul_est_remonte(env):
    _shell_ouvert(env)
    resultat, donnees = _shell(env, command="exit 3")
    assert resultat["isError"] is False
    assert donnees["returncode"] == 3
    assert donnees["ok"] is False


def test_stdin_ferme_ne_bloque_pas(env):
    """⚠️ ``stdin=DEVNULL`` : une commande qui lit l'entrée standard rend la main."""
    _shell_ouvert(env)
    debut = time.monotonic()
    resultat, donnees = _shell(env, command="cat", timeout=5)
    assert time.monotonic() - debut < 4
    assert resultat["isError"] is False
    assert donnees["returncode"] == 0
    assert donnees["stdout"] == ""
    assert donnees["timed_out"] is False


def test_stdin_est_devnull(env, monkeypatch):
    """⚠️ Preuve STRUCTURELLE : tout ce qui est imposé au lancement du processus."""
    import subprocess as _subprocess

    vus = {}
    vrai_popen = _subprocess.Popen

    def faux_popen(*args, **kwargs):
        vus.update(kwargs)
        vus["args"] = args[0] if args else kwargs.get("args")
        return vrai_popen(*args, **kwargs)

    _shell_ouvert(env)
    monkeypatch.setattr(env.shell.subprocess, "Popen", faux_popen)
    _shell(env, command="echo ok")

    assert vus["stdin"] == _subprocess.DEVNULL, "entrée standard non fermée"
    assert vus["cwd"] == str(env.sandbox.resolve()), "cwd non explicite"
    assert vus["start_new_session"] is True, "groupe de processus non isolé"
    assert vus["shell"] is True
    assert vus["stdout"] == _subprocess.PIPE and vus["stderr"] == _subprocess.PIPE
    # Environnement MINIMAL : un dict neuf, jamais ``os.environ`` en bloc.
    assert isinstance(vus["env"], dict) and vus["env"] is not os.environ
    assert "PATH" in vus["env"]


# ═══════════════════════ ⑦ Journal structuré ═══════════════════════════════


def test_journal_contient_commande_duree_et_code(env, caplog):
    _shell_ouvert(env)
    with caplog.at_level(logging.INFO, logger=""):
        _shell(env, command="echo journalise")
    lignes = [r.getMessage() for r in caplog.records if "[MCP][shell]" in r.getMessage()]
    assert lignes, "aucune ligne de journal pour l'outil shell"
    ligne = "\n".join(lignes)
    assert "command=echo journalise" in ligne
    assert "duration_ms=" in ligne
    assert "rc=0" in ligne
    assert "truncated=" in ligne
    # « qui l'a demandée » : le pair distant du transport (jamais le jeton).
    assert "client=" in ligne and "client=-" not in ligne


def test_journal_tronque_une_commande_trop_longue(env, caplog):
    _shell_ouvert(env)
    commande = "echo " + "x" * 400
    with caplog.at_level(logging.INFO, logger=""):
        _shell(env, command=commande)
    ligne = "\n".join(
        r.getMessage() for r in caplog.records if "[MCP][shell]" in r.getMessage()
    )
    assert "…" in ligne
    assert commande not in ligne


# ═══════════════════════ ⑧ Environnement minimal ═══════════════════════════


def test_env_minimal_n_expose_pas_les_secrets_du_process(env, monkeypatch):
    """Aucun héritage en bloc : un secret du process n'est pas visible."""
    monkeypatch.setenv("AIH_SECRET_DE_TEST", "ne-doit-pas-fuiter")
    _shell_ouvert(env)
    _, donnees = _shell(env, command='echo "[$AIH_SECRET_DE_TEST]"')
    assert "ne-doit-pas-fuiter" not in donnees["stdout"]
    assert donnees["stdout"].strip() == "[]"
    # …mais de quoi faire fonctionner un binaire : PATH et HOME sont fournis.
    _, chemin = _shell(env, command="echo $PATH")
    assert chemin["stdout"].strip()
    env_vars = env.shell.env_minimal(str(env.sandbox))
    assert "PATH" in env_vars and "HOME" in env_vars
    assert "AIH_SECRET_DE_TEST" not in env_vars


# ═══════════════════════ ⑨ Anti-SSRF (outil web) ═══════════════════════════


@pytest.mark.parametrize(("url", "code"), [
    ("http://127.0.0.1:8188/api/queue", "web_blocked_url"),
    ("http://169.254.169.254/latest/meta-data/", "web_blocked_url"),
    ("http://[::1]/x", "web_blocked_url"),
    ("http://10.0.0.5/x", "web_blocked_url"),
    ("file:///etc/passwd", "scheme_forbidden"),
    ("ftp://example.com/x", "scheme_forbidden"),
])
def test_web_download_refuse_les_cibles_interdites(env, url, code):
    """⚠️ Politique anti-SSRF du pack, réutilisée TELLE QUELLE (aucune socket)."""
    _reglages(env, blobbyWebDownload=True)
    resultat, donnees = _web(env, url)
    assert resultat["isError"] is True
    assert donnees["code"] == code


def _web(env, url, **arguments):
    _, corps = _appeler(env, "web_download", {"url": url, **arguments})
    resultat = corps["result"]
    return resultat, _donnees(resultat)


def test_web_download_url_invalide_refusee(env):
    """URL vide ⇒ refus lisible (le message vient de la validation d'arguments)."""
    _reglages(env, blobbyWebDownload=True)
    _, corps = _appeler(env, "web_download", {"url": "   "})
    resultat = corps["result"]
    assert resultat["isError"] is True
    assert "url" in resultat["content"][0]["text"].lower()


# ═══════════════════════ ⑩ GARDE : PTY non exposé ══════════════════════════

MODULES_MCP = ("mcp_gateway.py", "mcp_outils.py", "mcp_shell.py", "mcp_web.py")


def test_aucun_outil_mcp_ne_mene_au_terminal_pty(env):
    """⚠️ Le terminal interactif ``/holaf/terminal`` n'est PAS exposé en MCP.

    Preuve par trois angles : (1) aucun outil enregistré ne vient du module PTY,
    (2) aucune source d'outil ne cite la route ni le module du terminal,
    (3) aucun module MCP ne l'importe.
    """
    for nom, definition in env.gateway.OUTILS.items():
        handler = definition["handler"]
        module = inspect.getmodule(handler)
        nom_module = getattr(module, "__name__", "")
        assert "holaf_terminal" not in nom_module, nom
        source = inspect.getsource(handler)
        for interdit in ("holaf/terminal", "holaf_terminal", "PtyProcess", "ptyprocess"):
            assert interdit not in source, f"{nom} cite {interdit}"

    for fichier in MODULES_MCP:
        texte = (PACKAGE_DIR / "aih" / fichier).read_text(encoding="utf-8")
        assert "holaf_terminal" not in texte, fichier
        assert "/holaf/terminal" not in texte, fichier

    # Aucune permission ne peut ouvrir le PTY : le catalogue ne le mentionne pas.
    for entree in env.gateway.PERMISSION_CATALOGUE:
        assert "terminal" not in entree["cle"].lower(), entree
    assert not [nom for nom in env.gateway.OUTILS if "terminal" in nom.lower()]


def test_ui_dit_que_le_pty_n_est_pas_expose(env):
    """L'aide de l'onglet mentionne explicitement le terminal non exposé."""
    source = JS_SETTINGS.read_text(encoding="utf-8")
    assert "settings.mcpPtyHint" in source
    cles = JS_STRINGS.read_text(encoding="utf-8")
    assert cles.count('"settings.mcpPtyHint"') >= 2  # français ET anglais
    assert "holaf/terminal" in cles


# ═══════════════════════ ⑪ Réglages : UI + routage ═════════════════════════


def test_status_expose_le_catalogue_complet_des_reglages_shell(env):
    _reglages(env)
    statut, corps = _get_json(env, "/aih/mcp/status")
    assert statut == 200
    ids = [entree["id"] for entree in corps["shell"]]
    assert ids == [entree["id"] for entree in env.shell.REGLAGES_CATALOGUE]
    for entree in corps["shell"]:
        assert entree["label_key"].startswith("settings.")
        assert entree["help_key"].startswith("settings.")
        assert entree["key"]
        assert "effective" in entree


def test_ui_a_un_controle_pour_chaque_reglage_shell(env):
    """⚠️ Garde : aucun réglage du serveur sans contrôle dans l'interface."""
    source = JS_SETTINGS.read_text(encoding="utf-8")
    # Les contrôles sont construits À PARTIR de l'état serveur (aucune liste en dur) :
    # la boucle rend un contrôle pour CHAQUE entrée renvoyée, donc aucun réglage
    # ne peut exister sans contrôle visible.
    assert "data.shell" in source
    assert "for (const info of reglages)" in source
    assert "data-mcp-shell-setting" in source
    assert "/aih/mcp/shell" in source
    for entree in env.shell.REGLAGES_CATALOGUE:
        assert f'"{entree["id"]}"' not in source, entree["id"]
        assert entree["cle"] not in source, entree["cle"]


def _valeur_valide(env, entree):
    """Valeur acceptable (et DIFFÉRENTE du défaut) pour un réglage du catalogue."""
    if entree["type"] == "chemin":
        cible = env.tmp_path / "racine-choisie"
        cible.mkdir(exist_ok=True)
        return str(cible)
    return entree["min"] + (entree["max"] - entree["min"]) // 2


@pytest.mark.parametrize(
    "identifiant", [entree["id"] for entree in _CATALOGUE_POUR_PARAMETRAGE]
)
def test_chaque_reglage_est_serialisable_depuis_l_interface(env, identifiant):
    """⚠️ Mapping COMPLET : CHAQUE réglage du catalogue est écrit par la route UI."""
    _reglages(env)
    entree = env.shell.REGLAGE_PAR_ID[identifiant]
    valeur = _valeur_valide(env, entree)
    statut, corps = _post_json(env, "/aih/mcp/shell", {"settings": {identifiant: valeur}})
    assert statut == 200, corps
    rendu = {item["id"]: item for item in corps["shell"]}[identifiant]
    assert rendu["effective"] == valeur
    # …et l'état relu par l'interface reflète la même valeur.
    _, etat = _get_json(env, "/aih/mcp/status")
    relu = {item["id"]: item for item in etat["shell"]}[identifiant]
    assert relu["value"] == valeur
    # Les autres réglages n'ont pas bougé (aucun demi-état).
    assert len(etat["shell"]) == len(env.shell.REGLAGES_CATALOGUE)


def test_ui_traductions_presentes_pour_chaque_reglage_shell(env):
    source = JS_STRINGS.read_text(encoding="utf-8")
    for entree in env.shell.REGLAGES_CATALOGUE:
        for cle in (entree["label_key"], entree["help_key"]):
            assert source.count(f'"{cle}"') >= 2, cle


def test_route_reglages_refuse_un_identifiant_inconnu(env):
    _reglages(env)
    statut, corps = _post_json(env, "/aih/mcp/shell", {"settings": {"bidule": 1}})
    assert statut == 400
    assert "inconnu" in corps["error"]


def test_route_reglages_refuse_une_valeur_hors_bornes(env):
    _reglages(env)
    statut, corps = _post_json(env, "/aih/mcp/shell",
                               {"settings": {"delai_max": 600}})
    assert statut == 400
    assert "hors bornes" in corps["error"]


def test_route_reglages_refuse_une_racine_inexistante(env):
    _reglages(env)
    statut, corps = _post_json(env, "/aih/mcp/shell",
                               {"settings": {"racine": str(env.tmp_path / "absent")}})
    assert statut == 400
    assert "introuvable" in corps["error"]


def test_changer_la_racine_change_le_comportement_de_l_outil(env):
    """⚠️ Un réglage de l'UI change VRAIMENT ce que fait ``shell_run``."""
    _shell_ouvert(env, blobbyMcpShellRoot=str(env.sandbox))
    _, avant = _shell(env, command="pwd")
    assert str(env.sandbox) in avant["stdout"]

    autre = env.tmp_path / "autre-racine"
    autre.mkdir()
    statut, corps = _post_json(env, "/aih/mcp/shell", {"settings": {"racine": str(autre)}})
    assert statut == 200
    assert corps["shell"][0]["effective"] == str(autre)

    _, apres = _shell(env, command="pwd")
    assert str(autre) in apres["stdout"]
    # L'ancienne racine est désormais HORS racine : refus explicite.
    resultat, donnees = _shell(env, command="pwd", cwd=str(env.sandbox))
    assert resultat["isError"] is True
    assert donnees["code"] == "cwd_hors_racine"

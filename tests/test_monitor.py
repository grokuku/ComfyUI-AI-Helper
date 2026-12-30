# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Monitoring agrégé du pack pour l'app AI-Helper-Companion.
#
# Ce que ce fichier verrouille :
#   1. ENREGISTREMENT : le groupe « monitor » pose EXACTEMENT deux routes
#      (GET /aih/monitor, GET /aih/monitor/preview) et``register()`` l'appelle
#      via ``_safe`` ; le groupe pose aussi l'espion de preview sur
#      ``send_sync`` ;
#   2. STRUCTURE : le JSON de /aih/monitor est {queue, system, gpu, preview,
#      last_runs} — clés EXACTES, champs nullables, file vide = 0 / listes vides,
#      file bornée à 20 entrées, file illisible = 503 (jamais 500) ;
#   3. CACHE : le coût de la collecte perf (marche jusqu'à 2000 fichiers) n'est
#      JAMAIS payé par requête — une collecte par TTL (≥ 1 s), deux
#      instantanés rapprochés n'en font qu'une ;
#   4. GPU : sonde pynvml légère ; pynvml absent, init en échec ou erreur NVML
#      ⇒ ``null`` (jamais d'exception) ; présente ⇒ % GPU et VRAM utilisée ;
#   5. DERNIERS RENDUS : ``/history`` borné à MAX_RUNS, le plus récent en tête,
#      images extraites ;
#   6. PREVIEW : 404 sans trame, 200 + ``no-store`` avec, MIME déduit des octets
#      magiques, trame bornée (2 Mio), ``stale`` puis oubli au TTL ; le hook
#      ``send_sync`` CHAÎNE l'appel précédent, reste idempotent et n'échoue
#      jamais ;
#   7. CONTRAT : aucun mot interdit de ``tests/test_no_password.py``.
#
# Usage : cd /tmp && PYTHON=/projects/AI-Helper/.venv/bin/python pytest \
#             tests --import-mode=importlib --rootdir=tests
#         pytest tests/test_monitor.py

import asyncio
import importlib.util
import json
import os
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

from aih import mcp_comfy, monitor  # noqa: E402
from aih import routes as aih_routes  # noqa: E402

#: Trame JPEG minimale (signature magique + bourrage) : jamais décodée.
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 120
#: Trame WEBP minimale (RIFF....WEBP).
WEBP = b"RIFF" + b"\x24\x00\x00\x00" + b"WEBP" + b"\x00" * 40

#: ``/system_stats`` tel que le sert le core ComfyUI.
STATS = {
    "devices": [{
        "name": "cuda:0",
        "vram_total": 24 * 1024 ** 3,
        "vram_free": 10 * 1024 ** 3,
        "torch_vram_total": 5 * 1024 ** 3,
        "torch_vram_free": 2 * 1024 ** 3,
    }],
    "system": {"ram_total": 64 * 1024 ** 3, "ram_free": 20 * 1024 ** 3},
}


# ── Doublures ────────────────────────────────────────────────────────────


class _FauxServeur:
    """Faux serveur ComfyUI local (remplace ``mcp_comfy.requete``).

    Le vrai ``mcp_comfy.etat_file()`` est CONSERVÉ : il est simplement nourri
    par ce faux ``/queue``, ce qui vérifie aussi le bornage à 20 entrées.
    """

    def __init__(self, queue=None, stats=None, history=None, stats_en_panne=False):
        self.queue = queue if queue is not None else {
            "queue_running": [], "queue_pending": [],
        }
        self.stats = STATS if stats is None else stats
        self.stats_en_panne = stats_en_panne
        self.history = history if history is not None else {}
        self.appels = []

    def requete(self, methode, chemin, corps=None, delai=None, lecture_max=None):
        self.appels.append((methode, chemin))
        if chemin == "/queue":
            return 200, self.queue
        if chemin.startswith("/system_stats"):
            if self.stats_en_panne:
                raise mcp_comfy.ErreurComfy("serveur local injoignable")
            return 200, self.stats
        if chemin.startswith("/history"):
            return 200, self.history
        raise AssertionError("chemin local inattendu : %s" % chemin)

    def chemins(self):
        return [chemin for _methode, chemin in self.appels]


class _FauxModulePerf:
    """Faux module ``image_routes`` (route ``/holaf/images/perf``)."""

    def __init__(self, cpu=12.5, memoire=42.0, en_panne=False):
        self.cpu = cpu
        self.memoire = memoire
        self.en_panne = en_panne
        self.appels = 0

    async def get_perf_route(self, request):  # signature réelle : (request)
        self.appels += 1
        if self.en_panne:
            raise RuntimeError("perf indisponible")
        corps = {
            "cpu_percent": self.cpu,
            "memory_percent": self.memoire,
            "memory_used_gb": 12.0,
            "memory_total_gb": 64.0,
            "walk_count": 2000,
        }
        return web.json_response(corps)


class _FauxPromptServer:
    """``PromptServer.instance`` minimal (``send_sync`` observable)."""

    def __init__(self):
        self.appels = []

    def send_sync(self, event, data, sid=None):
        self.appels.append((event, data, sid))
        return "transmis"


@pytest.fixture(autouse=True)
def _etat_neuf():
    """Caches, preview et NVML remis à zéro autour de CHAQUE test."""
    monitor.vider_caches()
    monitor.oublier_preview()
    monitor.oublier_nvml()
    yield
    monitor.vider_caches()
    monitor.oublier_preview()
    monitor.oublier_nvml()


@pytest.fixture()
def serveur(monkeypatch):
    """Faux serveur ComfyUI local branché sur ``mcp_comfy.requete``."""
    faux = _FauxServeur()
    monkeypatch.setattr(mcp_comfy, "requete", faux.requete)
    return faux


@pytest.fixture()
def perf(monkeypatch):
    """Faux module de la route perf (aucune marche disque réelle)."""
    faux = _FauxModulePerf()
    monkeypatch.setattr(monitor, "_module_perf", lambda: faux)
    return faux


@pytest.fixture()
def sans_nvml(monkeypatch):
    """Force l'absence de pynvml (même si le venv en a un)."""
    monkeypatch.setitem(sys.modules, "pynvml", None)
    monitor.oublier_nvml()


# ── 1. Enregistrement des routes ─────────────────────────────────────────


class _Recorder:
    """Reproduit ``_RecordingRoutes`` de aih/routes.py (get)."""

    def __init__(self, table, journal):
        self._table = table
        self._journal = journal

    def get(self, path):
        self._journal.append(("GET", path))
        return self._table.get(path)


def _app_monitor():
    table = web.RouteTableDef()
    total = aih_routes._register_monitor_group(_Recorder(table, []))
    assert total == 2
    application = web.Application()
    application.add_routes(table)
    return application


def _run(scenario, build=_app_monitor):
    async def runner():
        client = TestClient(TestServer(build()))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(runner())


class TestEnregistrement:
    def test_group_registers_two_routes(self):
        table = web.RouteTableDef()
        journal = []
        total = aih_routes._register_monitor_group(_Recorder(table, journal))
        assert total == 2
        assert journal == [("GET", "/aih/monitor"), ("GET", "/aih/monitor/preview")]

    def test_register_wires_the_group(self):
        """``register()`` enregistre le groupe via ``_safe("monitor", …)``."""
        import ast

        arbre = ast.parse((PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8"))
        register = next(
            node for node in arbre.body
            if isinstance(node, ast.FunctionDef) and node.name == "register"
        )
        appels = []
        for node in ast.walk(register):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) \
                    and node.func.id == "_safe":
                appels.append(tuple(a.value for a in node.args if isinstance(a, ast.Constant)))
        assert ("monitor",) in appels

    def test_le_groupe_pose_l_espion_de_preview(self, monkeypatch):
        """Le groupe branche l'espion ``send_sync`` (chaînage, une seule fois)."""
        instance = _FauxPromptServer()
        monkeypatch.setattr(monitor, "_instance_serveur", lambda: instance)
        table = web.RouteTableDef()
        aih_routes._register_monitor_group(_Recorder(table, []))
        assert getattr(instance.send_sync, "_aih_monitor", False) is True


# ── 2. Structure de l'instantané ─────────────────────────────────────────


class TestInstantane:
    def test_structure_exacte(self, serveur, perf, sans_nvml):
        instantane = monitor.instantane()
        assert set(instantane) == {"queue", "system", "gpu", "preview", "last_runs"}
        assert set(instantane["queue"]) == {
            "running_count", "pending_count", "running", "pending",
        }
        assert set(instantane["system"]) == {
            "vram_total", "vram_free", "ram_total", "ram_free",
            "cpu_percent", "memory_percent",
        }
        assert set(instantane["gpu"]) == {"util_percent", "vram_used"}
        assert instantane["preview"] is None
        assert instantane["last_runs"] == []

    def test_file_vide(self, serveur, perf, sans_nvml):
        file = monitor.instantane()["queue"]
        assert file == {"running_count": 0, "pending_count": 0, "running": [], "pending": []}

    def test_file_bornee_a_20_entrees(self, monkeypatch, perf, sans_nvml):
        """``MAX_ENTREES_FILE`` = 20 : la file rendue reste bornée."""
        entrees = [[i, "prompt-%d" % i, {}, {}, []] for i in range(30)]
        faux = _FauxServeur(queue={"queue_running": entrees, "queue_pending": entrees[:3]})
        monkeypatch.setattr(mcp_comfy, "requete", faux.requete)
        file = monitor.instantane()["queue"]
        assert file["running_count"] == 30
        assert file["pending_count"] == 3
        assert len(file["running"]) == mcp_comfy.MAX_ENTREES_FILE == 20
        assert file["running"][0] == {"number": 0, "prompt_id": "prompt-0"}

    def test_system_stats_nullables_quand_ils_sont_absents(self, monkeypatch, perf, sans_nvml):
        faux = _FauxServeur(stats_en_panne=True)
        monkeypatch.setattr(mcp_comfy, "requete", faux.requete)
        systeme = monitor.instantane()["system"]
        assert systeme["vram_total"] is None
        assert systeme["vram_free"] is None
        assert systeme["ram_total"] is None
        assert systeme["ram_free"] is None

    def test_system_reprend_vram_et_ram(self, serveur, perf, sans_nvml):
        systeme = monitor.instantane()["system"]
        assert systeme["vram_total"] == 24 * 1024 ** 3
        assert systeme["vram_free"] == 10 * 1024 ** 3
        assert systeme["ram_total"] == 64 * 1024 ** 3
        assert systeme["ram_free"] == 20 * 1024 ** 3

    def test_route_monitor_rend_le_json(self, serveur, perf, sans_nvml):
        async def scenario(client):
            reponse = await client.get("/aih/monitor")
            return reponse.status, await reponse.json(), reponse.headers

        status, corps, headers = _run(scenario)
        assert status == 200
        assert headers["Cache-Control"] == "no-store"
        assert set(corps) == {"queue", "system", "gpu", "preview", "last_runs"}

    def test_route_monitor_file_illisible_503(self, monkeypatch, perf, sans_nvml):
        """File illisible : 503 JSON, jamais 500 ni trace d'exécution."""
        def _boom(*args, **kwargs):
            raise mcp_comfy.ErreurComfy("serveur ComfyUI local injoignable")

        monkeypatch.setattr(mcp_comfy, "requete", _boom)

        async def scenario(client):
            reponse = await client.get("/aih/monitor")
            return reponse.status, await reponse.json(), reponse.headers

        status, corps, headers = _run(scenario)
        assert status == 503
        assert corps["error"]
        assert "injoignable" not in json.dumps(corps)
        assert headers["Cache-Control"] == "no-store"


# ── 3. Caches (le coût n'est jamais payé par requête) ────────────────────


class TestCaches:
    def test_ttl_de_perf_au_moins_une_seconde(self):
        assert monitor.CACHE_PERF_S >= 1.0
        assert monitor.CACHE_FILE_S >= 1.0

    def test_perf_cachee_entre_deux_instantanes(self, serveur, perf, sans_nvml):
        """Deux instantanés rapprochés = UNE collecte perf (cache ≥ 1 s)."""
        premier = monitor.instantane()
        second = monitor.instantane()
        assert perf.appels == 1
        assert premier["system"]["cpu_percent"] == 12.5
        assert second["system"]["cpu_percent"] == 12.5
        assert second["system"]["memory_percent"] == 42.0

    def test_perf_recollectee_apres_le_ttl(self, monkeypatch, serveur, perf, sans_nvml):
        monkeypatch.setattr(monitor, "CACHE_PERF_S", 0.0)
        monitor.instantane()
        monitor.instantane()
        assert perf.appels == 2

    def test_aucun_cout_de_marche_par_requete(self, monkeypatch, serveur, perf, sans_nvml):
        """Aucune marche disque pendant les requêtes (la perf est en cache)."""
        appels_scandir = []
        monkeypatch.setattr(
            os, "scandir", lambda *a, **kw: appels_scandir.append(a) or []
        )
        for _ in range(4):
            monitor.instantane()
        assert appels_scandir == []
        assert perf.appels == 1

    def test_file_cachee_entre_deux_instantanes(self, serveur, perf, sans_nvml):
        monitor.instantane()
        monitor.instantane()
        assert serveur.chemins().count("/queue") == 1

    def test_perf_en_echec_retombe_sur_des_nuls(self, monkeypatch, serveur, sans_nvml, perf):
        perf.en_panne = True
        instantane = monitor.instantane()
        systeme = instantane["system"]
        assert systeme["cpu_percent"] is None or isinstance(systeme["cpu_percent"], float)
        assert systeme["memory_percent"] is None or isinstance(systeme["memory_percent"], float)
        assert set(instantane) == {"queue", "system", "gpu", "preview", "last_runs"}


# ── 4. % GPU (pynvml optionnel, jamais d'exception) ──────────────────────


class TestGpu:
    def test_gpu_null_sans_nvml(self, serveur, perf, sans_nvml):
        gpu = monitor.instantane()["gpu"]
        assert gpu == {"util_percent": None, "vram_used": None}

    def test_gpu_null_quand_l_init_nvml_echoue(self, monkeypatch, serveur, perf):
        faux = types.ModuleType("pynvml")

        def _echec():
            raise RuntimeError("NVML Shared Library Not Found")

        faux.nvmlInit = _echec
        monkeypatch.setitem(sys.modules, "pynvml", faux)
        monitor.oublier_nvml()
        assert monitor.sonde_gpu() == {"util_percent": None, "vram_used": None}

    def test_gpu_lit_le_pourcentage_et_la_vram(self, monkeypatch, serveur, perf):
        faux = types.ModuleType("pynvml")
        faux.nvmlInit = lambda: None
        faux.nvmlDeviceGetHandleByIndex = lambda index: ("handle", index)

        class _Memoire:
            used = 3 * 1024 ** 3

        class _Taux:
            gpu = 42

        faux.nvmlDeviceGetMemoryInfo = lambda handle: _Memoire()
        faux.nvmlDeviceGetUtilizationRates = lambda handle: _Taux()
        monkeypatch.setitem(sys.modules, "pynvml", faux)
        monitor.oublier_nvml()
        gpu = monitor.instantane()["gpu"]
        assert gpu["util_percent"] == 42
        assert gpu["vram_used"] == 3 * 1024 ** 3

    def test_gpu_erreur_d_appel_reste_null(self, monkeypatch, serveur, perf):
        faux = types.ModuleType("pynvml")
        faux.nvmlInit = lambda: None
        faux.nvmlDeviceGetHandleByIndex = lambda index: "handle"

        def _boom(handle):
            raise RuntimeError("NVML error")

        faux.nvmlDeviceGetMemoryInfo = _boom
        faux.nvmlDeviceGetUtilizationRates = _boom
        monkeypatch.setitem(sys.modules, "pynvml", faux)
        monitor.oublier_nvml()
        assert monitor.sonde_gpu() == {"util_percent": None, "vram_used": None}

    def test_index_gpu_suit_cuda_visible_devices(self, monkeypatch):
        monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "1,0")
        assert monitor._index_gpu() == 1
        monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "GPU-uuid-xyz")
        assert monitor._index_gpu() == 0
        monkeypatch.delenv("CUDA_VISIBLE_DEVICES", raising=False)
        assert monitor._index_gpu() == 0


# ── 5. Derniers rendus ───────────────────────────────────────────────────


def _historique(nombre):
    """``nombre`` entrées d'historique (ordre = insertion du core)."""
    entrees = {}
    for index in range(nombre):
        entrees["pid-%d" % index] = {
            "prompt": [index, "pid-%d" % index, {}, {}, []],
            "outputs": {
                "9": {"images": [{
                    "filename": "img_%d.png" % index,
                    "subfolder": "",
                    "type": "output",
                }]}
            },
            "status": {"status_str": "success", "completed": True, "messages": []},
        }
    return entrees


class TestDerniersRendus:
    def test_borne_et_ordre(self, monkeypatch, perf, sans_nvml):
        faux = _FauxServeur(history=_historique(7))
        monkeypatch.setattr(mcp_comfy, "requete", faux.requete)
        rendus = monitor.instantane()["last_runs"]
        assert len(rendus) == monitor.MAX_RUNS == 5
        # Le plus récent en PREMIER, la borne ne garde que la fin de l'historique.
        assert [r["prompt_id"] for r in rendus] == [
            "pid-6", "pid-5", "pid-4", "pid-3", "pid-2",
        ]
        premier = rendus[0]
        assert set(premier) == {"prompt_id", "status", "completed", "images"}
        assert premier["status"] == "success"
        assert premier["completed"] is True
        assert premier["images"] == [{
            "filename": "img_6.png", "subfolder": "", "type": "output", "node_id": "9",
        }]

    def test_max_items_demande_au_serveur(self, monkeypatch, perf, sans_nvml):
        faux = _FauxServeur(history=_historique(2))
        monkeypatch.setattr(mcp_comfy, "requete", faux.requete)
        monitor.instantane()
        assert ("GET", "/history?max_items=%d" % monitor.MAX_RUNS) in faux.appels

    def test_history_illisible_donne_une_liste_vide(self, monkeypatch, perf, sans_nvml):
        def _boom(methode, chemin, *args, **kwargs):
            if chemin.startswith("/history"):
                raise mcp_comfy.ErreurComfy("/history illisible")
            return 200, {"queue_running": [], "queue_pending": []}

        monkeypatch.setattr(mcp_comfy, "requete", _boom)
        assert monitor.instantane()["last_runs"] == []

    def test_statut_inconnu_reste_une_chaine(self, monkeypatch, perf, sans_nvml):
        entrees = {"pid-x": {"outputs": {}, "status": {}}}
        faux = _FauxServeur(history=entrees)
        monkeypatch.setattr(mcp_comfy, "requete", faux.requete)
        rendu = monitor.instantane()["last_runs"][0]
        assert rendu["prompt_id"] == "pid-x"
        assert rendu["status"] == "unknown"
        assert rendu["completed"] is False
        assert rendu["images"] == []


# ── 6. Preview ───────────────────────────────────────────────────────────


class TestPreview:
    def test_404_sans_trame(self, serveur, perf, sans_nvml):
        async def scenario(client):
            reponse = await client.get("/aih/monitor/preview")
            return reponse.status, await reponse.json(), reponse.headers

        status, corps, headers = _run(scenario)
        assert status == 404
        assert corps["error"]
        assert headers["Cache-Control"] == "no-store"

    def test_200_avec_trame_et_no_store(self, serveur, perf, sans_nvml):
        assert monitor.enregistrer_preview(JPEG, node_id="42") is True

        async def scenario(client):
            reponse = await client.get("/aih/monitor/preview")
            octets = await reponse.read()
            return reponse.status, octets, reponse.headers

        status, octets, headers = _run(scenario)
        assert status == 200
        assert octets == JPEG
        assert headers["Content-Type"] == "image/jpeg"
        assert headers["Cache-Control"] == "no-store"

    def test_mime_deduit_des_octets(self):
        assert monitor.enregistrer_preview(WEBP) is True
        assert monitor.preview_info()["mime"] == "image/webp"
        assert monitor.enregistrer_preview(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16) is True
        assert monitor.preview_info()["mime"] == "image/png"

    def test_non_image_refusee(self):
        assert monitor.enregistrer_preview(b"pas une image du tout") is False
        assert monitor.enregistrer_preview(b"") is False
        assert monitor.enregistrer_preview("texte") is False
        assert monitor.preview_info() is None

    def test_trame_trop_grosse_refusee(self, monkeypatch):
        monkeypatch.setattr(monitor, "PREVIEW_MAX_OCTETS", 32)
        assert monitor.enregistrer_preview(JPEG) is False
        assert monitor.preview_info() is None

    def test_preview_exposee_dans_l_instantane(self, serveur, perf, sans_nvml):
        monitor.enregistrer_preview(JPEG, node_id=7)
        preview = monitor.instantane()["preview"]
        assert set(preview) == {"ts", "node_id", "mime", "stale"}
        assert preview["node_id"] == "7"
        assert preview["mime"] == "image/jpeg"
        assert preview["stale"] is False
        assert isinstance(preview["ts"], float)

    def test_stale_quand_la_trame_ne_bouge_plus(self, monkeypatch, serveur, perf, sans_nvml):
        monitor.enregistrer_preview(JPEG)
        monkeypatch.setattr(monitor, "PREVIEW_FRAICHEUR_S", 0.0)
        assert monitor.instantane()["preview"]["stale"] is True

    def test_trame_oubliee_apres_le_ttl(self, monkeypatch, serveur, perf, sans_nvml):
        monitor.enregistrer_preview(JPEG)
        monkeypatch.setattr(monitor, "PREVIEW_TTL_S", 0.0)
        assert monitor.preview_info() is None
        assert monitor.preview_courante() is None
        assert monitor.instantane()["preview"] is None

        async def scenario(client):
            reponse = await client.get("/aih/monitor/preview")
            return reponse.status

        assert _run(scenario) == 404

    def test_nouvelle_trame_remplace_l_ancienne(self):
        monitor.enregistrer_preview(JPEG, node_id="1")
        assert monitor.enregistrer_preview(WEBP, node_id="2") is True
        octets, mime = monitor.preview_courante()
        assert mime == "image/webp" and octets == WEBP
        assert monitor.preview_info()["node_id"] == "2"


class TestHook:
    def test_hook_chaine_l_appel_precedent(self):
        instance = _FauxPromptServer()
        assert monitor.installer_hook(instance) is True
        assert instance.send_sync("executing", {"node": "3"}, "sid-1") == "transmis"
        assert instance.appels == [("executing", {"node": "3"}, "sid-1")]
        assert monitor.preview_info() is None  # pas une preview

    def test_hook_est_idempotent(self):
        instance = _FauxPromptServer()
        assert monitor.installer_hook(instance) is True
        assert monitor.installer_hook(instance) is False

    def test_hook_memorise_une_trame_binaire(self):
        instance = _FauxPromptServer()
        monitor.installer_hook(instance)
        instance.send_sync("preview", JPEG, "sid-1")
        info = monitor.preview_info()
        assert info["mime"] == "image/jpeg"
        assert info["node_id"] is None
        # L'appel précédent a bien été fait (le core ne s'aperçoit de rien).
        assert len(instance.appels) == 1

    def test_hook_lit_le_node_id_dans_un_dict(self):
        instance = _FauxPromptServer()
        monitor.installer_hook(instance)
        instance.send_sync("PREVIEW_IMAGE", {"image": WEBP, "node_id": "77"}, None)
        info = monitor.preview_info()
        assert info["node_id"] == "77"
        assert info["mime"] == "image/webp"

    def test_hook_accepte_le_couple_metadonnees_octets(self):
        instance = _FauxPromptServer()
        monitor.installer_hook(instance)
        instance.send_sync(1, ({"node": "12"}, JPEG), None)
        assert monitor.preview_info()["node_id"] == "12"

    def test_hook_ignore_une_trame_illisible(self):
        instance = _FauxPromptServer()
        monitor.installer_hook(instance)
        instance.send_sync("preview", {"rien": "ici"}, None)
        instance.send_sync("preview", 12345, None)
        assert monitor.preview_info() is None
        assert len(instance.appels) == 2

    def test_hook_ne_casse_jamais_le_flux(self, monkeypatch):
        """Une panne du monitoring ne prive JAMAIS ComfyUI de son événement."""
        instance = _FauxPromptServer()
        monitor.installer_hook(instance)

        def _boom(*args, **kwargs):
            raise RuntimeError("panne du monitoring")

        monkeypatch.setattr(monitor, "_trame_preview", _boom)
        assert instance.send_sync("preview", JPEG, None) == "transmis"
        assert instance.appels == [("preview", JPEG, None)]


# ── 7. Contrat du pack : aucun mot interdit ──────────────────────────────


def _tokens_interdits():
    """Source unique : la liste de ``tests/test_no_password.py``."""
    spec = importlib.util.spec_from_file_location(
        "_aih_no_password_tokens", Path(__file__).parent / "test_no_password.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.AUTH_TOKENS


def test_aucun_mot_interdit_dans_le_module_monitor():
    source = (PACKAGE_DIR / "aih" / "monitor.py").read_text(encoding="utf-8")
    for token in _tokens_interdits():
        assert token not in source, "mot interdit dans aih/monitor.py : %s" % token


def test_aucune_garde_d_auth_sur_les_routes_monitor():
    """Le groupe ne pose aucune garde : même régime que les autres /aih/*."""
    import ast

    arbre = ast.parse((PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8"))
    groupe = next(
        node for node in arbre.body
        if isinstance(node, ast.FunctionDef) and node.name == "_register_monitor_group"
    )
    noms = {node.id for node in ast.walk(groupe) if isinstance(node, ast.Name)}
    attributs = {node.attr for node in ast.walk(groupe) if isinstance(node, ast.Attribute)}
    assert not (noms & {"require_auth", "guard", "holaf_auth"})
    assert not (attributs & {"require_auth"})

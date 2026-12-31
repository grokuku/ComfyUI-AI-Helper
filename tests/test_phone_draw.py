# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Panneau « Dessiner sur le téléphone » de la node « AIH Image Canvas »
# (nodes/holaf_image_canvas.py + js/holaf_image_canvas.js) : le CÔTÉ SERVEUR du
# dessin smartphone (registre des sessions, routes, relais). Le pack ne sert
# AUCUNE page web de dessin : l'APPLICATION native est le seul client.
# La node AIHPhoneCanvas a été SUPPRIMÉE (fusionnée dans AIHImageCanvas) : ce
# fichier ne teste plus de node, seulement le service qui l'accompagne.
#
# Ce que ce fichier verrouille :
#   1. REGISTRE DE SESSIONS (aih/phone_draw.py) : jeton imprévisible, TTL borné,
#      MULTI-ENVOI (compteur ``uploads``), expiration paresseuse + grâce, borne
#      de 64 entrées ;
#   2. ROUTES (/aih/draw-session, /aih/draw/{token}[/connect|/image]) :
#      création (image courante associée → ``seed``), polling, suppression,
#      connexion de l'app, image de la session, envoi multipart — nom IMPOSÉ
#      par la session, magie PNG, plafond d'octets, conversion à la cible,
#      second envoi ACCEPTÉ (multi-envoi), session expirée = 410, jeton inconnu
#      = 404, aucune page HTML ;
#   3. RÉSOLUTION : la cible vient de ``node_image.target_size`` (source unique)
#      et l'image de la session est convertie avec le ``resize_mode`` de celle-ci ;
#   4. RELAIS AI-Helper (aih/draw_relay.py) : enregistrement/retrait du jeton,
#      best-effort, logs sans jeton ni clé API ;
#   5. CONTRAT : aucun mot interdit de ``tests/test_no_password.py`` dans les
#      fichiers du dispositif, aucune garde d'auth ;
#   6. i18n : clés ``pc.*`` FR/EN à parité STRICTE (aih_strings.js), aucun emoji ;
#   7. RÉPARATION DE WORKFLOW & FRONT : un seul DOM widget
#      ``aih_image_canvas_ui`` (celui de la node fusionnée), aucun résidu
#      ``aih_phone_canvas_ui``, et le front ne recopie aucune formule.
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
#         pytest tests/test_phone_draw.py

import ast
import asyncio
import io
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import time
import types
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
NODES_DIR = PACKAGE_DIR / "nodes"
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))
if str(NODES_DIR) not in sys.path:
    sys.path.insert(0, str(NODES_DIR))


# ── torch / folder_paths : absents du venv de dev (import HORS ComfyUI) ────
# Même mécanique que tests/test_image_canvas.py : stubs MINIMAUX posés le temps
# de l'import, puis RETIRÉS de sys.modules (un faux ``torch`` laissé en place
# ferait croire aux autres fichiers de tests que le vrai est disponible).
_STUBBED = []
_ADDED_ATTRS = []


def _fake_torch_attrs():
    """Attributs minimaux d'un faux ``torch`` (tenseurs simulés par numpy)."""
    import numpy as _np

    class _FakeTensor:
        """Tenseur factice : enveloppe numpy (unsqueeze / shape / valeurs)."""

        def __init__(self, array=None):
            if array is None:
                self._array = None
                self.shape = ()
                self.ndim = 0
            else:
                self._array = _np.asarray(array)
                self.shape = self._array.shape
                self.ndim = self._array.ndim

        def unsqueeze(self, dim):
            return _FakeTensor(_np.expand_dims(self._array, dim))

        def numpy(self):
            return self._array

        def __getitem__(self, item):
            return _FakeTensor(self._array[item])

    return {
        "Tensor": _FakeTensor,
        "from_numpy": lambda array: _FakeTensor(array),
        "zeros": lambda shape, **kwargs: _FakeTensor(_np.zeros(shape, dtype=_np.float32)),
    }


def _fake_folder_paths_attrs():
    return {
        "get_output_directory": lambda: "/tmp/comfy-output",
        "get_input_directory": lambda: "/tmp/comfy-input",
        "get_temp_directory": lambda: "/tmp/comfy-temp",
        "base_path": "/tmp/comfy",
    }


def _install_stub(name):
    """Installe (ou COMPLÈTE) un stub JETABLE ``torch`` / ``folder_paths``."""
    module = sys.modules.get(name)
    if module is None:
        try:
            __import__(name)
            return
        except ImportError:
            pass
        module = types.ModuleType(name)
        sys.modules[name] = module
        _STUBBED.append(name)
    attrs = _fake_torch_attrs() if name == "torch" else _fake_folder_paths_attrs()
    for attr, value in attrs.items():
        if not hasattr(module, attr):
            setattr(module, attr, value)
            _ADDED_ATTRS.append((module, attr))


def _load_pack_modules():
    """Importe les modules du pack (stubs torch/folder_paths JETABLES)."""
    import importlib

    _install_stub("torch")
    _install_stub("folder_paths")
    stub_torch = sys.modules["torch"]
    restore = []
    # Un module du pack DÉJÀ importé par un autre fichier de tests garde une
    # référence à un stub ``torch`` antérieur (que ce fichier a ensuite dépouillé
    # en sortant) : on le rebranche sur le nôtre le temps du test, sinon
    # ``torch.from_numpy`` manquerait dans ``execute()``.
    for name in (
        "holaf_node_helpers",
        "nodes.holaf_node_helpers",
        "holaf_image_canvas",
        "nodes.holaf_image_canvas",
    ):
        module = sys.modules.get(name)
        if module is not None and getattr(module, "torch", None) is not stub_torch \
                and hasattr(module, "torch"):
            restore.append((module, module.torch))
            module.torch = stub_torch
    try:
        modules = {
            "node_image": importlib.import_module("aih.node_image"),
            "routes": importlib.import_module("aih.routes"),
            "phone_draw": importlib.import_module("aih.phone_draw"),
            "draw_relay": importlib.import_module("aih.draw_relay"),
            "draw_tunnel": importlib.import_module("aih.draw_tunnel"),
            "preset_v2": importlib.import_module("nodes.holaf_resolution_preset_v2"),
        }
    finally:
        for name in _STUBBED:
            sys.modules.pop(name, None)
        _STUBBED.clear()

    def _restore():
        for module, previous in restore:
            module.torch = previous
        # Un stub encore référencé par un module du pack (ex. un node importé
        # PLUS TÔT dans ce process) doit rester FONCTIONNEL : on ne dépouille
        # ses attributs que s'il n'est plus référencé nulle part. Sinon le
        # fichier de tests suivant (test_image_canvas.py) hériterait d'un faux
        # ``torch`` vidé de ``from_numpy``.
        referenced = set()
        for module in list(sys.modules.values()):
            stub = getattr(module, "torch", None)
            if stub is not None:
                referenced.add(id(stub))
        for module, attr in _ADDED_ATTRS:
            if id(module) in referenced:
                continue
            try:
                delattr(module, attr)
            except AttributeError:  # pragma: no cover - déjà retiré
                pass
        _ADDED_ATTRS.clear()

    modules["_restore"] = _restore
    return modules


import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

pytest.importorskip("aiohttp")
from aiohttp import FormData, web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import holaf_user_paths  # noqa: E402
from aih import repair_workflow as RW  # noqa: E402

# Remplis par la fixture de module ci-dessous (jamais à l'import du fichier).
NI = None
V2 = None
PD = None
aih_routes = None
DRAW_RELAY = None
DRAW_TUNNEL = None


@pytest.fixture(scope="module", autouse=True)
def _pack_modules():
    """Charge les modules du pack une seule fois (stubs retirés aussitôt)."""
    global NI, V2, PD, aih_routes, DRAW_RELAY, DRAW_TUNNEL
    modules = _load_pack_modules()
    NI = modules["node_image"]
    aih_routes = modules["routes"]
    PD = modules["phone_draw"]
    DRAW_RELAY = modules["draw_relay"]
    DRAW_TUNNEL = modules["draw_tunnel"]
    V2 = modules["preset_v2"]
    try:
        yield modules
    finally:
        modules["_restore"]()


# ── Isolation : RIEN n'est écrit dans le pack ────────────────────────────

@pytest.fixture()
def user_root(tmp_path, monkeypatch):
    """Racine utilisateur ISOLÉE (AIH_USER_ROOT) — aucun fichier dans le pack."""
    monkeypatch.setenv("AIH_USER_ROOT", str(tmp_path))
    monkeypatch.delenv("AIH_SKIP_USER_MIGRATION", raising=False)
    monkeypatch.setattr(holaf_user_paths, "PACK_ROOT", str(tmp_path / "pack"))
    return tmp_path


@pytest.fixture(autouse=True)
def clean_registry():
    """Registre de sessions VIDE avant et après chaque test (état global)."""
    PD.reset()
    try:
        yield
    finally:
        PD.reset()


@pytest.fixture(autouse=True)
def no_local_server_for_tunnel(monkeypatch):
    """Hors runtime ComfyUI il n'y a AUCUN serveur local : le tunnel ne démarre pas.

    ``loopback_base()`` rend déjà "" dans les tests (pas de ``PromptServer``) ;
    on le verrouille ici pour que la création de session ne lance JAMAIS de
    long-poll sortant vers un vrai AI-Helper pendant la suite. Le tunnel
    lui-même est couvert par ``tests/test_draw_tunnel.py``.
    """
    monkeypatch.setattr(DRAW_TUNNEL, "loopback_base", lambda: "")
    assert DRAW_TUNNEL.TUNNEL.is_running() is False
    yield
    assert DRAW_TUNNEL.TUNNEL.is_running() is False


@pytest.fixture(autouse=True)
def clean_credentials_cache():
    """Cache ``credentials`` (chemin résolu + valeurs) remis à zéro.

    Sans cela, un test qui n'écrit AUCUN credentials hérite du fichier du test
    précédent (le module garde le chemin et les valeurs en cache) : la
    configuration du relais fuitait d'un test à l'autre.
    """
    from aih import credentials as creds_module

    def _reset():
        creds_module._CREDENTIALS_PATH = None
        creds_module.invalidate_cache()

    _reset()
    try:
        yield
    finally:
        _reset()


def _write_credentials(server_url="", api_key="clef-test"):
    """Écrit ``credentials.json`` dans la racine utilisateur ISOLÉE.

    Le module ``aih.credentials`` garde en cache le CHEMIN résolu ET les
    valeurs : on remet les deux à zéro pour que la route relise ce fichier.
    """
    from aih import credentials as creds_module

    path = holaf_user_paths.p_credentials()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump({"api_key": api_key, "server_url": server_url}, handle)
    creds_module._CREDENTIALS_PATH = None
    creds_module.invalidate_cache()
    return path


def _png_bytes(width, height, color=(10, 20, 30), mode="RGB", alpha=None):
    fill = color if alpha is None else tuple(color) + (alpha,)
    image = Image.new(mode, (width, height), fill)
    return NI.png_bytes(image)


def _decode(data):
    return Image.open(io.BytesIO(data))


# ══════════════════ 1. Registre des sessions ════════════════════════════

SETTINGS_DEFAULT = {
    "model_type": "SDXL",
    "use_hd": False,
    "megapixels": 2.5,
    "multiple_of": 16,
    "aspect_ratio": "3:4",
    "orientation": False,
}


class TestSessionRegistry:
    def test_token_is_random_and_urlsafe(self):
        first = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        second = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert first["token"] != second["token"]
        assert len(first["token"]) >= 20
        assert re.fullmatch(r"[A-Za-z0-9_\-]+", first["token"])
        assert first["state"] == PD.STATE_PENDING

    def test_ttl_default_and_env_bounds(self, monkeypatch):
        """La fenêtre de CONNEXION (pas la durée d'usage) : 120 s par défaut."""
        monkeypatch.delenv(PD.ENV_TTL, raising=False)
        assert PD.ttl_seconds() == 120, "fenêtre de connexion par défaut : 2 minutes"
        monkeypatch.setenv(PD.ENV_TTL, "60")
        assert PD.ttl_seconds() == 60
        monkeypatch.setenv(PD.ENV_TTL, "n'importe quoi")
        assert PD.ttl_seconds() == PD.DEFAULT_TTL
        monkeypatch.setenv(PD.ENV_TTL, "1")
        assert PD.ttl_seconds() == PD.MIN_TTL
        monkeypatch.setenv(PD.ENV_TTL, "999999")
        assert PD.ttl_seconds() == PD.MAX_TTL

    def test_two_phases_connected_session_never_expires(self):
        """Deux phases : la fenêtre de connexion expire, PAS la session connectée."""
        now = [5000.0]
        PD.REGISTRY.clock = lambda: now[0]
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert record["state"] == PD.STATE_PENDING
        assert record["remaining"] == PD.DEFAULT_TTL, "compte à rebours de connexion"
        # L'app se CONNECTE : la session passe « connected ».
        connected = PD.REGISTRY.mark_connected(record["token"])
        assert connected["state"] == PD.STATE_CONNECTED
        assert connected["remaining"] == 0, "plus aucun compte à rebours une fois connecté"
        # Des heures plus tard : TOUJOURS valable (aucune limite de temps d'usage).
        now[0] += 6 * 3600
        living = PD.REGISTRY.get(record["token"])
        assert living is not None and living["state"] == PD.STATE_CONNECTED
        # ... et l'envoi du dessin fonctionne toujours.
        assert PD.REGISTRY.record_upload(record["token"], 3, 64, 64) is not None

    def test_pending_session_expires_at_the_end_of_the_connection_window(self):
        now = [6000.0]
        PD.REGISTRY.clock = lambda: now[0]
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT, ttl=60)
        now[0] += 59
        assert PD.REGISTRY.get(record["token"])["state"] == PD.STATE_PENDING
        now[0] += 2
        assert PD.REGISTRY.get(record["token"])["state"] == PD.STATE_EXPIRED
        # Une session expirée ne peut plus être connectée ni alimentée.
        assert PD.REGISTRY.mark_connected(record["token"]) is None
        assert PD.REGISTRY.record_upload(record["token"], 1, 64, 64) is None

    def test_mark_connected_is_idempotent(self):
        """Reconnexion de l'app : une session déjà connectée le reste."""
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        first = PD.REGISTRY.mark_connected(record["token"])
        second = PD.REGISTRY.mark_connected(record["token"])
        assert first["state"] == second["state"] == PD.STATE_CONNECTED
        # Un envoi ne consomme PAS la session : elle reste connectée.
        PD.REGISTRY.record_upload(record["token"], 1, 64, 64)
        assert PD.REGISTRY.mark_connected(record["token"])["state"] == PD.STATE_CONNECTED
        assert PD.REGISTRY.record_upload(record["token"], 2, 64, 64) is not None

    def test_expiry_is_lazy_then_purged_after_grace(self):
        now = [1000.0]
        PD.REGISTRY.clock = lambda: now[0]
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT, ttl=60)
        assert record["remaining"] == 60
        now[0] += 59
        assert PD.REGISTRY.get(record["token"])["state"] == PD.STATE_PENDING
        now[0] += 2
        expired = PD.REGISTRY.get(record["token"])
        assert expired["state"] == PD.STATE_EXPIRED
        assert expired["remaining"] == 0
        # Grâce : la session répond encore « expired » au lieu de disparaître.
        now[0] += PD.EXPIRED_GRACE
        assert PD.REGISTRY.get(record["token"]) is None

    def test_multi_upload_keeps_the_session_alive(self):
        """MULTI-ENVOI : la session n'est jamais consommée, ``uploads`` monte."""
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert record["uploads"] == 0
        first = PD.REGISTRY.record_upload(record["token"], 5, 64, 64)
        assert first["uploads"] == 1
        assert first["state"] == PD.STATE_CONNECTED, "un envoi PROUVE la connexion"
        second = PD.REGISTRY.record_upload(record["token"], 6, 64, 64)
        assert second["uploads"] == 2, "un second envoi est accepté"
        assert PD.REGISTRY.get(record["token"])["rev"] == 6, "la révision suit le dernier"

    def test_expired_session_cannot_be_consumed(self):
        now = [2000.0]
        PD.REGISTRY.clock = lambda: now[0]
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT, ttl=30)
        now[0] += 31
        assert PD.REGISTRY.record_upload(record["token"], 1, 64, 64) is None

    def test_registry_is_bounded(self):
        for index in range(PD.MAX_SESSIONS + 10):
            PD.REGISTRY.create("img_%d.png" % index, 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert len(PD.REGISTRY) == PD.MAX_SESSIONS

    def test_delete_and_unknown_token(self):
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert PD.REGISTRY.delete(record["token"]) is True
        assert PD.REGISTRY.delete(record["token"]) is False
        assert PD.REGISTRY.get(record["token"]) is None
        assert PD.REGISTRY.get("") is None
        assert PD.REGISTRY.get("jeton-inconnu") is None

    def test_record_upload_records_the_app_resize_mode(self):
        """Le ``resize_mode`` employé DANS L'APP fait foi après l'envoi."""
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        done = PD.REGISTRY.record_upload(
            record["token"], 5, 120, 90, settings=SETTINGS_DEFAULT, mode="crop"
        )
        assert done["mode"] == "crop"
        assert PD.REGISTRY.get(record["token"])["mode"] == "crop", (
            "la session porte le mode réellement utilisé")
        assert (done["width"], done["height"]) == (120, 90)
        # Sans mode fourni : celui de la session est conservé (aucun écrasement).
        second = PD.REGISTRY.create("img_b.png", 64, 64, "scale", SETTINGS_DEFAULT)
        assert PD.REGISTRY.record_upload(second["token"], 1, 64, 64)["mode"] == "scale"

    def test_create_keeps_the_seed_image_name(self):
        """L'image courante de la node est associée à la session (``seed``)."""
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT,
                                    seed="img_a.png")
        assert record["seed"] == "img_a.png"
        blank = PD.REGISTRY.create("img_b.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert blank["seed"] == "", "aucune image dans la node : canvas vierge"


# ══════════════════ 2. Routes HTTP ══════════════════════════════════════

class _Recorder:
    """Reproduit ``_RecordingRoutes`` de aih/routes.py (get/post/delete)."""

    def __init__(self, table, journal):
        self._table = table
        self._journal = journal

    def get(self, path):
        self._journal.append(("GET", path))
        return self._table.get(path)

    def post(self, path):
        self._journal.append(("POST", path))
        return self._table.post(path)

    def delete(self, path):
        self._journal.append(("DELETE", path))
        return self._table.delete(path)


def _build_app():
    routes = web.RouteTableDef()
    total = aih_routes._register_phone_draw_group(_Recorder(routes, []))
    assert total == 6
    application = web.Application()
    application.add_routes(routes)
    return application


def _run(build_app, scenario):
    async def runner():
        client = TestClient(TestServer(build_app()))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(runner())


@pytest.fixture()
def phone_app(user_root):
    """Fabrique d'app (groupe « phone-draw » réel, stockage isolé).

    ⚠️ Le fixture ne s'appelle PAS ``app`` (pytest-flask en réclame un).
    """
    return _build_app


async def _create_session(client, **payload):
    body = {"name": "img_dessin.png", "mode": "letterbox", "settings": dict(SETTINGS_DEFAULT)}
    body.update(payload)
    response = await client.post("/aih/draw-session", json=body)
    return response, await response.json()


def _post_draw(client, token, data, **fields):
    form = FormData()
    form.add_field("data", data, filename="drawing.png", content_type="image/png")
    for key, value in fields.items():
        form.add_field(key, str(value))
    return client.post("/aih/draw/" + token, data=form)


class TestRoutes:
    def test_group_registers_six_routes(self):
        """Six routes, TOUTES JSON/PNG : le pack ne sert plus de page web."""
        routes = web.RouteTableDef()
        journal = []
        total = aih_routes._register_phone_draw_group(_Recorder(routes, journal))
        assert total == 6
        assert journal == [
            ("POST", "/aih/draw-session"),
            ("GET", "/aih/draw-session/{token}"),
            ("DELETE", "/aih/draw-session/{token}"),
            ("POST", "/aih/draw/{token}/connect"),
            ("GET", "/aih/draw/{token}/image"),
            ("POST", "/aih/draw/{token}"),
        ]

    def test_the_page_module_is_gone(self):
        """La page web de dessin est SUPPRIMÉE (l'app native est le seul client)."""
        assert not (PACKAGE_DIR / "aih" / "phone_draw_page.py").exists()
        assert not (PACKAGE_DIR / "js" / "test_helpers"
                    / "phone_draw_page_runtime.mjs").exists()
        for path in ("aih/routes.py", "aih/phone_draw.py", "aih/draw_tunnel.py",
                     "js/holaf_image_canvas.js", "nodes/holaf_image_canvas.py"):
            text = (PACKAGE_DIR / path).read_text(encoding="utf-8")
            assert "phone_draw_page" not in text, f"{path} importe encore la page"
        source = (PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8")
        assert "render_draw_page" not in source
        assert "PAGE_CSP" not in source

    def test_register_wires_the_group(self):
        tree = ast.parse((PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8"))
        register = next(
            node for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "register"
        )
        calls = []
        for node in ast.walk(register):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) \
                    and node.func.id == "_safe":
                calls.append(tuple(a.value for a in node.args if isinstance(a, ast.Constant)))
        assert ("phone-draw",) in calls
        assert ("draw-config",) in calls

    def test_the_state_route_is_a_pure_probe_without_side_effect(self, phone_app,
                                                                 user_root):
        """``GET /aih/draw-session/<jeton>`` est la SONDE du mode direct.

        L'app compagnon l'interroge pour savoir si le pack est joignable : la
        route ne doit RIEN consommer ni RIEN changer (état, échéances et
        fenêtre de connexion identiques avant/après), sans quoi une sonde
        brûlerait la session ou la ferait passer « connected ».
        """

        async def scenario(client):
            _response, created = await _create_session(client)
            token = created["token"]
            first = await (await client.get("/aih/draw-session/" + token)).json()
            second = await (await client.get("/aih/draw-session/" + token)).json()
            return first, second

        first, second = _run(phone_app, scenario)
        assert first["state"] == PD.STATE_PENDING == second["state"]
        for key in ("token", "name", "width", "height", "mode", "rev", "created",
                    "expires", "connect_by", "uploads", "seed", "settings"):
            assert first[key] == second[key], f"la sonde ne doit pas modifier {key}"
        # La session reste intacte : l'app peut encore se connecter.
        assert PD.REGISTRY.get(first["token"])["state"] == PD.STATE_PENDING

    # ── Base du QR : relais AI-Helper (GET /aih/draw-config) ────────────

    def test_draw_config_group_registers_one_route(self):
        """Le groupe « draw-config » : UNE route, GET /aih/draw-config."""
        routes = web.RouteTableDef()
        journal = []
        total = aih_routes._register_draw_config_group(_Recorder(routes, journal))
        assert total == 1
        assert journal == [("GET", "/aih/draw-config")]

    def test_draw_config_returns_the_ai_helper_server_url(self, user_root):
        """La base du QR = ``server_url`` des credentials (source « Serveur »).

        Réutiliser CE réglage (et pas un nouveau) : une seule configuration
        pour la galerie distante ET le QR de la node.
        """
        _write_credentials(server_url="https://aih.holaf.fr/")
        routes = web.RouteTableDef()
        aih_routes._register_draw_config_group(_Recorder(routes, []))
        application = web.Application()
        application.add_routes(routes)

        async def scenario(client):
            response = await client.get("/aih/draw-config")
            return response.status, await response.json(), response.headers

        status, payload, headers = _run(lambda: application, scenario)
        assert status == 200
        assert payload == {"base_url": "https://aih.holaf.fr"}
        assert headers["Cache-Control"] == "no-store"

    def test_draw_config_is_empty_without_credentials(self, user_root):
        """Sans ``server_url`` : base vide → le front retombe sur l'origine."""
        _write_credentials(server_url="")
        routes = web.RouteTableDef()
        aih_routes._register_draw_config_group(_Recorder(routes, []))
        application = web.Application()
        application.add_routes(routes)

        async def scenario(client):
            response = await client.get("/aih/draw-config")
            return response.status, await response.json()

        status, payload = _run(lambda: application, scenario)
        assert status == 200
        assert payload == {"base_url": ""}

    def test_draw_config_ignores_a_non_http_server_url(self, user_root):
        """Une valeur qui n'est pas une URL http(s) n'est jamais proposée."""
        _write_credentials(server_url="aih.holaf.fr")
        routes = web.RouteTableDef()
        aih_routes._register_draw_config_group(_Recorder(routes, []))
        application = web.Application()
        application.add_routes(routes)

        async def scenario(client):
            response = await client.get("/aih/draw-config")
            return response.status, await response.json()

        status, payload = _run(lambda: application, scenario)
        assert status == 200
        assert payload == {"base_url": ""}

    # ── Création de session ────────────────────────────────────────────
    def test_create_session_returns_token_and_ttl(self, phone_app):
        async def scenario(client):
            response, payload = await _create_session(client)
            return response.status, payload

        status, payload = _run(phone_app, scenario)
        assert status == 200
        assert payload["token"]
        assert payload["ttl"] == PD.ttl_seconds()
        assert payload["name"] == "img_dessin.png"
        assert (payload["width"], payload["height"]) == NI.target_size(**SETTINGS_DEFAULT)
        assert payload["settings"] == SETTINGS_DEFAULT

    def test_create_session_generates_a_name_when_absent(self, phone_app):
        async def scenario(client):
            response, payload = await _create_session(client, name="")
            return response.status, payload

        status, payload = _run(phone_app, scenario)
        assert status == 200
        assert NI.is_valid_name(payload["name"])

    def test_create_session_refuses_an_invalid_name(self, phone_app):
        async def scenario(client):
            response, payload = await _create_session(client, name="../evil.png")
            return response.status, payload

        status, payload = _run(phone_app, scenario)
        assert status == 403
        assert "refus" in payload["error"] or "invalide" in payload["error"]

    def test_create_session_refuses_random_ratio(self, phone_app):
        async def scenario(client):
            settings = dict(SETTINGS_DEFAULT)
            settings["aspect_ratio"] = "Random"
            response, payload = await _create_session(client, settings=settings)
            return response.status, payload

        status, payload = _run(phone_app, scenario)
        assert status == 400
        assert "aspect_ratio" in payload["error"]

    def test_create_session_refuses_garbage(self, phone_app):
        async def scenario(client):
            bad_json = await client.post("/aih/draw-session", data=b"{oops",
                                         headers={"Content-Type": "application/json"})
            not_object = await client.post("/aih/draw-session", json=["a"])
            bad_mode = await client.post("/aih/draw-session",
                                         json={"mode": "stretch",
                                               "settings": dict(SETTINGS_DEFAULT)})
            return bad_json.status, not_object.status, bad_mode.status

        assert _run(phone_app, scenario) == (400, 400, 400)

    def test_create_session_accepts_explicit_size(self, phone_app):
        """Sans ``settings``, un couple w/h valide est accepté (borné)."""
        async def scenario(client):
            ok = await client.post("/aih/draw-session", json={"w": 64, "h": 48})
            too_big = await client.post("/aih/draw-session",
                                        json={"w": NI.MAX_SIDE + 1, "h": 10})
            missing = await client.post("/aih/draw-session", json={"name": "img_x.png"})
            return (ok.status, await ok.json(), too_big.status, missing.status)

        status, payload, too_big, missing = _run(phone_app, scenario)
        assert status == 200
        assert (payload["width"], payload["height"]) == (64, 48)
        assert too_big == 400
        assert missing == 400

    def test_two_sessions_are_independent(self, phone_app):
        async def scenario(client):
            first = await _create_session(client, name="img_un.png")
            second = await _create_session(client, name="img_deux.png")
            _r1, one = first
            _r2, two = second
            await _post_draw(client, one["token"], _png_bytes(32, 32))
            done_one = await client.get("/aih/draw-session/" + one["token"])
            pending_two = await client.get("/aih/draw-session/" + two["token"])
            return (one["token"], two["token"],
                    (await done_one.json())["state"], (await pending_two.json())["state"])

        token_one, token_two, state_one, state_two = _run(phone_app, scenario)
        assert token_one != token_two
        assert state_one == PD.STATE_CONNECTED, "un envoi laisse la session connectée"
        assert state_two == PD.STATE_PENDING

    # ── Polling de l'état ─────────────────────────────────────────────
    def test_session_state_route(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw-session/" + created["token"])
            return response.status, await response.json(), dict(response.headers)

        status, payload, headers = _run(phone_app, scenario)
        assert status == 200
        assert payload["state"] == PD.STATE_PENDING
        assert (payload["width"], payload["height"]) == NI.target_size(**SETTINGS_DEFAULT)
        assert payload["remaining"] > 0
        assert payload["settings"] == SETTINGS_DEFAULT
        assert headers.get("Cache-Control") == "no-store"

    def test_unknown_session_is_404(self, phone_app):
        async def scenario(client):
            response = await client.get("/aih/draw-session/inconnu")
            return response.status, await response.json()

        status, payload = _run(phone_app, scenario)
        assert status == 404
        assert "introuvable" in payload["error"]

    def test_expired_session_is_reported_as_expired(self, phone_app):
        """TTL écoulé : la node lit ``expired`` (pas un 404 sec)."""
        now = [5000.0]
        PD.REGISTRY.clock = lambda: now[0]

        async def scenario(client):
            _response, created = await _create_session(client)
            now[0] += PD.ttl_seconds() + 1
            response = await client.get("/aih/draw-session/" + created["token"])
            return response.status, await response.json()

        status, payload = _run(phone_app, scenario)
        assert status == 200
        assert payload["state"] == PD.STATE_EXPIRED
        assert payload["remaining"] == 0

    def test_delete_session_then_404(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            first = await client.delete("/aih/draw-session/" + created["token"])
            first_body = await first.json()
            second = await client.delete("/aih/draw-session/" + created["token"])
            state = await client.get("/aih/draw-session/" + created["token"])
            return (first.status, first_body, (await second.json())["deleted"], state.status)

        status, body, second_deleted, state_status = _run(phone_app, scenario)
        assert status == 200
        assert body == {"deleted": True}
        assert second_deleted is False
        assert state_status == 404

    # ── Connexion de l'app native (le pack ne sert plus de page web) ────
    def test_the_group_serves_no_html_page(self, phone_app):
        """Le pack ne sert AUCUNE page web de dessin : tout est JSON ou PNG."""
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            return response.status, response.headers.get("Content-Type", "")

        status, content_type = _run(phone_app, scenario)
        assert status in (404, 405), f"aucune page HTML attendue (vu {status})"
        assert "text/html" not in content_type

    def test_connect_marks_the_session_connected(self, phone_app):
        """``POST /aih/draw/{token}/connect`` = l'app se connecte (QR masqué)."""
        async def scenario(client):
            _response, created = await _create_session(client)
            before = await (await client.get("/aih/draw-session/" + created["token"])).json()
            response = await client.post("/aih/draw/" + created["token"] + "/connect")
            body = await response.json()
            after = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return before, response.status, body, after, dict(response.headers)

        before, status, body, after, headers = _run(phone_app, scenario)
        assert before["state"] == PD.STATE_PENDING
        assert before["remaining"] > 0, "compte à rebours de connexion en attente"
        assert status == 200
        assert body["state"] == PD.STATE_CONNECTED, "l'app connectée = connexion faite"
        assert after["state"] == PD.STATE_CONNECTED
        assert after["remaining"] == 0, "plus aucun compte à rebours une fois connecté"
        assert headers.get("Cache-Control") == "no-store"

    def test_connect_is_idempotent(self, phone_app):
        """Deux appels de connexion : la session reste ``connected``."""
        async def scenario(client):
            _response, created = await _create_session(client)
            first = await client.post("/aih/draw/" + created["token"] + "/connect")
            second = await client.post("/aih/draw/" + created["token"] + "/connect")
            return first.status, second.status, await second.json()

        first, second, body = _run(phone_app, scenario)
        assert (first, second) == (200, 200)
        assert body["state"] == PD.STATE_CONNECTED
        assert body["token"]

    def test_connect_unknown_and_expired(self, phone_app):
        now = [8000.0]
        PD.REGISTRY.clock = lambda: now[0]

        async def scenario(client):
            _response, created = await _create_session(client)
            now[0] += PD.ttl_seconds() + 1
            expired = await client.post("/aih/draw/" + created["token"] + "/connect")
            unknown = await client.post("/aih/draw/inconnu/connect")
            return expired.status, await expired.json(), unknown.status

        status, body, unknown_status = _run(phone_app, scenario)
        assert status == 410
        assert body["state"] == PD.STATE_EXPIRED
        assert unknown_status == 404

    def test_unopened_session_expires_after_the_connection_window(self, phone_app,
                                                                  monkeypatch):
        """Sans connexion de l'app dans la fenêtre (2 min), le lien est mort."""
        monkeypatch.setenv(PD.ENV_TTL, "30")

        PD.REGISTRY.clock = time.time

        async def scenario(client):
            _response, created = await _create_session(client)
            assert created["ttl"] == 30, "fenêtre de connexion = AIH_PHONE_DRAW_TTL"
            PD.REGISTRY.clock = lambda: time.time() + 200
            response = await client.post("/aih/draw/" + created["token"] + "/connect")
            state = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return response.status, await response.json(), state

        try:
            status, body, state = _run(phone_app, scenario)
        finally:
            PD.REGISTRY.clock = time.time
        assert state["state"] == PD.STATE_EXPIRED
        assert status == 410
        assert body["state"] == PD.STATE_EXPIRED

    def test_connected_session_can_still_be_posted_hours_later(self, phone_app):
        """Session connectée : valable des heures, l'envoi aboutit toujours."""
        PD.REGISTRY.clock = time.time

        async def scenario(client):
            _response, created = await _create_session(client)
            await client.post("/aih/draw/" + created["token"] + "/connect")
            PD.REGISTRY.clock = lambda: time.time() + 5 * 3600
            response = await _post_draw(
                client, created["token"], _png_bytes(64, 64),
                model_type="SDXL", use_hd="false", megapixels="2.5",
                multiple_of="16", aspect_ratio="3:4", orientation="false")
            state = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return response.status, state

        try:
            status, state = _run(phone_app, scenario)
        finally:
            PD.REGISTRY.clock = time.time
        assert status == 200, "une session connectée n'expire pas"
        assert state["state"] == PD.STATE_CONNECTED
        assert state["uploads"] == 1

    # ── Image courante de la session (retouche) ───────────────────────
    def test_image_route_returns_the_node_current_image(self, phone_app):
        """L'image de la node est associée à la session et servie à l'app."""
        width, height = NI.target_size(**SETTINGS_DEFAULT)

        async def scenario(client):
            os.makedirs(NI.node_images_dir(), exist_ok=True)
            node_image_data = _png_bytes(width, height, (200, 30, 40))
            Path(NI.path_for("img_courante.png")).write_bytes(node_image_data)
            _response, created = await _create_session(client, name="img_courante.png")
            response = await client.get("/aih/draw/" + created["token"] + "/image")
            body = await response.read()
            state = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return created, response.status, dict(response.headers), body, state

        created, status, headers, body, state = _run(phone_app, scenario)
        assert created["seed"] == "img_courante.png", "image courante associée à la session"
        assert created["has_image"] is True
        assert status == 200
        assert headers.get("Content-Type", "").startswith("image/png")
        assert headers.get("Cache-Control") == "no-store"
        image = _decode(body)
        assert image.size == (width, height)
        assert image.convert("RGB").getpixel((width // 2, height // 2)) == (200, 30, 40)
        # La récupération de l'image CONNECTE la session (QR masqué).
        assert state["state"] == PD.STATE_CONNECTED
        assert state["has_image"] is True

    def test_image_route_converts_with_the_session_mode(self, phone_app):
        """L'image est ramenée à la cible de la session (mode ``crop``)."""
        settings = dict(SETTINGS_DEFAULT)
        settings.update({"aspect_ratio": "1:1", "model_type": "Megapixels",
                         "megapixels": 0.25, "multiple_of": 64})
        expected = NI.target_size(**settings)

        async def scenario(client):
            os.makedirs(NI.node_images_dir(), exist_ok=True)
            Path(NI.path_for("img_large.png")).write_bytes(_png_bytes(400, 200, (7, 8, 9)))
            _response, created = await _create_session(
                client, name="img_large.png", mode="crop", settings=settings)
            response = await client.get("/aih/draw/" + created["token"] + "/image")
            return expected, created, response.status, await response.read()

        expected, created, status, body = _run(phone_app, scenario)
        assert created["seed"] == "img_large.png"
        assert status == 200
        assert _decode(body).size == expected

    def test_image_route_is_204_without_any_image(self, phone_app):
        """Aucune image dans la node : ``204`` (canvas vierge), pas une erreur."""
        async def scenario(client):
            _response, created = await _create_session(client, name="img_absent.png")
            response = await client.get("/aih/draw/" + created["token"] + "/image")
            state = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return created, response.status, await response.read(), state

        created, status, body, state = _run(phone_app, scenario)
        assert created["seed"] == ""
        assert created["has_image"] is False
        assert status == 204
        assert body == b""
        assert state["state"] == PD.STATE_CONNECTED, "l'appel connecte quand même"
        assert state["has_image"] is False

    def test_image_route_serves_the_last_upload(self, phone_app):
        """Après un envoi, la route rend le DERNIER dessin reçu."""
        width, height = NI.target_size(**SETTINGS_DEFAULT)

        async def scenario(client):
            _response, created = await _create_session(client)
            first = await client.get("/aih/draw/" + created["token"] + "/image")
            first_status = first.status
            await _post_draw(client, created["token"], _png_bytes(width, height, (11, 22, 33)))
            after = await client.get("/aih/draw/" + created["token"] + "/image")
            return first_status, after.status, await after.read()

        first_status, status, body = _run(phone_app, scenario)
        assert first_status == 204
        assert status == 200
        assert _decode(body).convert("RGB").getpixel((width // 2, height // 2)) == (11, 22, 33)

    def test_image_route_unknown_and_expired(self, phone_app):
        now = [8100.0]
        PD.REGISTRY.clock = lambda: now[0]

        async def scenario(client):
            _response, created = await _create_session(client)
            now[0] += PD.ttl_seconds() + 1
            expired = await client.get("/aih/draw/" + created["token"] + "/image")
            unknown = await client.get("/aih/draw/inconnu/image")
            return expired.status, await expired.json(), unknown.status

        status, body, unknown_status = _run(phone_app, scenario)
        assert status == 410
        assert body["state"] == PD.STATE_EXPIRED
        assert unknown_status == 404


    # ── Envoi du dessin ───────────────────────────────────────────────
    def test_post_saves_under_the_session_name(self, phone_app, user_root):
        """MUTANT : un nom envoyé par le client ne doit JAMAIS être retenu."""
        width, height = NI.target_size(**SETTINGS_DEFAULT)

        async def scenario(client):
            _response, created = await _create_session(client, name="img_impose.png")
            response = await _post_draw(
                client, created["token"], _png_bytes(width, height, (20, 40, 60)),
                name="../evil.png")
            return response.status, await response.json(), created

        status, payload, created = _run(phone_app, scenario)
        assert status == 200
        assert payload["name"] == "img_impose.png"
        assert payload["rev"] > 0
        assert (payload["width"], payload["height"]) == (width, height)
        assert payload["settings"] == SETTINGS_DEFAULT
        assert NI.exists("img_impose.png")
        assert not (user_root / "evil.png").exists()
        assert sorted(os.listdir(NI.node_images_dir())) == ["img_impose.png"]

    def test_post_converts_to_the_phone_settings(self, phone_app):
        """Les réglages du téléphone font foi : conversion à la cible."""
        phone_settings = dict(SETTINGS_DEFAULT)
        phone_settings.update({"aspect_ratio": "1:1", "model_type": "Megapixels",
                               "megapixels": 0.25, "multiple_of": 64})
        expected = NI.target_size(**phone_settings)
        assert expected != NI.target_size(**SETTINGS_DEFAULT)

        async def scenario(client):
            _response, created = await _create_session(client)
            response = await _post_draw(
                client, created["token"], _png_bytes(64, 64, (200, 10, 10)),
                model_type="Megapixels", use_hd="false", megapixels="0.25",
                multiple_of="64", aspect_ratio="1:1", orientation="false")
            payload = await response.json()
            return response.status, payload, created

        status, payload, created = _run(phone_app, scenario)
        assert status == 200
        assert (payload["width"], payload["height"]) == expected
        assert payload["settings"]["aspect_ratio"] == "1:1"
        stored = _decode(Path(NI.path_for("img_dessin.png")).read_bytes())
        assert stored.size == expected
        # La session porte le dessin ET les réglages retenus (pour la node).
        state, settings = _run(phone_app, lambda client: _state_of(client, created["token"]))
        assert state == PD.STATE_CONNECTED, "la session reste utilisable (multi-envoi)"
        assert settings["aspect_ratio"] == "1:1"
        assert settings["megapixels"] == 0.25

    def test_post_twice_is_accepted_and_counts_uploads(self, phone_app):
        """MULTI-ENVOI : dessiner → envoyer → redessiner → renvoyer, sans QR."""
        width, height = NI.target_size(**SETTINGS_DEFAULT)

        async def scenario(client):
            _response, created = await _create_session(client)
            first = await _post_draw(client, created["token"], _png_bytes(32, 32, (1, 2, 3)))
            first_body = await first.json()
            second = await _post_draw(client, created["token"], _png_bytes(32, 32, (9, 9, 9)))
            state = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return (first.status, first_body, second.status, await second.json(), state,
                    _decode(Path(NI.path_for("img_dessin.png")).read_bytes()))

        first, first_body, second, second_body, state, stored = _run(phone_app, scenario)
        width, height = NI.target_size(**SETTINGS_DEFAULT)
        assert first == 200 and first_body["uploads"] == 1
        assert second == 200, "le SECOND envoi doit être accepté (aucun re-scan)"
        assert second_body["uploads"] == 2
        assert state["state"] == PD.STATE_CONNECTED, "la session reste vivante"
        assert state["uploads"] == 2, "la node lit le compteur pour APPLIQUER le dessin"
        assert state["rev"] == second_body["rev"]
        assert stored.getpixel((width // 2, height // 2)) == (9, 9, 9), (
            "le 2e envoi REMPLACE le premier (chaque envoi = nouvelle révision)")

    def test_post_after_expiry_is_410(self, phone_app):
        now = [7000.0]
        PD.REGISTRY.clock = lambda: now[0]

        async def scenario(client):
            _response, created = await _create_session(client)
            now[0] += PD.ttl_seconds() + 1
            response = await _post_draw(client, created["token"], _png_bytes(32, 32))
            return response.status, await response.json()

        status, body = _run(phone_app, scenario)
        assert status == 410
        assert body["state"] == PD.STATE_EXPIRED
        assert not NI.exists("img_dessin.png")

    def test_post_unknown_token_is_404(self, phone_app):
        async def scenario(client):
            response = await _post_draw(client, "inconnu", _png_bytes(16, 16))
            return response.status, await response.json()

        status, body = _run(phone_app, scenario)
        assert status == 404
        assert body["state"] == "missing"

    def test_post_rejects_a_non_png(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await _post_draw(client, created["token"], b"GIF89a-pas-un-png")
            return response.status, await response.json(), created

        status, body, created = _run(phone_app, scenario)
        assert status == 400
        assert "PNG" in body["error"]
        assert not NI.exists("img_dessin.png")
        # La session n'est PAS consommée par un envoi refusé.
        assert _run(phone_app, lambda client: _state_of(client, created["token"]))[0] == (
            PD.STATE_PENDING)

    def test_post_rejects_empty_and_non_multipart(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            form = FormData()
            form.add_field("data", b"", filename="vide.png", content_type="image/png")
            empty = await client.post("/aih/draw/" + created["token"], data=form)
            not_multipart = await client.post("/aih/draw/" + created["token"],
                                              json={"data": "x"})
            return empty.status, not_multipart.status

        assert _run(phone_app, scenario) == (400, 400)

    def test_post_413_above_the_cap(self, phone_app, monkeypatch):
        monkeypatch.setenv(NI.ENV_MAX_BYTES, str(NI.MIN_MAX_BYTES))
        noisy = Image.fromarray((np.random.rand(200, 200, 3) * 255).astype("uint8"), mode="RGB")
        payload = NI.png_bytes(noisy)
        assert len(payload) > NI.MIN_MAX_BYTES

        async def scenario(client):
            _response, created = await _create_session(client)
            response = await _post_draw(client, created["token"], payload)
            body = await response.json()
            after = await client.get("/aih/draw-session/" + created["token"])
            return response.status, body, (await after.json())["state"]

        status, body, state = _run(phone_app, scenario)
        assert status == 413
        assert "volumineuse" in body["error"]
        assert state == PD.STATE_PENDING
        assert not NI.exists("img_dessin.png")

    def test_post_keeps_the_session_mode(self, phone_app):
        """``resize_mode`` de la node (``crop``) pilote la conversion."""
        async def scenario(client):
            _response, created = await _create_session(client, mode="crop")
            response = await _post_draw(client, created["token"], _png_bytes(100, 50))
            return response.status, await response.json()

        status, payload = _run(phone_app, scenario)
        assert status == 200
        assert payload["mode"] == "crop"
        assert (payload["width"], payload["height"]) == NI.target_size(**SETTINGS_DEFAULT)

    def test_post_uses_the_phone_resize_mode_and_the_poll_reports_it(self, phone_app):
        """Le mode choisi SUR LE TÉLÉPHONE pilote la conversion ET remonte au polling."""
        async def scenario(client):
            _response, created = await _create_session(client, mode="letterbox")
            response = await _post_draw(
                client, created["token"], _png_bytes(100, 50),
                model_type="SDXL", use_hd="false", megapixels="2.5",
                multiple_of="16", aspect_ratio="3:4", orientation="false",
                resize_mode="crop")
            status = response.status
            payload = await response.json()
            state = await client.get("/aih/draw-session/" + created["token"])
            return status, payload, await state.json(), created

        status, payload, session, created = _run(phone_app, scenario)
        assert status == 200
        # La session (lue par le polling de la node) porte le mode du téléphone :
        # la node met alors son widget ``resize_mode`` à jour au « done ».
        assert payload["mode"] == "crop"
        assert session["state"] == PD.STATE_CONNECTED
        assert session["uploads"] == 1, "l'envoi est signalé à la node (compteur)"
        assert session["mode"] == "crop", "le mode de l'app remonte dans la session"
        assert created["mode"] == "letterbox", "la création n'a pas bougé"

    def test_post_accepts_a_missing_resolution_form(self, phone_app):
        """Sans champ de résolution : la cible de la session s'applique."""
        width, height = NI.target_size(**SETTINGS_DEFAULT)

        async def scenario(client):
            _response, created = await _create_session(client)
            response = await _post_draw(client, created["token"], _png_bytes(32, 32))
            return response.status, await response.json()

        status, payload = _run(phone_app, scenario)
        assert status == 200
        assert (payload["width"], payload["height"]) == (width, height)


async def _state_of(client, token):
    """``(state, settings)`` de la session (helper asynchrone des scénarios)."""
    response = await client.get("/aih/draw-session/" + token)
    data = await response.json()
    return data["state"], data["settings"]


# ══════════════════ 3. Relais AI-Helper (config par utilisateur) ═══════


def _recorder_send(journal, status=200):
    """Remplace ``draw_relay._send`` : enregistre les appels, rend ``status``."""
    async def _send(method, url, api_key, payload=None, timeout=0):
        journal.append({"method": method, "url": url, "api_key": api_key,
                        "payload": payload, "timeout": timeout})
        return status

    return _send


class TestDrawRelay:
    def test_register_posts_the_token_and_the_expiry_with_a_bearer(self, user_root,
                                                                   monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-secrete-xyz")
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 201))
        ok = asyncio.run(DRAW_RELAY.register_draw_link("jeton-abc", 1700000000.7))
        assert ok is True
        assert len(journal) == 1
        call = journal[0]
        assert call["method"] == "POST"
        assert call["url"] == "https://aih.holaf.fr/api/comfy/draw-links"
        assert call["api_key"] == "clef-secrete-xyz"
        # Le pack ANNONCE le tunnel inverse (``tunnel: true``) et s'identifie
        # (``pack_id`` stable) : plus de 412 « user_not_configured » côté
        # AI-Helper, et AUCUN ``lan_bases`` (découverte LAN abandonnée).
        assert call["payload"] == {"token": "jeton-abc", "expires": 1700000000,
                                   "tunnel": True, "pack_id": DRAW_RELAY.pack_id()}
        assert "lan_bases" not in call["payload"]

    def test_register_without_credentials_is_false_and_silent(self, user_root, monkeypatch):
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))
        # fichier absent : ni serveur ni clé → aucun appel réseau
        assert asyncio.run(DRAW_RELAY.register_draw_link("jeton-abc", 1700000000)) is False
        assert journal == []
        # clé présente mais serveur vide : même repli
        _write_credentials(server_url="", api_key="clef-test")
        assert asyncio.run(DRAW_RELAY.register_draw_link("jeton-abc", 1700000000)) is False
        assert journal == []

    @pytest.mark.parametrize("status", [400, 401, 403, 404, 429, 500, 503])
    def test_register_refused_by_the_relay_is_false(self, user_root, monkeypatch, status):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send([], status))
        assert asyncio.run(DRAW_RELAY.register_draw_link("jeton-abc", 1700000000)) is False

    @pytest.mark.parametrize("error", [OSError("réseau"), TimeoutError("lent"),
                                       RuntimeError("boum")])
    def test_network_failure_is_false_and_never_raises(self, user_root, monkeypatch, error):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")

        async def _boom(*args, **kwargs):
            raise error

        monkeypatch.setattr(DRAW_RELAY, "_send", _boom)
        assert asyncio.run(DRAW_RELAY.register_draw_link("jeton-abc", 1700000000)) is False

    # ── Motif exact de l'échec (``register_draw_link_report``) ───────────
    # L'UI doit dire POURQUOI le QR reste sur l'adresse du pack : chaque
    # cause a un CODE machine stable (traduit en FR/EN côté front).

    def test_report_says_which_piece_is_missing(self, user_root, monkeypatch):
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))
        # Tout vide : aucun appel réseau, c'est le SERVEUR qui manque.
        _write_credentials(server_url="", api_key="")
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report == {"ok": False, "code": DRAW_RELAY.FAIL_NO_SERVER,
                          "status": 0, "reason": ""}
        # Serveur présent, clé absente (ou masquée) → cause DIFFÉRENTE.
        _write_credentials(server_url="https://aih.holaf.fr", api_key="")
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report["ok"] is False
        assert report["code"] == DRAW_RELAY.FAIL_NO_API_KEY
        _write_credentials(server_url="https://aih.holaf.fr",
                           api_key="Clé masquée — clique sur Régénérer")
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report["code"] == DRAW_RELAY.FAIL_NO_API_KEY
        assert journal == [], "aucun appel réseau sans serveur ni clé exploitable"
        # Échéance illisible : rien n'est envoyé non plus.
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton", "pas-une-date"))
        assert report["code"] == DRAW_RELAY.FAIL_BAD_EXPIRES
        assert journal == []

    @pytest.mark.parametrize("status,reason_value,code", [
        (412, "user_not_configured", "relay_not_configured"),
        (401, "", "relay_unauthorized"),
        (403, "", "relay_unauthorized"),
        (404, "", "relay_refused"),
        (500, "boom", "relay_refused"),
    ])
    def test_report_carries_the_http_status_and_the_relay_reason(
            self, user_root, monkeypatch, status, reason_value, code):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")

        async def _send(method, url, api_key, payload=None, timeout=0):
            return DRAW_RELAY.RelayResult(status, reason_value)

        monkeypatch.setattr(DRAW_RELAY, "_send", _send)
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report["ok"] is False
        assert report["code"] == code
        assert report["status"] == status, "le code HTTP remonte tel quel"
        assert report["reason"] == reason_value, "le motif du relais remonte tel quel"

    def test_report_maps_a_bare_status_from_the_injection_point(self, user_root,
                                                                 monkeypatch):
        """Un ``_send`` qui ne rend qu'un code (tests existants) reste exploitable."""
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send([], 412))
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report["code"] == DRAW_RELAY.FAIL_NOT_CONFIGURED
        assert report["status"] == 412
        assert report["reason"] == ""

    def test_report_success_has_no_error_code(self, user_root, monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send([], 200))
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report == {"ok": True, "code": "", "status": 200, "reason": ""}

    def test_report_says_the_relay_is_unreachable(self, user_root, monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")

        async def _boom(*args, **kwargs):
            raise TimeoutError("lent")

        monkeypatch.setattr(DRAW_RELAY, "_send", _boom)
        report = asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))
        assert report == {"ok": False, "code": DRAW_RELAY.FAIL_UNREACHABLE,
                          "status": 0, "reason": ""}

    def test_report_never_leaks_the_token_nor_the_api_key(self, user_root, monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-tres-secrete")

        async def _send(method, url, api_key, payload=None, timeout=0):
            return DRAW_RELAY.RelayResult(412, "user_not_configured")

        monkeypatch.setattr(DRAW_RELAY, "_send", _send)
        report = asyncio.run(
            DRAW_RELAY.register_draw_link_report("jeton-secret-0123456789", 1700000000))
        blob = json.dumps(report)
        assert "jeton-secret" not in blob
        assert "clef-tres-secrete" not in blob

    def test_real_http_refusal_exposes_the_reason_from_the_body(self, user_root):
        """Transport réel : le motif ``reason`` du JSON du relais est remonté."""
        async def _refuse(request):
            return web.json_response(
                {"error": "Aucune configuration ComfyUI pour ce compte.",
                 "reason": "user_not_configured"}, status=412)

        async def scenario():
            app = web.Application()
            app.router.add_post("/api/comfy/draw-links", _refuse)
            client = TestClient(TestServer(app))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                _write_credentials(server_url=base, api_key="clef-reelle")
                return await DRAW_RELAY.register_draw_link_report("jeton-reseau",
                                                                 1700000123)
            finally:
                await client.close()

        report = asyncio.run(scenario())
        assert report["ok"] is False
        assert report["status"] == 412
        assert report["reason"] == "user_not_configured"
        assert report["code"] == DRAW_RELAY.FAIL_NOT_CONFIGURED

    def test_real_http_refusal_exposes_the_reason_from_the_header(self, user_root):
        """Le motif machine passe aussi par l'en-tête ``X-AIH-Reason``."""
        async def _refuse(request):
            return web.json_response(
                {"error": "hôte refusé"}, status=403,
                headers={"X-AIH-Reason": "host_forbidden"})

        async def scenario():
            app = web.Application()
            app.router.add_post("/api/comfy/draw-links", _refuse)
            client = TestClient(TestServer(app))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                _write_credentials(server_url=base, api_key="clef-reelle")
                return await DRAW_RELAY.register_draw_link_report("jeton-reseau",
                                                                 1700000123)
            finally:
                await client.close()

        report = asyncio.run(scenario())
        assert (report["status"], report["reason"]) == (403, "host_forbidden")

    def test_invalid_token_or_expiry_is_false(self, user_root, monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))
        assert asyncio.run(DRAW_RELAY.register_draw_link("", 1700000000)) is False
        assert asyncio.run(DRAW_RELAY.register_draw_link("jeton", "pas-une-date")) is False
        assert journal == []

    def test_logs_never_contain_the_token_nor_the_api_key(self, user_root, monkeypatch,
                                                         caplog):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-tres-secrete")
        journal = []

        async def _boom(*args, **kwargs):
            raise OSError("réseau coupé")

        with caplog.at_level(logging.DEBUG):
            monkeypatch.setattr(DRAW_RELAY, "_send", _boom)
            assert asyncio.run(
                DRAW_RELAY.register_draw_link("jeton-secret-0123456789", 1700000000)) is False
            monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 500))
            assert asyncio.run(
                DRAW_RELAY.register_draw_link("jeton-secret-0123456789", 1700000000)) is False
            monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))
            assert asyncio.run(
                DRAW_RELAY.register_draw_link("jeton-secret-0123456789", 1700000000)) is True
            assert asyncio.run(
                DRAW_RELAY.unregister_draw_link("jeton-secret-0123456789")) is True
        assert "jeton-secret-0123456789" not in caplog.text
        assert "clef-tres-secrete" not in caplog.text

    def test_unregister_deletes_the_link_with_the_token_in_the_path(self, user_root,
                                                                   monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr/", api_key="clef-test")
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 204))
        assert asyncio.run(DRAW_RELAY.unregister_draw_link("jeton/a b")) is True
        assert journal[0]["method"] == "DELETE"
        assert journal[0]["url"] == "https://aih.holaf.fr/api/comfy/draw-links/jeton%2Fa%20b"
        assert journal[0]["payload"] is None
        # Retrait refusé ou réseau coupé : False, jamais d'exception.
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send([], 404))
        assert asyncio.run(DRAW_RELAY.unregister_draw_link("jeton-abc")) is False

        async def _boom(*args, **kwargs):
            raise OSError("réseau")

        monkeypatch.setattr(DRAW_RELAY, "_send", _boom)
        assert asyncio.run(DRAW_RELAY.unregister_draw_link("jeton-abc")) is False

    def test_a_server_url_ending_with_api_is_not_doubled(self, user_root, monkeypatch):
        """``server_url`` saisi avec « /api » ne produit pas ``/api/api`` (404)."""
        _write_credentials(server_url="https://aih.holaf.fr/api/", api_key="clef-test")
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))
        assert asyncio.run(DRAW_RELAY.register_draw_link_report("jeton-abc", 1700000000))["ok"]
        assert journal[0]["url"] == "https://aih.holaf.fr/api/comfy/draw-links"
        assert DRAW_RELAY.relay_base() == "https://aih.holaf.fr", (
            "la base du QR reste l'origine, sans /api"
        )

    def test_relay_base_is_the_server_url_without_the_api_suffix(self, user_root):
        _write_credentials(server_url="https://aih.holaf.fr/", api_key="clef-test")
        assert DRAW_RELAY.relay_base() == "https://aih.holaf.fr"
        _write_credentials(server_url="", api_key="clef-test")
        assert DRAW_RELAY.relay_base() == ""
        _write_credentials(server_url="aih.holaf.fr", api_key="clef-test")
        assert DRAW_RELAY.relay_base() == ""

    def test_real_http_round_trip_against_a_local_relay(self, user_root):
        """Transport réel (aiohttp) : méthode, en-tête Bearer et corps JSON."""
        seen = []

        async def _relay_handler(request):
            seen.append({
                "auth": request.headers.get("Authorization"),
                "body": await request.json(),
                "method": request.method,
                "path": request.path,
            })
            return web.json_response({"linked": True}, status=201)

        async def scenario():
            app = web.Application()
            app.router.add_post("/api/comfy/draw-links", _relay_handler)
            client = TestClient(TestServer(app))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                _write_credentials(server_url=base, api_key="clef-reelle")
                return await DRAW_RELAY.register_draw_link("jeton-reseau", 1700000123)
            finally:
                await client.close()

        assert asyncio.run(scenario()) is True
        assert seen == [{"auth": "Bearer clef-reelle",
                         "body": {"token": "jeton-reseau", "expires": 1700000123,
                                  "tunnel": True, "pack_id": DRAW_RELAY.pack_id()},
                         "method": "POST", "path": "/api/comfy/draw-links"}]

    def test_real_http_failure_is_false(self, user_root):
        """Relais qui répond 503 : False (aucune exception)."""
        async def _refuse(request):
            return web.json_response({"error": "refusé"}, status=503)

        async def scenario():
            app = web.Application()
            app.router.add_post("/api/comfy/draw-links", _refuse)
            client = TestClient(TestServer(app))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                _write_credentials(server_url=base, api_key="clef-test")
                return await DRAW_RELAY.register_draw_link("jeton-reseau", 1700000123)
            finally:
                await client.close()

        assert asyncio.run(scenario()) is False


class TestSessionRelayRegistration:
    """La création de session enregistre le jeton, SANS jamais échouer."""

    def test_create_session_registers_the_token_and_reports_it(self, user_root, phone_app,
                                                               monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 201))

        async def scenario(client):
            response, created = await _create_session(client)
            return response.status, created

        status, created = _run(phone_app, scenario)
        assert status == 200
        assert created["relay_registered"] is True
        assert created["relay_base"] == "https://aih.holaf.fr"
        assert len(journal) == 1
        assert journal[0]["payload"] == {"token": created["token"],
                                        "expires": int(created["expires"]),
                                        "tunnel": True,
                                        "pack_id": DRAW_RELAY.pack_id(),
                                        # Le pack DÉCLARE s'il a pu ouvrir le
                                        # tunnel : ici aucun serveur local
                                        # (tests) → ``no_loopback``. Sans ce
                                        # aveu, AI-Helper ne pouvait que
                                        # répondre un 504 « n'a pas répondu ».
                                        "tunnel_ready": False,
                                        "tunnel_reason": "no_loopback"}
        # La session n'a plus de limite de temps d'usage : l'échéance envoyée au
        # relais est LONGUE (l'enregistrement doit donc accepter des heures).
        assert created["expires"] - PD.REGISTRY.clock() >= 3600, (
            "le relais doit être enregistré avec une échéance longue (session sans limite)"
        )
        # Le reste du contrat de réponse est inchangé.
        for key in ("token", "ttl", "expires", "name", "width", "height", "mode",
                    "settings"):
            assert key in created
        # L'état du tunnel est EXPOSÉ dans la réponse : la node peut dire
        # pourquoi le dessin ne passera pas par le relais (ici, pas de serveur
        # local en test → ``no_loopback``).
        assert created["tunnel"] == {"running": False, "reason": "no_loopback"}

    @pytest.mark.parametrize("status", [401, 503])
    def test_relay_refusal_still_creates_the_session(self, user_root, phone_app, monkeypatch,
                                                     status):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send([], status))

        async def scenario(client):
            response, created = await _create_session(client)
            state = await client.get("/aih/draw-session/" + created["token"])
            return response.status, created, (await state.json())["state"]

        code, created, state = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is False
        assert created["relay_base"] == ""
        assert created["token"]
        assert state == PD.STATE_PENDING
        # Le MOTIF remonte dans la réponse : l'UI dit pourquoi le lien reste local.
        error = created["relay_error"]
        assert error["status"] == status
        assert error["code"] == ("relay_unauthorized" if status == 401
                                 else "relay_refused")

    def test_network_failure_still_creates_the_session(self, user_root, phone_app, monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")

        async def _boom(*args, **kwargs):
            raise OSError("réseau coupé")

        monkeypatch.setattr(DRAW_RELAY, "_send", _boom)

        async def scenario(client):
            response, created = await _create_session(client)
            connected = await client.post("/aih/draw/" + created["token"] + "/connect")
            return response.status, created, connected.status

        code, created, connect_status = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is False
        assert created["relay_error"]["code"] == "relay_unreachable"
        assert created["relay_error"]["status"] == 0
        assert connect_status == 200, "la session reste utilisable sans relais"

    def test_missing_credentials_are_reported_as_the_reason(self, user_root, phone_app):
        """Sans clé API dans le pack, l'UI apprend que C'EST la cause (aucun appel)."""
        _write_credentials(server_url="", api_key="")

        async def scenario(client):
            response, created = await _create_session(client)
            return response.status, created

        code, created = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is False
        assert created["relay_error"]["code"] == "no_server"
        # Serveur configuré mais clé absente : cause distincte.
        _write_credentials(server_url="https://aih.holaf.fr", api_key="")

        code, created = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_error"]["code"] == "no_api_key"

    def test_successful_registration_has_no_relay_error(self, user_root, phone_app,
                                                        monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send([], 200))

        async def scenario(client):
            response, created = await _create_session(client)
            return response.status, created

        code, created = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is True
        assert created["relay_error"] is None

    def test_an_unexpected_relay_crash_cannot_break_the_session(self, user_root, phone_app,
                                                                monkeypatch):
        async def _explode(*args, **kwargs):
            raise RuntimeError("bug du relais")

        monkeypatch.setattr(DRAW_RELAY, "register_draw_link_report", _explode)

        async def scenario(client):
            response, created = await _create_session(client)
            return response.status, created

        code, created = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is False
        assert created["relay_error"]["code"] == "relay_refused"
        assert created["token"]

    def test_no_relay_configured_is_false_without_network(self, user_root, phone_app,
                                                          monkeypatch):
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))

        async def scenario(client):
            response, created = await _create_session(client)
            return response.status, created

        code, created = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is False
        assert created["relay_base"] == ""
        assert journal == [], "aucun appel réseau sans serveur AI-Helper configuré"

    def test_delete_session_unregisters_the_link_best_effort(self, user_root, phone_app,
                                                             monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        journal = []
        monkeypatch.setattr(DRAW_RELAY, "_send", _recorder_send(journal, 200))

        async def scenario(client):
            _response, created = await _create_session(client)
            journal.clear()
            deleted = await client.delete("/aih/draw-session/" + created["token"])
            return created["token"], deleted.status, await deleted.json()

        token, status, body = _run(phone_app, scenario)
        assert (status, body) == (200, {"deleted": True})
        assert len(journal) == 1
        assert journal[0]["method"] == "DELETE"
        assert journal[0]["url"].endswith("/api/comfy/draw-links/" + token)

    def test_delete_still_succeeds_when_the_relay_is_unreachable(self, user_root, phone_app,
                                                                 monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")

        async def _boom(*args, **kwargs):
            raise OSError("réseau coupé")

        monkeypatch.setattr(DRAW_RELAY, "_send", _boom)

        async def scenario(client):
            response, created = await _create_session(client)
            deleted = await client.delete("/aih/draw-session/" + created["token"])
            return response.status, deleted.status, await deleted.json()

        code, status, body = _run(phone_app, scenario)
        assert code == 200
        assert (status, body) == (200, {"deleted": True})

    def test_route_logs_never_contain_the_token_nor_the_api_key(self, user_root, phone_app,
                                                              monkeypatch, caplog):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-ultra-secrete")

        async def _boom(*args, **kwargs):
            raise OSError("réseau coupé")

        monkeypatch.setattr(DRAW_RELAY, "_send", _boom)

        async def scenario(client):
            _response, created = await _create_session(client)
            return created["token"]

        with caplog.at_level(logging.DEBUG):
            token = _run(phone_app, scenario)
        assert token not in caplog.text
        assert "clef-ultra-secrete" not in caplog.text


# ══════════════════ 4. Contrat « zéro mot de passe » ════════════════════

#: Mots interdits par tests/test_no_password.py (le contrat vaut pour TOUT le
#: code du pack, donc aussi pour les fichiers ajoutés par cette fonctionnalité).
AUTH_TOKENS = (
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
)

NEW_FILES = (
    "aih/phone_draw.py",
    "aih/draw_relay.py",
    "aih/draw_tunnel.py",
    # Node FUSIONNÉE : AIHImageCanvas porte le panneau « Dessiner sur le
    # téléphone » (l'ancienne node AIHPhoneCanvas a été supprimée).
    "nodes/holaf_image_canvas.py",
    "js/holaf_image_canvas.js",
)


class TestNoAuthContract:
    @pytest.mark.parametrize("relpath", NEW_FILES)
    def test_no_forbidden_auth_token(self, relpath):
        text = (PACKAGE_DIR / relpath).read_text(encoding="utf-8", errors="replace")
        for token in AUTH_TOKENS:
            assert token not in text, f"{relpath}: mot interdit '{token}'"

    def test_phone_draw_group_has_no_auth_guard(self):
        """Balayage AST du groupe (aucun ``require_auth``/``guard``)."""
        source = (PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        group = next(
            node for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "_register_phone_draw_group"
        )
        uses = []
        for node in ast.walk(group):
            if isinstance(node, ast.Attribute) and node.attr == "require_auth":
                uses.append(node.attr)
            if isinstance(node, ast.Name) and node.id in ("require_auth", "guard"):
                uses.append(node.id)
            if isinstance(node, ast.Name) and node.id == "holaf_auth":
                uses.append(node.id)
        assert uses == []

    def test_session_token_is_the_only_key(self):
        """Le jeton vient de ``secrets`` (aucun mot de passe, aucun cookie)."""
        source = (PACKAGE_DIR / "aih" / "phone_draw.py").read_text(encoding="utf-8")
        assert "secrets.token_urlsafe" in source
        assert "set_cookie" not in source and "cookies" not in source


# ══════════════════ 5. i18n FR/EN ════════════════════════════════════════

EMOJI = re.compile(
    "[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u2B00-\u2BFF]", re.UNICODE
)

#: Clés ``pc.*`` utilisées par le front de la node (parité STRICTE FR/EN).
PC_KEYS = (
    "pc.drawOnPhone", "pc.sessionStarting", "pc.sessionReady", "pc.sessionError",
    "pc.qrAlt", "pc.qrUnavailable", "pc.shortCode", "pc.expiresIn",
    "pc.expired", "pc.sessionGone", "pc.saved",
    "pc.copyLink", "pc.linkCopied", "pc.copyFailed", "pc.cancelSession",
    "pc.sessionCancelled", "pc.pollError", "pc.phoneConnected",
    "pc.localLinkRefused", "pc.localLinkNoRelay",
    "pc.localLinkNoApiKey", "pc.localLinkNoServer", "pc.localLinkNotConfigured",
    "pc.localLinkUnauthorized", "pc.localLinkUnreachable", "pc.localLinkRelayError",
    "pc.tunnelNotStarted",
)


class TestI18n:
    def test_pc_keys_have_fr_en_parity_without_emoji(self):
        source = (PACKAGE_DIR / "js" / "aih_strings.js").read_text(encoding="utf-8")
        for key in PC_KEYS:
            occurrences = source.count('"%s"' % key)
            assert occurrences == 2, f"clé {key} attendue une fois en FR ET une fois en EN"
        # Bloc FR = premier commentaire « Dessin sur smartphone » ; bloc EN =
        # commentaire « Smartphone drawing » (parité stricte des deux).
        fr_block = source.split("/* Dessin sur smartphone")[1].split("/*")[0]
        en_block = source.split("/* Smartphone drawing")[1].split("/*")[0]
        for key in PC_KEYS:
            assert '"%s"' % key in fr_block, f"{key} manquante en FR"
            assert '"%s"' % key in en_block, f"{key} manquante en EN"
        assert not EMOJI.search(fr_block), "aucun emoji dans les libellés FR"
        assert not EMOJI.search(en_block), "aucun emoji dans les libellés EN"
        # Les libellés FR et EN diffèrent (vraie traduction).
        fr_value = re.search(r'"pc.drawOnPhone": "([^"]*)"', fr_block).group(1)
        en_value = re.search(r'"pc.drawOnPhone": "([^"]*)"', en_block).group(1)
        assert fr_value != en_value

    def test_every_pc_key_used_by_the_front_exists(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        used = set(re.findall(r'"(pc\.[A-Za-z]+)"', source))
        assert used, "le front doit utiliser les clés pc.*"
        assert used <= set(PC_KEYS), f"clés pc.* utilisées hors liste : {used - set(PC_KEYS)}"



# ══════════════════ 5 bis. Page web SUPPRIMÉE ════════════════════════════

class TestPageIsGone:
    def test_no_page_strings_left_in_the_strings_file(self):
        """Aucun libellé ``page.*`` ne traîne dans le dictionnaire du front."""
        source = (PACKAGE_DIR / "js" / "aih_strings.js").read_text(encoding="utf-8")
        assert '"page.' not in source, "libellés de la page web supprimée"

    def test_the_qr_url_shape_is_unchanged(self):
        """Le QR garde sa forme d'URL : l'app n'en lit QUE le jeton."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'const suffix = "draw/" + encodeURIComponent(token)' in source
        assert 'drawRelayBase + "/api/comfy/" + suffix' in source


# ══════════════════ 6. Réparation de workflow & front ═══════════════════

class TestWorkflowRepairAndFront:
    def test_dom_widget_is_not_a_legacy_residue(self):
        assert RW.is_legacy_widget_reference("aih_image_canvas_ui") is False
        assert "aih_image_canvas_ui" in RW.CURRENT_EXTENSION_WIDGETS
        assert RW.is_legacy_widget_reference("holaf_image_canvas_ui") is True
        # Le DOM widget de la node supprimée n'a AUCUN statut : hors de la
        # liste des widgets du pack (seuls les widgets préfixés ``holaf_`` sont
        # un jour signalés comme résidu — celui-ci n'en est plus un widget du tout).
        assert "aih_phone_canvas_ui" not in RW.CURRENT_EXTENSION_WIDGETS
        assert RW.is_legacy_widget_reference("holaf_phone_canvas_ui") is True

    def test_phone_canvas_node_is_gone(self):
        """La node AIHPhoneCanvas est SUPPRIMÉE (fusionnée, aucun alias)."""
        assert not (PACKAGE_DIR / "nodes" / "holaf_phone_canvas.py").exists()
        assert not (PACKAGE_DIR / "js" / "holaf_phone_canvas.js").exists()
        source = (PACKAGE_DIR / "nodes" / "holaf_image_canvas.py").read_text(encoding="utf-8")
        assert 'NODE_CLASS_MAPPINGS = {\n    "AIHImageCanvas": AIHImageCanvas,' in source
        assert "AIHPhoneCanvas" not in source

    def test_front_declares_the_same_widget_name(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        match = None
        for line in source.splitlines():
            if "DOM_WIDGET_NAME" in line and "=" in line and '"' in line:
                match = line.split('"')[1]
                break
        assert match == "aih_image_canvas_ui"
        assert not match.startswith("holaf_")

    def test_front_targets_the_python_key(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'const NODE_TYPES = ["AIHImageCanvas"]' in source
        assert 'const EXTENSION_NAME = "AIH.ImageCanvas"' in source

    def test_front_exposes_both_drawing_buttons(self):
        """Les DEUX boutons cohabitent dans le même panneau (node fusionnée)."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'smallButton("edit", true)' in source
        assert 'smallButton("draw", true)' in source
        assert 't("ic.editImage")' in source
        assert 't("pc.drawOnPhone")' in source
        # Un SEUL DOM widget pour la node : pas de second addDOMWidget.
        assert source.count("node.addDOMWidget(") == 1

    def test_front_has_no_second_source_of_the_formula(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        for forbidden in ("Math.sqrt", "1048576", "PIXELS_PER_MP", "MASTER_RESOLUTIONS",
                          "ASPECT_RATIOS", '"Random"', "'Random'"):
            assert forbidden not in source, f"{forbidden} ne doit pas apparaître dans le front"
        assert "/aih/node-image/size" in source

    def test_front_uses_the_vendored_qr_brick(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'from "./vendor/holaf/holaf-qrcode.js"' in source
        assert "HolafQrcode.render(" in source
        assert (PACKAGE_DIR / "js" / "vendor" / "holaf" / "holaf-qrcode.js").is_file()
        manifest = json.loads(
            (PACKAGE_DIR / "js" / "vendor" / "holaf" / "holaf-manifest.json").read_text(
                encoding="utf-8"))
        assert "qrcode" in manifest, "la brique QR doit être déclarée au manifeste vendoré"

    def test_front_polls_and_updates_the_widgets(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert "const POLL_MS = 2000" in source
        assert '"/aih/draw-session"' in source
        assert '"/aih/draw-session/"' in source
        assert 'widgetOf(node, "image_file")' in source
        assert 'widgetOf(node, "revision")' in source
        assert "refreshPreview(node)" in source
        assert "applySettings(node, data.settings)" in source

    def test_front_dom_widget_height_is_decoupled_from_node_size(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert "getMinHeight: () => MIN_DOM_HEIGHT" in source
        assert "getMaxHeight: () => MAX_DOM_HEIGHT" in source
        assert "domWidget.computeSize" not in source
        assert source.count("computeSize =") == 1
        assert "style.height = " not in source
        bornes = dict(re.findall(r"const (MIN_DOM_HEIGHT|MAX_DOM_HEIGHT) = (\d+);", source))
        assert set(bornes) == {"MIN_DOM_HEIGHT", "MAX_DOM_HEIGHT"}
        assert 0 < int(bornes["MIN_DOM_HEIGHT"]) < int(bornes["MAX_DOM_HEIGHT"])


if __name__ == "__main__":  # pragma: no cover
    sys.exit(pytest.main([__file__, "-v"]))

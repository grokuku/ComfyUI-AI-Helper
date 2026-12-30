# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Panneau « Dessiner sur le téléphone » de la node « AIH Image Canvas »
# (nodes/holaf_image_canvas.py + js/holaf_image_canvas.js) : le CÔTÉ SERVEUR du
# dessin smartphone (registre des sessions, page de dessin, routes, relais).
# La node AIHPhoneCanvas a été SUPPRIMÉE (fusionnée dans AIHImageCanvas) : ce
# fichier ne teste plus de node, seulement le service qui l'accompagne.
#
# Ce que ce fichier verrouille :
#   1. REGISTRE DE SESSIONS (aih/phone_draw.py) : jeton imprévisible, TTL borné,
#      usage unique, expiration paresseuse + grâce, borne de 64 entrées ;
#   2. ROUTES (/aih/draw-session, /aih/draw/{token}) : création, polling,
#      suppression, page HTML sous CSP, envoi multipart — nom IMPOSÉ par la
#      session, magie PNG, plafond d'octets, conversion à la cible, 2e envoi
#      = 410, session expirée = 410, jeton inconnu = 404 ;
#   3. RÉSOLUTION côté téléphone : la page expose les listes d'options de
#      ``node_image.resolution_input_specs()`` / ``ratio_options()`` (aucune
#      valeur recopiée) et la cible vient de ``node_image.target_size`` ;
#   4. RELAIS AI-Helper (aih/draw_relay.py) : enregistrement/retrait du jeton,
#      best-effort, logs sans jeton ni clé API ;
#   5. CONTRAT : aucun mot interdit de ``tests/test_no_password.py`` dans les
#      fichiers du dispositif, aucune garde d'auth ;
#   6. i18n : clés ``pc.*`` FR/EN à parité STRICTE (aih_strings.js) + libellés
#      de la page FR/EN à parité stricte, aucun emoji ;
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
            "phone_draw_page": importlib.import_module("aih.phone_draw_page"),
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
PAGE = None
aih_routes = None
DRAW_RELAY = None
DRAW_TUNNEL = None


@pytest.fixture(scope="module", autouse=True)
def _pack_modules():
    """Charge les modules du pack une seule fois (stubs retirés aussitôt)."""
    global NI, V2, PD, PAGE, aih_routes, DRAW_RELAY, DRAW_TUNNEL
    modules = _load_pack_modules()
    NI = modules["node_image"]
    aih_routes = modules["routes"]
    PD = modules["phone_draw"]
    PAGE = modules["phone_draw_page"]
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
        # Le téléphone OUVRE la page : la session passe « connected ».
        connected = PD.REGISTRY.mark_connected(record["token"])
        assert connected["state"] == PD.STATE_CONNECTED
        assert connected["remaining"] == 0, "plus aucun compte à rebours une fois connecté"
        # Des heures plus tard : TOUJOURS valable (aucune limite de temps d'usage).
        now[0] += 6 * 3600
        living = PD.REGISTRY.get(record["token"])
        assert living is not None and living["state"] == PD.STATE_CONNECTED
        # ... et l'envoi du dessin fonctionne toujours.
        assert PD.REGISTRY.mark_done(record["token"], 3, 64, 64) is not None

    def test_pending_session_expires_at_the_end_of_the_connection_window(self):
        now = [6000.0]
        PD.REGISTRY.clock = lambda: now[0]
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT, ttl=60)
        now[0] += 59
        assert PD.REGISTRY.get(record["token"])["state"] == PD.STATE_PENDING
        now[0] += 2
        assert PD.REGISTRY.get(record["token"])["state"] == PD.STATE_EXPIRED
        # Une session expirée ne peut plus être connectée ni consommée.
        assert PD.REGISTRY.mark_connected(record["token"]) is None
        assert PD.REGISTRY.mark_done(record["token"], 1, 64, 64) is None

    def test_mark_connected_is_idempotent(self):
        """Rechargement de la page : une session déjà connectée le reste."""
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        first = PD.REGISTRY.mark_connected(record["token"])
        second = PD.REGISTRY.mark_connected(record["token"])
        assert first["state"] == second["state"] == PD.STATE_CONNECTED
        # Une session consommée ne redevient pas connectée.
        PD.REGISTRY.mark_done(record["token"], 1, 64, 64)
        assert PD.REGISTRY.mark_connected(record["token"]) is None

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

    def test_single_use(self):
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        assert PD.REGISTRY.mark_done(record["token"], 5, 64, 64) is not None
        assert PD.REGISTRY.get(record["token"])["state"] == PD.STATE_DONE
        assert PD.REGISTRY.mark_done(record["token"], 6, 64, 64) is None, "usage unique"
        assert PD.REGISTRY.get(record["token"])["rev"] == 5

    def test_expired_session_cannot_be_consumed(self):
        now = [2000.0]
        PD.REGISTRY.clock = lambda: now[0]
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT, ttl=30)
        now[0] += 31
        assert PD.REGISTRY.mark_done(record["token"], 1, 64, 64) is None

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

    def test_mark_done_records_the_phone_resize_mode(self):
        """Le ``resize_mode`` employé SUR LE TÉLÉPHONE fait foi au « done »."""
        record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
        done = PD.REGISTRY.mark_done(
            record["token"], 5, 120, 90, settings=SETTINGS_DEFAULT, mode="crop"
        )
        assert done["mode"] == "crop"
        assert PD.REGISTRY.get(record["token"])["mode"] == "crop", (
            "la session consommée porte le mode réellement utilisé")
        # Sans mode fourni : celui de la session est conservé (aucun écrasement).
        second = PD.REGISTRY.create("img_b.png", 64, 64, "scale", SETTINGS_DEFAULT)
        assert PD.REGISTRY.mark_done(second["token"], 1, 64, 64)["mode"] == "scale"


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
    assert total == 5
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
    def test_group_registers_five_routes(self):
        routes = web.RouteTableDef()
        journal = []
        total = aih_routes._register_phone_draw_group(_Recorder(routes, journal))
        assert total == 5
        assert journal == [
            ("POST", "/aih/draw-session"),
            ("GET", "/aih/draw-session/{token}"),
            ("DELETE", "/aih/draw-session/{token}"),
            ("GET", "/aih/draw/{token}"),
            ("POST", "/aih/draw/{token}"),
        ]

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
                    "expires", "connect_by", "settings"):
            assert first[key] == second[key], f"la sonde ne doit pas modifier {key}"
        # La session reste intacte : la page de dessin s'ouvre encore.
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
        assert state_one == PD.STATE_DONE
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

    # ── La page de dessin ─────────────────────────────────────────────
    def test_page_is_served_with_hardened_headers(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            body = await response.text()
            return response.status, dict(response.headers), body, created

        status, headers, body, created = _run(phone_app, scenario)
        assert status == 200
        assert headers.get("Content-Type", "").startswith("text/html")
        assert headers.get("Cache-Control") == "no-store"
        assert headers.get("X-Robots-Tag") == "noindex"
        assert headers.get("Referrer-Policy") == "no-referrer"
        assert headers.get("X-Content-Type-Options") == "nosniff"
        csp = headers.get("Content-Security-Policy", "")
        for directive in ("default-src 'none'", "img-src data: blob:",
                          "style-src 'unsafe-inline'", "script-src 'unsafe-inline'",
                          "connect-src 'self'"):
            assert directive in csp, f"CSP incomplète : {directive} manquant ({csp})"
        assert created["token"] in body, "le jeton est injecté dans la page"

    def test_page_contains_the_drawing_tools(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"])
            return await response.text()

        body = _run(phone_app, scenario)
        for needle in ('id="canvas"', 'id="tool-pen"', 'id="tool-eraser"',
                       'id="stroke-color"', 'id="stroke-width"', 'id="bg-color"',
                       'id="bg-transparent"', 'id="import"', 'accept="image/*"',
                       'id="undo"', 'id="redo"', 'id="clear"', 'id="send"',
                       'id="retry"', "setPointerCapture", "pointerdown",
                       "destination-out", "toBlob"):
            assert needle in body, f"la page doit contenir {needle}"
        # Fond TRANSPARENT par défaut (checkbox cochée).
        assert re.search(r'id="bg-transparent"[^>]*checked', body)
        # Le quota d'octets du PNG est envoyé en multipart sous le champ "data".
        assert 'form.append("data"' in body

    def test_page_drawing_surface_is_visible_and_above_the_forms(self, phone_app):
        """BUG A — la zone de dessin est VISIBLE (papier clair) et en tête.

        Le calque EXPORTÉ garde sa transparence (l'alpha du PNG devient le MASK
        de la node), mais la SURFACE AFFICHÉE ne doit jamais être un canvas
        transparent sur un damier sombre dans une page sombre : l'utilisateur
        ne voit alors aucune zone où dessiner. Et le canvas doit précéder les
        deux sections pliables (Résolution / Outils), sinon il tombe sous la
        ligne de flottaison d'un téléphone.
        """
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"])
            return await response.text()

        body = _run(phone_app, scenario)
        # 1. La surface affichée est une feuille claire (jamais un damier sombre).
        assert re.search(r"canvas\{[^}]*background:#fff", body), \
            "le canvas doit porter un fond clair (surface visible)"
        assert "repeating-conic-gradient" not in body, "damier sombre retiré"
        # 2. Canvas et ligne d'état AVANT les sections pliables (au-dessus de la
        #    ligne de flottaison d'un téléphone).
        assert body.index('id="canvas"') < body.index('id="section-resolution"'), \
            "le canvas doit précéder la section Résolution"
        assert body.index('id="status"') < body.index('id="section-tools"'), \
            "la ligne d'état doit rester visible sous le canvas"
        # 3. Contrat MASK inchangé : fond TRANSPARENT toujours coché par défaut.
        assert re.search(r'id="bg-transparent"[^>]*checked', body)
        # 4. Les deux sections restent OUVERTES au départ (rien de replié).
        assert 'id="section-resolution"' in body and 'id="section-tools"' in body

    def test_opening_the_page_marks_the_session_connected(self, phone_app):
        """Deux phases : OUVRIR la page = connexion (la session n'expire plus)."""
        async def scenario(client):
            _response, created = await _create_session(client)
            before = await (await client.get("/aih/draw-session/" + created["token"])).json()
            page = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            body = await page.text()
            after = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return before, page.status, body, after

        before, status, body, after = _run(phone_app, scenario)
        assert before["state"] == PD.STATE_PENDING
        assert before["remaining"] > 0, "compte à rebours de connexion en attente"
        assert status == 200
        assert after["state"] == PD.STATE_CONNECTED, "la page ouverte = connexion faite"
        assert after["remaining"] == 0, "plus aucun compte à rebours une fois connecté"
        # La page sait qu'elle est connectée : elle n'affiche pas de compte à rebours.
        assert '"state":"connected"' in body
        assert "if (CONNECTED)" in body

    def test_unopened_session_expires_after_the_connection_window(self, phone_app,
                                                                  monkeypatch):
        """Sans ouverture de la page dans la fenêtre (2 min), le lien est mort."""
        monkeypatch.setenv(PD.ENV_TTL, "30")

        PD.REGISTRY.clock = time.time

        async def scenario(client):
            _response, created = await _create_session(client)
            assert created["ttl"] == 30, "fenêtre de connexion = AIH_PHONE_DRAW_TTL"
            PD.REGISTRY.clock = lambda: time.time() + 200
            response = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            state = await (await client.get("/aih/draw-session/" + created["token"])).json()
            return response.status, await response.text(), state

        try:
            status, body, state = _run(phone_app, scenario)
        finally:
            PD.REGISTRY.clock = time.time
        assert state["state"] == PD.STATE_EXPIRED
        assert status == 410
        assert PAGE.STRINGS["fr"]["page.expiredBody"] in body

    def test_connected_session_can_still_be_posted_hours_later(self, phone_app):
        """Session connectée : valable des heures, l'envoi aboutit toujours."""
        PD.REGISTRY.clock = time.time

        async def scenario(client):
            _response, created = await _create_session(client)
            await client.get("/aih/draw/" + created["token"] + "?l=fr")  # connexion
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
        assert state["state"] == PD.STATE_DONE

    def test_page_csp_allows_its_own_inline_script(self, phone_app):
        """BUG 1 — la CSP servie AVEC la page autorise son script inline.

        Une CSP stricte sans ``'unsafe-inline'`` sur ``script-src``/``style-src``
        donnerait une page VIDE (fond blanc, texte clair, canvas mort) dans la
        WebView du téléphone : ce contrat est donc verrouillé ici, des deux
        côtés (le relais relaie cette CSP, cf. tests AI-Helper
        ``test_comfy_relay.py::test_get_relaie_la_page_et_ses_entetes``).
        """
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            return dict(response.headers), await response.text()

        headers, body = _run(phone_app, scenario)
        csp = headers.get("Content-Security-Policy", "")
        assert "script-src 'unsafe-inline'" in csp, f"script inline bloqué par la CSP ({csp})"
        assert "style-src 'unsafe-inline'" in csp, f"styles inline bloqués par la CSP ({csp})"
        # La page est AUTONOME : aucun script externe, tout est inline.
        assert "<script>" in body
        assert "<script src" not in body
        # ... et le script inline est bien celui qui câble le dessin.
        assert "pointerdown" in body and "toBlob" in body

    def test_page_options_come_from_node_image(self, phone_app):
        """MUTANT : un formulaire de ratio recopié en dur doit rougir."""
        async def scenario(client):
            settings = dict(SETTINGS_DEFAULT)
            settings.update({"model_type": "Megapixels", "aspect_ratio": "9:16",
                             "multiple_of": 32, "orientation": True})
            _response, created = await _create_session(client, settings=settings)
            response = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            return await response.text(), created

        body, created = _run(phone_app, scenario)
        specs = NI.resolution_input_specs()
        expected_model = [str(v) for v in specs["model_type"][0]]
        assert expected_model == [str(v) for v in
                                  V2.HolafResolutionPresetV2.INPUT_TYPES()["required"]
                                  ["model_type"][0]]
        model_select = body.split('id="model_type">', 1)[1].split("</select>", 1)[0]
        assert [m for m in re.findall(r'value="([^"]+)"', model_select)] == expected_model
        aspect_select = body.split('id="aspect_ratio">', 1)[1].split("</select>", 1)[0]
        assert re.findall(r'value="([^"]+)"', aspect_select) == list(NI.ratio_options())
        multiple_select = body.split('id="multiple_of">', 1)[1].split("</select>", 1)[0]
        assert re.findall(r'value="([^"]+)"', multiple_select) == [
            str(v) for v in specs["multiple_of"][0]]
        # Les valeurs courantes de la session sont sélectionnées.
        assert re.search(r'<option value="9:16" selected>', aspect_select)
        assert re.search(r'id="orientation"[^>]*checked', body)
        # La cible affichée est celle de target_size (source unique).
        width, height = NI.target_size(**created["settings"])
        assert f"{width}×{height}" in body

    def test_page_offers_the_node_resize_mode(self, phone_app):
        """Section Résolution : Crop / Scale / Letterbox (mêmes valeurs/libellés que la node)."""
        async def scenario(client):
            _response, created = await _create_session(client, mode="crop")
            response = await client.get("/aih/draw/" + created["token"] + "?l=fr")
            return await response.text()

        body = _run(phone_app, scenario)
        select = body.split('id="resize_mode">', 1)[1].split("</select>", 1)[0]
        assert re.findall(r'value="([^"]+)"', select) == list(NI.RESIZE_MODES)
        assert re.findall(r'<option value="([^"]+)"[^>]*>([^<]+)</option>', select) == [
            ("letterbox", "Letterbox"), ("crop", "Crop"), ("scale", "Scale")], (
            "libellés de la node (Letterbox / Crop / Scale), sans parenthèses")
        assert re.search(r'<option value="crop" selected>', select), (
            "la valeur courante de la node est présélectionnée")
        # Le mode part avec le dessin (aucun envoi avant le POST final).
        assert 'form.append(name, settings[name])' in body
        assert "resize_mode: control(\"resize_mode\").value" in body

    def test_page_source_hardcodes_no_ratio_list(self):
        source = (PACKAGE_DIR / "aih" / "phone_draw_page.py").read_text(encoding="utf-8")
        for forbidden in ('"9:16"', '"4:5"', "[8, 16, 32, 64]", "1048576",
                          "MASTER_RESOLUTIONS"):
            assert forbidden not in source, f"{forbidden} recopié en dur dans la page"

    def test_every_script_id_exists_in_the_page(self, phone_app):
        """Chaque élément piloté par le script existe (aucun bouton mort)."""
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"])
            return await response.text()

        body = _run(phone_app, scenario)
        ids = set(re.findall(r'id="([^"]+)"', body))
        used = set(re.findall(r'byId\("([^"]+)"\)', body))
        used |= set(re.findall(r'control\("([^"]+)"\)', body))
        assert used, "le script doit piloter des éléments par id"
        assert used <= ids, f"ids absents du HTML : {sorted(used - ids)}"
        # Chaque outil a un gestionnaire d'événement (bouton câblé).
        for control in ('byId("tool-pen").addEventListener',
                        'byId("tool-eraser").addEventListener',
                        'byId("undo").addEventListener',
                        'byId("redo").addEventListener',
                        'byId("clear").addEventListener',
                        'byId("send").addEventListener',
                        'byId("retry").addEventListener',
                        'byId("import").addEventListener'):
            assert control in body, f"gestionnaire manquant : {control}"
        # Les 6 réglages de résolution sont relus par le script (envoi + /size).
        for name in ("model_type", "use_hd", "megapixels", "multiple_of",
                     "aspect_ratio", "orientation"):
            assert name in body

    def test_page_script_runs_in_jsdom(self, tmp_path):
        """Exécute le SCRIPT RÉEL de la page (harnais jsdom hors pack).

        Le HTML est construit par Python : un harnais Node (jsdom + canvas
        simulé) reçoit les pages rendues et vérifie le CÂBLAGE RÉEL des
        outils (pinceau, gomme, couleur, épaisseur, fond, palette, import,
        annuler/rétablir, résolution, envoi, page expirée).

        SKIP explicite si ``node`` ou ``jsdom`` manque (comme la suite JS).
        """
        node = shutil.which("node")
        if not node:
            pytest.skip("node absent : le script de la page n'est pas exécuté")
        session = {"token": "jeton-page-test", "width": 100, "height": 50,
                   "remaining": 300, "settings": SETTINGS_DEFAULT}
        draw_page = tmp_path / "page.html"
        draw_page.write_text(PAGE.render_draw_page(session, "fr"), encoding="utf-8")
        expired_session = dict(session, remaining=0)
        expired_page = tmp_path / "expiree.html"
        expired_page.write_text(PAGE.render_draw_page(expired_session, "fr"), encoding="utf-8")
        # Page CONNECTÉE (le téléphone a ouvert la page) : plus de compte à rebours.
        connected_session = dict(session, state=PD.STATE_CONNECTED, remaining=0)
        connected_page = tmp_path / "connectee.html"
        connected_page.write_text(
            PAGE.render_draw_page(connected_session, "fr"), encoding="utf-8")
        harness = PACKAGE_DIR / "js" / "test_helpers" / "phone_draw_page_runtime.mjs"
        proc = subprocess.run(
            [node, str(harness), str(draw_page), str(expired_page), str(connected_page)],
            cwd=str(PACKAGE_DIR / "js"),
            capture_output=True, text=True, timeout=180,
        )
        if proc.returncode == 2:
            pytest.skip("jsdom absent : le script de la page n'est pas exécuté")
        assert proc.returncode == 0, (
            "le script de la page a échoué :\n" + (proc.stdout or "")[-3000:]
            + (proc.stderr or "")[-1500:]
        )
        assert "/aih/node-image/size" in (proc.stdout or ""), (
            "la cible doit être demandée à /aih/node-image/size (page servie par le pack)")

    def test_page_script_runs_behind_the_ai_helper_relay(self, tmp_path):
        """MÊME page, servie cette fois par le relais AI-Helper.

        Derrière le relais, la page est à ``/api/comfy/draw/<jeton>`` : son
        envoi doit viser CE chemin (pas ``/aih/draw/<jeton>``, qui n'existe
        pas côté AI-Helper) et la résolution cible
        ``/api/comfy/draw/<jeton>/node-image/size`` (le jeton reste dans le
        chemin). Le harnais est paramétré par ``AIH_DRAW_PAGE_BASE`` : le
        script de la page est le MÊME.
        """
        node = shutil.which("node")
        if not node:
            pytest.skip("node absent : le script de la page n'est pas exécuté")
        session = {"token": "jeton-relais-test", "width": 100, "height": 50,
                   "remaining": 300, "settings": SETTINGS_DEFAULT}
        draw_page = tmp_path / "page.html"
        draw_page.write_text(PAGE.render_draw_page(session, "fr"), encoding="utf-8")
        harness = PACKAGE_DIR / "js" / "test_helpers" / "phone_draw_page_runtime.mjs"
        env = dict(os.environ, AIH_DRAW_PAGE_BASE="http://localhost/api/comfy/draw/")
        proc = subprocess.run(
            [node, str(harness), str(draw_page)],
            cwd=str(PACKAGE_DIR / "js"),
            capture_output=True, text=True, timeout=180, env=env,
        )
        if proc.returncode == 2:
            pytest.skip("jsdom absent : le script de la page n'est pas exécuté")
        assert proc.returncode == 0, (
            "la page ne fonctionne pas derrière le relais :\n"
            + (proc.stdout or "")[-3000:] + (proc.stderr or "")[-1500:]
        )
        assert "/api/comfy/draw/" in proc.stdout
        assert "/api/comfy/draw/jeton-relais-test/node-image/size" in (proc.stdout or ""), (
            "la résolution doit viser la sous-route PAR JETON derrière le relais")

    def test_page_script_stays_readable_by_old_android_webviews(self):
        """Le script inline reste du JS que lit une WebView Android ancienne.

        minSdk 24 → la WebView d'un téléphone non mis à jour est un vieux
        Chromium : `?.`, `??`, `.at(`, `replaceAll`, `structuredClone`,
        `Object.hasOwn`, les champs de classe, `async`/`await` ou une balise
        `type="module"` y sont soit une ERREUR DE SYNTAXE (le script entier ne
        s'exécute pas), soit une API absente. Le script est donc verrouillé en
        ES5 : toute introduction de ces motifs casse ce test.
        """
        script = PAGE._SCRIPT
        # Retire les COMMENTAIRES (les seuls accents graves du fichier sont dans
        # des commentaires) avant de chercher les motifs.
        code_lines = []
        in_block = False
        for line in script.splitlines():
            stripped = line.strip()
            if in_block:
                if "*/" in stripped:
                    in_block = False
                continue
            if stripped.startswith("/*"):
                in_block = "*/" not in stripped
                continue
            if stripped.startswith("//"):
                continue
            code_lines.append(line)
        code = "\n".join(code_lines)
        for pattern, why in (
            ("?.", "optional chaining (?.)"),
            ("??", "nullish coalescing (??)"),
            (".at(", "Array.prototype.at"),
            ("replaceAll", "String.prototype.replaceAll"),
            ("structuredClone", "structuredClone"),
            ("Object.hasOwn", "Object.hasOwn"),
            ("=>", "fonction fléchée"),
            ("`", "gabarit de chaîne (template literal)"),
            ("const ", "const"),
            ("let ", "let"),
            ("async ", "async"),
            ("await ", "await"),
            ("...", "étalement (...)"),
        ):
            assert pattern not in code, (
                f"motif JS trop récent pour la WebView du téléphone : {why}"
            )

    def test_page_inline_scripts_are_classic_scripts(self, phone_app):
        """Ni `type="module"` ni attribut exotique : scripts CLASSIQUES inline."""
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"])
            return await response.text()

        body = _run(phone_app, scenario)
        tags = re.findall(r"<script[^>]*>", body)
        assert len(tags) == 2, f"deux scripts inline attendus, vu : {tags}"
        for tag in tags:
            assert "type=" not in tag, f"attribut type interdit (module) : {tag}"
            assert "src=" not in tag, f"aucun script externe (CSP 'self' absente) : {tag}"
            assert "nonce" not in tag, f"aucun nonce (CSP sans nonce) : {tag}"

    def test_page_content_is_visible_without_javascript(self, phone_app):
        """La page n'est JAMAIS vide si le JS ne s'exécute pas (ou plante).

        Tout ce qui porte l'écran (titre, barre d'outils, canvas, ligne d'état,
        les deux sections) est du HTML STATIQUE, présent AVANT le premier
        `<script>`. Seuls `#import` (input file caché) et `fieldset.collapsed`
        (repli demandé par l'utilisateur) sont masqués en CSS, et le seul
        attribut `hidden` du document est sur le bouton « Réessayer ».
        """
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"])
            return await response.text()

        body = _run(phone_app, scenario)
        markup = body.split("<script", 1)[0]
        for needle in ('id="hint"', 'id="canvas"', 'id="status"',
                       'id="tool-pen"', 'id="send"',
                       'id="section-resolution"', 'id="section-tools"'):
            assert needle in markup, (
                f"{needle} doit exister dans le HTML, avant tout script"
            )
        # Le seul élément masqué au départ est le bouton « Réessayer ».
        hidden_ids = re.findall(r'id="([a-z-]+)"[^>]*\bhidden\b', markup)
        assert hidden_ids == ["retry"], f"éléments cachés au départ : {hidden_ids}"
        # En CSS, `display:none` ne vise que l'input file et les sections
        # repliées À LA DEMANDE — jamais un bloc de contenu affiché au départ.
        css_none = re.findall(r"([^{}]+)\{[^}]*display\s*:\s*none", body)
        assert sorted(sel.strip() for sel in css_none) == ["#import", "fieldset.collapsed"], (
            f"règle display:none inattendue : {css_none}"
        )
        for opaque in ("visibility:hidden", "visibility: hidden", "opacity:0",
                       "opacity: 0"):
            assert opaque not in body, f"contenu masqué par {opaque} : {body.count(opaque)}"

    def test_page_paths_are_relative_to_the_serving_route(self):
        """Aucun chemin ABSOLU en dur dans le script de la page."""
        script = PAGE._SCRIPT
        # L'envoi vise le chemin de la PAGE (même route, méthode POST) et la
        # résolution cible le préfixe du groupe qui la sert : la même page
        # marche donc servie par le pack (/aih/) comme par le relais
        # (/api/comfy/).
        assert 'fetch(UPLOAD_URL,' in script
        assert 'fetch(SIZE_URL + params.toString(),' in script
        assert 'var SIZE_URL' in script
        assert 'window.location' in script
        assert 'fetch("/aih/draw/' not in script
        assert 'fetch("/aih/node-image/size' not in script
        # La base relayée porte le JETON dans le chemin de la sous-route.
        assert 'PAGE_PATH + "/node-image/size?"' in script
        assert 'ROUTE_BASE + "node-image/size?"' in script

    def test_page_is_in_english_with_l_en(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            response = await client.get("/aih/draw/" + created["token"] + "?l=en")
            return await response.text()

        body = _run(phone_app, scenario)
        assert 'lang="en"' in body
        assert PAGE.STRINGS["en"]["page.heading"] in body

    def test_page_unknown_token_is_404_html(self, phone_app):
        async def scenario(client):
            response = await client.get("/aih/draw/inconnu")
            return response.status, dict(response.headers), await response.text()

        status, headers, body = _run(phone_app, scenario)
        assert status == 404
        assert headers.get("Content-Type", "").startswith("text/html")
        assert headers.get("Content-Security-Policy") == PAGE.PAGE_CSP
        assert PAGE.STRINGS["fr"]["page.invalid"] in body

    def test_page_expired_token_is_410_html(self, phone_app):
        now = [9000.0]
        PD.REGISTRY.clock = lambda: now[0]

        async def scenario(client):
            _response, created = await _create_session(client)
            now[0] += PD.ttl_seconds() + 1
            response = await client.get("/aih/draw/" + created["token"])
            return response.status, await response.text()

        status, body = _run(phone_app, scenario)
        assert status == 410
        assert PAGE.STRINGS["fr"]["page.expiredBody"] in body

    def test_page_used_token_is_410_html(self, phone_app):
        async def scenario(client):
            _response, created = await _create_session(client)
            await _post_draw(client, created["token"], _png_bytes(32, 32))
            response = await client.get("/aih/draw/" + created["token"])
            return response.status, await response.text()

        status, body = _run(phone_app, scenario)
        assert status == 410
        assert PAGE.STRINGS["fr"]["page.usedBody"] in body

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
        assert state == PD.STATE_DONE
        assert settings["aspect_ratio"] == "1:1"
        assert settings["megapixels"] == 0.25

    def test_post_second_time_is_410(self, phone_app):
        """MUTANT : un jeton réutilisable (2e envoi accepté) doit rougir."""
        async def scenario(client):
            _response, created = await _create_session(client)
            first = await _post_draw(client, created["token"], _png_bytes(32, 32, (1, 2, 3)))
            second = await _post_draw(client, created["token"], _png_bytes(32, 32, (9, 9, 9)))
            return (first.status, second.status, await second.json(),
                    _decode(Path(NI.path_for("img_dessin.png")).read_bytes()))

        first, second, body, stored = _run(phone_app, scenario)
        width, height = NI.target_size(**SETTINGS_DEFAULT)
        assert first == 200
        assert second == 410
        assert body["state"] == PD.STATE_DONE
        assert stored.getpixel((width // 2, height // 2)) == (1, 2, 3), (
            "le 2e envoi ne doit RIEN écraser")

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
        assert session["state"] == PD.STATE_DONE
        assert session["mode"] == "crop", "le mode du téléphone remonte dans la session"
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
                                        "pack_id": DRAW_RELAY.pack_id()}
        # La session n'a plus de limite de temps d'usage : l'échéance envoyée au
        # relais est LONGUE (l'enregistrement doit donc accepter des heures).
        assert created["expires"] - PD.REGISTRY.clock() >= 3600, (
            "le relais doit être enregistré avec une échéance longue (session sans limite)"
        )
        # Le reste du contrat de réponse est inchangé.
        for key in ("token", "ttl", "expires", "name", "width", "height", "mode",
                    "settings"):
            assert key in created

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
            page = await client.get("/aih/draw/" + created["token"])
            return response.status, created, page.status

        code, created, page_status = _run(phone_app, scenario)
        assert code == 200
        assert created["relay_registered"] is False
        assert created["relay_error"]["code"] == "relay_unreachable"
        assert created["relay_error"]["status"] == 0
        assert page_status == 200, "la page de dessin reste servie par le pack"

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
    "aih/phone_draw_page.py",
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
    "pc.expiredShort", "pc.expired", "pc.sessionGone", "pc.saved",
    "pc.copyLink", "pc.linkCopied", "pc.copyFailed", "pc.cancelSession",
    "pc.sessionCancelled", "pc.pollError", "pc.phoneConnected",
    "pc.localLinkRefused", "pc.localLinkNoRelay",
    "pc.localLinkNoApiKey", "pc.localLinkNoServer", "pc.localLinkNotConfigured",
    "pc.localLinkUnauthorized", "pc.localLinkUnreachable", "pc.localLinkRelayError",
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

    def test_page_strings_have_fr_en_parity(self):
        fr = PAGE.STRINGS["fr"]
        en = PAGE.STRINGS["en"]
        assert set(fr) == set(en), "parité stricte des clés de la page"
        for key in fr:
            assert fr[key] and en[key], f"libellé vide pour {key}"
            assert not EMOJI.search(fr[key]), f"emoji en FR pour {key}"
            assert not EMOJI.search(en[key]), f"emoji en EN pour {key}"
            placeholders = lambda text: sorted(re.findall(r"\{[a-z]+\}", text))
            assert placeholders(fr[key]) == placeholders(en[key]), (
                f"placeholders divergents ({key})")
        assert fr["page.send"] != en["page.send"], "vraie traduction attendue"

    def test_page_renders_no_emoji(self):
        session = {"token": "jeton-test", "width": 64, "height": 48,
                   "remaining": 120, "settings": SETTINGS_DEFAULT}
        for lang in PAGE.LANGS:
            html_body = PAGE.render_draw_page(session, lang)
            assert not EMOJI.search(html_body), f"emoji dans la page ({lang})"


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

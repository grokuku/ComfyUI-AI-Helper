# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# LOT 2 du TUNNEL INVERSE du dessin (``aih/draw_tunnel.py``) : quand une
# session de dessin est active, le pack ouvre un LONG-POLL SORTANT vers
# AI-Helper, exécute LOCALEMENT les requêtes que le relais lui confie et
# renvoie les réponses. Le dessin fonctionne alors même quand AI-Helper ne peut
# pas joindre le ComfyUI (NAT).
#
# Ce que ce fichier verrouille :
#   1. LISTE BLANCHE STRICTE : tout chemin hors ``WHITELIST`` est refusé avec
#      ``error="denied"`` (jamais un proxy générique) ; aucun en-tête arbitraire
#      (Content-Type seul) ; query bornée aux clés de la route ; corps borné ;
#   2. EXÉCUTION LOCALE : une frame ``GET /aih/draw/<jeton>`` est jouée sur la
#      BOUCLE LOCALE du pack (jamais sur un hôte tiers) ;
#   3. BOUCLE PERMANENTE : 204 → re-poll, 401 → arrêt, 5xx → repli progressif,
#      1 seul poll à la fois ; le tunnel démarre SANS session de dessin (chargement
#      du pack ou réveil) et la fin d'une session ne l'arrête PLUS ;
#   4. AUCUN SECRET dans les logs ;
#   5. ``aih/draw_relay.py`` : le corps de ``POST /comfy/draw-links`` porte
#      ``tunnel: true`` + ``pack_id`` (stable, persisté) et AUCUN ``lan_bases``.
#
# Usage : pytest tests/test_draw_tunnel.py

import asyncio
import base64
import json
import logging
import os
import struct
import sys
import time
import types
import zlib
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

pytest.importorskip("aiohttp")
from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import holaf_user_paths  # noqa: E402
from aih import credentials as CREDS  # noqa: E402
from aih import draw_relay as DR  # noqa: E402
from aih import draw_tunnel as DT  # noqa: E402
from aih import phone_draw as PD  # noqa: E402

#: Jeton de session réaliste (``secrets.token_urlsafe(16)`` = 22 caractères).
TOKEN = "abcdefghijklmnopqrstuv"

SETTINGS_DEFAULT = {
    "model_type": "SDXL",
    "use_hd": False,
    "megapixels": 2.5,
    "multiple_of": 16,
    "aspect_ratio": "3:4",
    "orientation": False,
}


# ── Isolation : rien n'est écrit dans le pack ────────────────────────────


@pytest.fixture()
def user_root(tmp_path, monkeypatch):
    """Racine utilisateur ISOLÉE (AIH_USER_ROOT) — aucun fichier dans le pack."""
    monkeypatch.setenv("AIH_USER_ROOT", str(tmp_path))
    monkeypatch.delenv("AIH_SKIP_USER_MIGRATION", raising=False)
    monkeypatch.setattr(holaf_user_paths, "PACK_ROOT", str(tmp_path / "pack"))
    _reset_credentials()
    DR._PACK_ID_CACHE.clear()
    try:
        yield tmp_path
    finally:
        _reset_credentials()
        DR._PACK_ID_CACHE.clear()


def _reset_credentials():
    CREDS._CREDENTIALS_PATH = None
    CREDS.invalidate_cache()


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    """Registre vide, aucun serveur local par défaut, tunnel du process à l'arrêt."""
    PD.reset()
    # Hors runtime ComfyUI il n'y a AUCUN serveur local : ``loopback_base`` rend
    # "" et la boucle ne démarre pas (les tests qui en ont besoin la pilotent).
    monkeypatch.setattr(DT, "loopback_base", lambda: "")
    yield
    PD.reset()
    assert DT.TUNNEL.is_running() is False, "le tunnel du process ne doit pas rester vivant"


def _write_credentials(server_url="", api_key="clef-test"):
    """Écrit ``credentials.json`` dans la racine utilisateur ISOLÉE."""
    path = holaf_user_paths.p_credentials()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump({"api_key": api_key, "server_url": server_url}, handle)
    _reset_credentials()
    return path


def _frame(method="GET", path=None, query=None, headers=None, body=None,
           deadline_ms=None, frame_id="11111111-2222-3333-4444-555555555555", v=1):
    """Construit une frame de requête telle qu'AI-Helper l'enverrait.

    Chemin par défaut : ``GET /aih/draw/<jeton>/image`` (l'image courante de la
    session, l'appel de l'app native) ou ``POST /aih/draw/<jeton>`` (l'envoi).
    Le pack ne sert AUCUNE page web de dessin.
    """
    if path is None:
        path = ("/aih/draw/" + TOKEN + "/image" if str(method).upper() == "GET"
                else "/aih/draw/" + TOKEN)
    frame = {"v": v, "id": frame_id, "method": method, "path": path}
    if query is not None:
        frame["query"] = query
    if headers is not None:
        frame["headers"] = headers
    frame["body_b64"] = None if body is None else base64.b64encode(body).decode("ascii")
    if deadline_ms is not None:
        frame["deadline_ms"] = deadline_ms
    return frame


async def _wait_for(predicate, timeout=4.0, interval=0.02):
    """Attend qu'un prédicat devienne vrai (petites boucles de scrutation)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        await asyncio.sleep(interval)
    return False


# ══════════════════ 1. Liste blanche (aucun proxy générique) ════════════


class TestWhitelist:
    def test_the_session_image_and_the_connect_call_are_allowed(self):
        image = DT.check_frame(_frame("GET", query={}))
        assert image.error is None
        assert image.request["path"] == "/aih/draw/" + TOKEN + "/image"
        assert image.request["query"] == {}
        connect = DT.check_frame(
            _frame("POST", path="/aih/draw/" + TOKEN + "/connect", query={}))
        assert connect.error is None
        assert connect.request["path"] == "/aih/draw/" + TOKEN + "/connect"

    def test_every_whitelisted_route_is_accepted(self):
        cases = (
            ("POST", "/aih/draw/" + TOKEN, {}),
            ("POST", "/aih/draw/" + TOKEN + "/connect", {}),
            ("GET", "/aih/draw/" + TOKEN + "/image", {}),
            ("GET", "/aih/node-image/size", {name: "" for name in DT.SIZE_PARAMS}),
            ("GET", "/aih/monitor", {}),
            ("GET", "/aih/monitor/preview", {}),
            ("GET", "/aih/draw-session/" + TOKEN, {}),
        )
        for method, path, query in cases:
            verdict = DT.check_frame(_frame(method, path=path, query=query))
            assert verdict.error is None, f"{method} {path} doit être accepté"

    @pytest.mark.parametrize("path", [
        "/aih/blobby/exec",                       # shell du Blobby
        "/aih/blobby/state",
        "/aih/mcp/call",                          # passerelle MCP
        "/aih/credentials",                      # secrets
        "/aih/credentials/save",
        "/aih/local/push",                        # sync/miroir
        "/aih/update/install",                    # mise à jour du pack
        "/aih/node-image/img_a.png",              # lecture d'image hors liste
        "/aih/draw/",                             # jeton vide
        "/aih/draw/abc",                          # jeton trop court
        "/aih/draw/" + "a" * 23,                  # jeton trop long
        "/aih/draw/" + TOKEN + "/extra",          # sous-chemin hors liste
        "/aih/draw/" + TOKEN + "/image/x",        # sous-chemin de l'image
        "/aih/draw/" + TOKEN + "/connect",        # connect en GET : interdit
        "/aih/draw-session",                      # création de session à distance
        "/aih/draw-session/" + TOKEN + "/x",
        "/comfy/queue",                           # proxy générique
        "/prompt",
        "/",
        "/aih/blobby/../credentials",
        "/aih/draw/" + TOKEN + "?l=fr",
    ])
    def test_everything_else_is_denied(self, path):
        verdict = DT.check_frame(_frame("GET", path=path, query={}))
        assert verdict.error == DT.ERROR_DENIED
        assert verdict.request is None

    def test_unknown_method_is_denied(self):
        for method in ("DELETE", "PUT", "PATCH", "HEAD", ""):
            verdict = DT.check_frame(_frame(method, query={}))
            assert verdict.error == DT.ERROR_DENIED

    def test_only_the_whitelisted_query_keys_pass(self):
        # Aucune query sur l'image de la session ni sur l'envoi (y compris ``l``,
        # qui n'est lu par AUCUNE route du pack : il ne sert qu'à l'app).
        assert DT.check_frame(_frame("GET", query={"l": "de"})).error == DT.ERROR_DENIED
        assert DT.check_frame(_frame("GET", query={"x": "1"})).error == DT.ERROR_DENIED
        assert DT.check_frame(_frame("POST", query={"l": "fr"})).error == DT.ERROR_DENIED
        # Clé inconnue sur /aih/node-image/size.
        assert DT.check_frame(
            _frame("GET", path="/aih/node-image/size",
                   query={"w": "1024"})).error == DT.ERROR_DENIED
        # Aucune query sur la sonde ni sur le monitoring.
        assert DT.check_frame(
            _frame("GET", path="/aih/draw-session/" + TOKEN,
                   query={"l": "fr"})).error == DT.ERROR_DENIED
        assert DT.check_frame(
            _frame("GET", path="/aih/monitor", query={"x": "1"})).error == DT.ERROR_DENIED

    def test_only_content_type_is_accepted_as_a_header(self):
        allowed = DT.check_frame(_frame("POST", headers={
            "Content-Type": "multipart/form-data; boundary=abc"}))
        assert allowed.error is None
        assert allowed.request["headers"] == {
            "Content-Type": "multipart/form-data; boundary=abc"}
        for headers in (
            {"Authorization": "Bearer autre"},
            {"Cookie": "session=1"},
            {"Content-Type": "multipart/form-data", "Authorization": "Bearer x"},
            {"X-Forwarded-For": "1.2.3.4"},
            {"Content-Type": "multipart/form-data\r\nX: y"},
        ):
            verdict = DT.check_frame(_frame("POST", headers=headers))
            assert verdict.error == DT.ERROR_DENIED, f"en-tête refusé attendu : {headers}"

    def test_a_frame_of_another_version_or_without_id_is_denied(self):
        assert DT.check_frame(_frame(v=2)).error == DT.ERROR_DENIED
        assert DT.check_frame(_frame(frame_id="x")).error == DT.ERROR_DENIED
        assert DT.check_frame(_frame(frame_id=None)).error == DT.ERROR_DENIED
        assert DT.check_frame("pas une frame").error == DT.ERROR_DENIED
        assert DT.check_frame(None).error == DT.ERROR_DENIED

    def test_a_get_cannot_carry_a_body(self):
        verdict = DT.check_frame(_frame("GET", body=b"ping"))
        assert verdict.error == DT.ERROR_DENIED

    def test_a_post_body_is_decoded_and_bounded(self, monkeypatch):
        # Une seule borne, exprimée en OCTETS DÉCODÉS (12 Mio binaires) : le
        # garde-fou base64 (16 Mio) en est DÉDUIT — une seule valeur à aligner
        # avec AI-Helper.
        assert DT.MAX_REQUEST_BYTES == 12 * 1024 * 1024
        assert DT.MAX_BODY_B64_CHARS == 16 * 1024 * 1024
        verdict = DT.check_frame(_frame("POST", body=b"PNG?"))
        assert verdict.error is None
        assert verdict.request["body"] == b"PNG?"
        # Borne abaissée pour le test.
        monkeypatch.setattr(DT, "MAX_REQUEST_BYTES", 16)
        verdict = DT.check_frame(_frame("POST", body=b"x" * 64))
        assert verdict.error == DT.ERROR_TOO_LARGE
        # Base64 illisible : refus (jamais une exception).
        broken = _frame("POST")
        broken["body_b64"] = "!!!!"
        assert DT.check_frame(broken).error == DT.ERROR_DENIED

    def test_the_deadline_is_clamped(self):
        assert DT.check_frame(_frame(deadline_ms=5)).request["deadline_ms"] == DT.MIN_DEADLINE_MS
        assert (DT.check_frame(_frame(deadline_ms=10 ** 9)).request["deadline_ms"]
                == DT.MAX_DEADLINE_MS)
        assert (DT.check_frame(_frame()).request["deadline_ms"]
                == DT.DEFAULT_DEADLINE_MS)
        assert (DT.check_frame(_frame(deadline_ms="n'importe quoi")).request["deadline_ms"]
                == DT.DEFAULT_DEADLINE_MS)

    def test_the_whitelist_never_names_a_forbidden_group(self):
        """Garde-fou de lecture : les groupes sensibles ne sont PAS dans la liste."""
        patterns = " ".join(entry[1].pattern for entry in DT.WHITELIST)
        for forbidden in ("blobby", "mcp", "credentials", "local", "update"):
            assert forbidden not in patterns


# ══════════════════ 2. Exécution locale d'une frame ═════════════════════


def _pack_app(calls, huge=False, slow=False):
    """Serveur « local » du pack : ses routes JSON/PNG + de quoi tout observer.

    ``huge``/``slow`` font répondre ``/aih/monitor`` par 4 Kio et
    ``/aih/monitor/preview`` après 1,5 s (chemins autorisés par la liste blanche).
    """
    app = web.Application()

    async def draw_image(request):
        calls.append({"method": request.method, "path": request.path,
                      "query": dict(request.query),
                      "auth": request.headers.get("Authorization"),
                      "cookie": request.headers.get("Cookie"),
                      "content_type": request.headers.get("Content-Type")})
        return web.Response(body=b"PNGDATA", content_type="image/png",
                            headers={"Cache-Control": "no-store", "X-Secret": "nope"})

    async def draw_connect(request):
        calls.append({"method": request.method, "path": request.path,
                      "query": dict(request.query),
                      "auth": request.headers.get("Authorization"),
                      "cookie": request.headers.get("Cookie"),
                      "content_type": request.headers.get("Content-Type")})
        return web.json_response({"state": "connected"})

    async def draw_post(request):
        body = await request.read()
        calls.append({"method": request.method, "path": request.path,
                      "query": dict(request.query),
                      "content_type": request.headers.get("Content-Type"),
                      "length": len(body)})
        return web.json_response({"name": "img_a.png", "rev": 3})

    async def size(request):
        calls.append({"method": request.method, "path": request.path,
                      "query": dict(request.query)})
        return web.json_response({"width": 1024, "height": 1024})

    async def monitor(request):
        if huge:
            return web.Response(body=b"x" * 4096, content_type="application/json")
        return web.json_response({"queue": 0})

    async def monitor_preview(request):
        if slow:
            await asyncio.sleep(1.5)
        return web.Response(body=b"jpeg", content_type="image/jpeg")

    async def probe(request):
        calls.append({"method": request.method, "path": request.path})
        return web.json_response({"state": "pending"})

    app.router.add_get("/aih/draw/{token}/image", draw_image)
    app.router.add_post("/aih/draw/{token}/connect", draw_connect)
    app.router.add_post("/aih/draw/{token}", draw_post)
    app.router.add_get("/aih/node-image/size", size)
    app.router.add_get("/aih/monitor", monitor)
    app.router.add_get("/aih/monitor/preview", monitor_preview)
    app.router.add_get("/aih/draw-session/{token}", probe)
    return app


class TestExecuteFrame:
    def test_a_get_draw_image_frame_runs_on_the_loopback(self):
        calls = []

        async def scenario():
            client = TestClient(TestServer(_pack_app(calls)))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                frame = _frame("GET", query={})
                return await DT.execute_frame(frame, base)
            finally:
                await client.close()

        result = asyncio.run(scenario())
        assert calls == [{"method": "GET", "path": "/aih/draw/" + TOKEN + "/image",
                          "query": {}, "auth": None, "cookie": None,
                          "content_type": None}]
        assert result["id"] == "11111111-2222-3333-4444-555555555555"
        assert result["status"] == 200
        assert result["error"] is None
        assert base64.b64decode(result["body_b64"]) == b"PNGDATA"
        # Seul Content-Type est relayé (jamais X-Secret ni Cache-Control).
        assert result["headers"] == {"Content-Type": "image/png"}

    def test_a_post_draw_frame_forwards_the_multipart_body(self):
        calls = []
        body = b"--abc\r\nContent-Disposition: form-data; name=\"data\"\r\n\r\nPNG\r\n--abc--"

        async def scenario():
            client = TestClient(TestServer(_pack_app(calls)))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                frame = _frame("POST", body=body,
                               headers={"Content-Type": "multipart/form-data; boundary=abc"})
                return await DT.execute_frame(frame, base)
            finally:
                await client.close()

        result = asyncio.run(scenario())
        assert calls == [{"method": "POST", "path": "/aih/draw/" + TOKEN, "query": {},
                          "content_type": "multipart/form-data; boundary=abc",
                          "length": len(body)}]
        assert result["status"] == 200 and result["error"] is None
        assert json.loads(base64.b64decode(result["body_b64"])) == {
            "name": "img_a.png", "rev": 3}

    def test_the_size_probe_and_monitor_frames_reach_their_route(self):
        calls = []

        async def scenario():
            client = TestClient(TestServer(_pack_app(calls)))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                out = []
                for frame in (
                    _frame("GET", path="/aih/node-image/size",
                           query={"aspect_ratio": "3:4", "megapixels": "2.5"}),
                    _frame("GET", path="/aih/draw-session/" + TOKEN, query={}),
                ):
                    out.append(await DT.execute_frame(frame, base))
                return out
            finally:
                await client.close()

        results = asyncio.run(scenario())
        assert [item["status"] for item in results] == [200, 200]
        assert calls[0]["path"] == "/aih/node-image/size"
        assert calls[0]["query"] == {"aspect_ratio": "3:4", "megapixels": "2.5"}
        assert calls[1] == {"method": "GET", "path": "/aih/draw-session/" + TOKEN}

    def test_a_denied_frame_is_never_executed(self):
        calls = []

        async def scenario():
            client = TestClient(TestServer(_pack_app(calls)))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                return await DT.execute_frame(
                    _frame("GET", path="/aih/blobby/exec", query={}), base)
            finally:
                await client.close()

        result = asyncio.run(scenario())
        assert calls == [], "une frame refusée ne doit atteindre AUCUNE route locale"
        assert result["error"] == "denied"
        assert result["status"] == 403
        assert result["body_b64"] == ""

    def test_a_non_loopback_base_is_refused(self):
        result = asyncio.run(DT.execute_frame(_frame("GET", query={}),
                                              "https://exemple.invalid"))
        assert result["error"] == "denied"
        assert result["status"] == 503

    def test_an_oversized_local_response_is_reported_as_too_large(self, monkeypatch):
        monkeypatch.setattr(DT, "MAX_RESPONSE_BYTES", 1024)

        async def scenario():
            client = TestClient(TestServer(_pack_app([], huge=True)))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                return await DT.execute_frame(
                    _frame("GET", path="/aih/monitor", query={}), base)
            finally:
                await client.close()

        result = asyncio.run(scenario())
        assert result["error"] == "too_large"
        assert result["status"] == 413
        assert result["body_b64"] == ""

    def test_a_slow_local_route_is_reported_as_a_timeout(self, monkeypatch):
        monkeypatch.setattr(DT, "MIN_DEADLINE_MS", 50)

        async def scenario():
            client = TestClient(TestServer(_pack_app([], slow=True)))
            await client.start_server()
            try:
                base = str(client.make_url("/")).rstrip("/")
                return await DT.execute_frame(
                    _frame("GET", path="/aih/monitor/preview", query={},
                           deadline_ms=60), base)
            finally:
                await client.close()

        result = asyncio.run(scenario())
        assert result["error"] == "local_timeout"
        assert result["status"] == 504


# ══════════════════ 3. La boucle de long-poll ════════════════════════════


class _Relay:
    """Faux AI-Helper : sert des réponses programmées au poll, note les appels."""

    def __init__(self, responses=None, delay=0.0):
        self.responses = list(responses or [])
        self.delay = delay
        self.polls = []
        self.poll_times = []
        self.result_frames = []
        self.auths = []
        self.active = 0
        self.max_active = 0

    def app(self):
        app = web.Application()
        app.router.add_get("/api/comfy/tunnel/poll", self._poll)
        app.router.add_post("/api/comfy/tunnel/result", self._result)
        return app

    async def _poll(self, request):
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            self.polls.append(dict(request.query))
            self.poll_times.append(time.monotonic())
            self.auths.append(request.headers.get("Authorization"))
            if self.delay:
                await asyncio.sleep(self.delay)
            status, frame = self.responses.pop(0) if self.responses else (204, None)
            if status == 204:
                return web.Response(status=204)
            if status == 200:
                return web.json_response(frame)
            return web.json_response({"error": "refusé"}, status=status)
        finally:
            self.active -= 1

    async def _result(self, request):
        self.result_frames.append(json.loads(await request.text()))
        return web.json_response({"ok": True})


def _run_loop(relay, calls, scenario, wait=DT.POLL_WAIT_S, pack_app=None):
    """Monte le faux relais + le serveur local, puis joue ``scenario``.

    ``pack_app`` remplace le serveur local par défaut (tests qui veulent un
    serveur local qui PARSE réellement le corps, comme la route d'upload).
    """

    async def runner():
        relay_client = TestClient(TestServer(relay.app()))
        pack_client = TestClient(TestServer(
            _pack_app(calls) if pack_app is None else pack_app))
        await relay_client.start_server()
        await pack_client.start_server()
        previous_base = DT.loopback_base
        try:
            relay_base = str(relay_client.make_url("/")).rstrip("/")
            pack_base = str(pack_client.make_url("/")).rstrip("/")
            _write_credentials(server_url=relay_base, api_key="clef-test")
            DT.loopback_base = lambda: pack_base
            tunnel = DT.DrawTunnel(wait=wait)
            return await scenario(tunnel, relay, calls)
        finally:
            DT.loopback_base = previous_base
            await relay_client.close()
            await pack_client.close()

    return asyncio.run(runner())


def _new_session():
    record = PD.REGISTRY.create("img_a.png", 64, 64, "letterbox", SETTINGS_DEFAULT)
    return record["token"]


class TestTunnelLoop:
    def test_the_poll_carries_wait_pack_id_and_the_bearer_key(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [(204, None)]
            tunnel.session_started(token)
            await _wait_for(lambda: len(relay_.polls) >= 1)
            await tunnel.stop()
            return token

        _run_loop(relay, calls, scenario)
        assert relay.polls, "au moins un long-poll doit partir"
        assert relay.polls[0]["wait"] == "25"
        assert relay.polls[0]["pack_id"] == DR.pack_id()
        assert relay.auths[0] == "Bearer clef-test"

    def test_the_frame_is_executed_locally_and_its_result_posted(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [
                (204, None),   # rien à faire : la boucle repart aussitôt
                (200, _frame("GET", path="/aih/draw/" + token + "/image", query={})),
            ]
            tunnel.session_started(token)
            got = await _wait_for(lambda: len(relay_.result_frames) >= 1)
            await tunnel.stop()
            return got, token

        got, token = _run_loop(relay, calls, scenario)
        assert got is True
        assert calls == [{"method": "GET", "path": "/aih/draw/" + token + "/image",
                          "query": {}, "auth": None, "cookie": None,
                          "content_type": None}]
        frame = relay.result_frames[0]
        assert frame["error"] is None and frame["status"] == 200
        assert frame["headers"] == {"Content-Type": "image/png"}
        assert base64.b64decode(frame["body_b64"]) == b"PNGDATA"
        assert len(relay.polls) >= 2, "un 204 doit être suivi d'un NOUVEAU poll"

    def test_a_denied_frame_is_answered_denied_without_local_call(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [(200, _frame("GET", path="/aih/mcp/call", query={}))]
            tunnel.session_started(token)
            got = await _wait_for(lambda: len(relay_.result_frames) >= 1)
            await tunnel.stop()
            return got

        assert _run_loop(relay, calls, scenario) is True
        assert calls == []
        assert relay.result_frames[0]["error"] == "denied"
        assert relay.result_frames[0]["status"] == 403

    def test_a_401_stops_the_tunnel(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [(401, None), (204, None)]
            tunnel.session_started(token)
            stopped = await _wait_for(lambda: not tunnel.is_running())
            return stopped, len(relay_.polls)

        stopped, polls = _run_loop(relay, calls, scenario)
        assert stopped is True, "un 401 doit arrêter la boucle"
        assert polls == 1, "aucun nouveau poll après un 401"

    def test_a_403_stops_the_tunnel(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [(403, None), (204, None)]
            tunnel.session_started(token)
            stopped = await _wait_for(lambda: not tunnel.is_running())
            return stopped, len(relay_.polls)

        stopped, polls = _run_loop(relay, calls, scenario)
        assert (stopped, polls) == (True, 1)

    def test_a_5xx_backs_off_before_the_next_poll(self, monkeypatch):
        monkeypatch.setattr(DT, "BACKOFF_SECONDS", (0.15,))
        monkeypatch.setattr(DT, "BACKOFF_JITTER_RATIO", 0.0)
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [(503, None), (502, None), (204, None)]
            tunnel.session_started(token)
            await _wait_for(lambda: len(relay_.poll_times) >= 3, timeout=4.0)
            await tunnel.stop()
            return relay_.poll_times

        moments = _run_loop(relay, calls, scenario)
        assert len(moments) >= 3
        # Deux 5xx : chacun impose un repli (0.15 s ici) avant le poll suivant.
        assert moments[1] - moments[0] >= 0.12
        assert moments[2] - moments[1] >= 0.12

    def test_only_one_poll_runs_at_a_time(self):
        relay = _Relay(delay=0.05)
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            tunnel.session_started(token)
            tunnel.session_started(token)          # second appel : idempotent
            tunnel.session_started("autre-jeton")  # jeton inconnu : sans effet
            await _wait_for(lambda: len(relay_.polls) >= 2)
            await tunnel.stop()
            return relay_.max_active

        assert _run_loop(relay, calls, scenario) == 1

    def test_the_loop_keeps_running_after_the_last_session_is_released(self):
        """RÉGRESSION : le tunnel est PERMANENT, la fin des sessions ne l'arrête plus.

        Il n'est plus piloté par ``aih.phone_draw.REGISTRY`` : sans session de
        dessin, le pack continue de long-poller, ce qui permet au monitoring
        de l'app compagnon de passer par le tunnel hors dessin.
        """
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            tunnel.start()
            await _wait_for(lambda: len(relay_.polls) >= 1)
            PD.REGISTRY.delete(token)
            before = len(relay_.polls)
            # Nouveau poll APRÈS la disparition de la session : la boucle vit.
            alive = await _wait_for(lambda: len(relay_.polls) > before, timeout=3.0)
            running = tunnel.is_running()
            await tunnel.stop()
            return alive, running

        alive, running = _run_loop(relay, calls, scenario)
        assert alive is True, "la boucle doit repoller après la fin des sessions"
        assert running is True, "le tunnel ne doit PAS s'éteindre tout seul"

    def test_a_session_still_alive_keeps_the_loop_running(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            tunnel.session_started(token)
            await _wait_for(lambda: len(relay_.polls) >= 1)
            running = tunnel.is_running()
            await tunnel.stop()
            return running

        assert _run_loop(relay, calls, scenario) is True

    def test_without_credentials_the_loop_never_starts(self, monkeypatch):
        _write_credentials(server_url="", api_key="")
        monkeypatch.setattr(DT, "loopback_base", lambda: "http://127.0.0.1:8188")

        async def scenario():
            tunnel = DT.DrawTunnel(wait=0.05)
            token = _new_session()
            tunnel.session_started(token)
            await asyncio.sleep(0.2)
            return tunnel.is_running()

        assert asyncio.run(scenario()) is False

    def test_no_secret_leaks_in_the_logs(self, user_root, caplog):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [
                (204, None),
                (200, _frame("GET", path="/aih/draw/" + token + "/image", query={})),
                (503, None),
            ]
            tunnel.session_started(token)
            await _wait_for(lambda: len(relay_.result_frames) >= 1)
            await asyncio.sleep(0.3)
            await tunnel.stop()
            return token

        with caplog.at_level(logging.DEBUG):
            token = _run_loop(relay, calls, scenario)
        ours = "\n".join(record.getMessage() for record in caplog.records
                         if record.name.startswith("Holaf."))
        assert ours, "le tunnel doit journaliser son activité"
        assert "clef-test" not in ours, "la clé API ne doit jamais être journalisée"
        assert token not in ours, "le jeton de session ne doit jamais être journalisé"


# ══════════ 3 bis. DIAGNOSTIC : pourquoi le tunnel ne tourne pas ══════════


class TestTunnelDiagnosis:
    """Un tunnel qui ne démarre pas doit le DIRE (``{running, reason}``).

    Sans ce motif, la node, AI-Helper et l'app ne peuvent que constater
    l'absence de réponse — d'où le 504 « Le serveur ComfyUI n'a pas répondu à
    temps » totalement incompréhensible côté téléphone.
    """

    def test_a_running_tunnel_reports_no_reason(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            tunnel.session_started(token)
            await _wait_for(lambda: len(relay_.polls) >= 1)
            state = tunnel.status()
            await tunnel.stop()
            return state

        etat = _run_loop(relay, calls, scenario)
        assert etat == {"running": True, "reason": ""}

    def test_missing_api_key_is_reported_without_crash_and_logged(self, monkeypatch, caplog):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="")
        monkeypatch.setattr(DT, "loopback_base", lambda: "http://127.0.0.1:8188")

        async def scenario():
            tunnel = DT.DrawTunnel(wait=0.05)
            token = _new_session()
            with caplog.at_level(logging.INFO, logger="Holaf.DrawTunnel"):
                state = tunnel.session_started(token)
            await asyncio.sleep(0.1)
            return state, tunnel.is_running(), tunnel.status()

        state, running, after = asyncio.run(scenario())
        assert state == {"running": False, "reason": DT.REASON_NO_API_KEY}
        assert running is False, "aucune tâche ne doit partir sans clé API"
        assert after == state
        assert any("tunnel NON démarré (no_api_key)" in rec.getMessage()
                   for rec in caplog.records), "le motif doit être journalisé"

    def test_missing_server_url_is_reported(self, monkeypatch):
        _write_credentials(server_url="", api_key="clef-test")
        monkeypatch.setattr(DT, "loopback_base", lambda: "http://127.0.0.1:8188")

        async def scenario():
            tunnel = DT.DrawTunnel(wait=0.05)
            return tunnel.session_started(_new_session())

        assert asyncio.run(scenario()) == {"running": False,
                                           "reason": DT.REASON_NO_SERVER}

    def test_unknown_local_server_is_reported(self, monkeypatch):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        monkeypatch.setattr(DT, "loopback_base", lambda: "")

        async def scenario():
            tunnel = DT.DrawTunnel(wait=0.05)
            return tunnel.session_started(_new_session())

        assert asyncio.run(scenario()) == {"running": False,
                                           "reason": DT.REASON_NO_LOOPBACK}

    def test_a_refused_key_is_reported_once_the_loop_stops(self):
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [(401, None)]
            tunnel.session_started(token)
            stopped = await _wait_for(lambda: not tunnel.is_running(), timeout=3.0)
            return stopped, tunnel.status()

        stopped, etat = _run_loop(relay, calls, scenario)
        assert stopped is True
        assert etat == {"running": False, "reason": DT.REASON_API_REFUSED}

    def test_the_loop_restarts_on_a_new_session_after_the_previous_one_died(self):
        """Une tâche arrêtée (401) ne doit PAS empêcher le redémarrage suivant."""
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            premier = _new_session()
            relay_.responses = [(401, None)]
            tunnel.session_started(premier)
            assert await _wait_for(lambda: not tunnel.is_running(), timeout=3.0)
            assert tunnel.status()["running"] is False

            # Nouvelle session (nouveau QR) : le tunnel doit repartir TOUT SEUL.
            second = _new_session()
            relay_.responses = [
                (204, None),
                (200, _frame("GET", path="/aih/draw/" + second + "/image", query={})),
            ]
            etat = tunnel.session_started(second)
            got = await _wait_for(lambda: len(relay_.result_frames) >= 1)
            await tunnel.stop()
            return etat, got

        etat, got = _run_loop(relay, calls, scenario)
        assert etat == {"running": True, "reason": ""}
        assert got is True, "le nouveau poll doit servir une frame"

    def test_an_unknown_token_still_reports_the_blocker(self, monkeypatch):
        """``session_started`` rend TOUJOURS l'état (jamais ``None``)."""
        _write_credentials(server_url="", api_key="")
        monkeypatch.setattr(DT, "loopback_base", lambda: "")

        async def scenario():
            tunnel = DT.DrawTunnel(wait=0.05)
            return tunnel.session_started(""), tunnel.session_started(None)

        vides = asyncio.run(scenario())
        assert all(state == {"running": False, "reason": DT.REASON_NO_LOOPBACK}
                   for state in vides)


class TestPermanentTunnel:
    """Le tunnel ne dépend PLUS d'une session de dessin.

    Avant : il ne démarrait qu'au ``POST /aih/draw-session`` et s'éteignait
    60 s après le ``DELETE`` de la dernière session — hors dessin, AI-Helper
    n'avait AUCUN chemin vers le pack (derrière un NAT son URL http privée est
    refusée → 403 ``host_forbidden``) et le monitoring de l'app compagnon
    tombait en panne.
    """

    def test_the_tunnel_starts_without_any_draw_session(self):
        """Aucune session dans le registre → la boucle sort et sert le monitoring."""
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            # Aucune session de dessin n'est créée dans ce test.
            relay_.responses = [
                (204, None),
                (200, _frame("GET", path="/aih/monitor", query={},
                             frame_id="22222222-2222-3333-4444-555555555555")),
            ]
            etat = tunnel.start()
            got = await _wait_for(lambda: len(relay_.result_frames) >= 1)
            await tunnel.stop()
            return etat, got

        etat, got = _run_loop(relay, calls, scenario)
        assert etat == {"running": True, "reason": ""}
        assert got is True, "le monitoring doit être servi par le tunnel"
        frame = relay.result_frames[0]
        assert frame["error"] is None and frame["status"] == 200
        assert json.loads(base64.b64decode(frame["body_b64"])) == {"queue": 0}

    def test_start_is_idempotent_single_task_and_single_poll(self):
        relay = _Relay(delay=0.05)
        calls = []

        async def scenario(tunnel, relay_, calls_):
            for _ in range(5):
                etat = tunnel.start()
            first = tunnel._task
            await _wait_for(lambda: len(relay_.polls) >= 2)
            same = tunnel._task is first
            await tunnel.stop()
            return etat, same, relay_.max_active

        etat, same, max_active = _run_loop(relay, calls, scenario)
        assert etat == {"running": True, "reason": ""}
        assert same is True, "« start » répété ne recrée pas la tâche"
        assert max_active == 1, "un seul long-poll à la fois"

    def test_the_pack_load_hook_starts_the_permanent_tunnel(self):
        """Chargement du pack (``aih.routes.register``) → tunnel vivant, sans session."""
        from aih import routes as AIH_ROUTES

        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            ok = AIH_ROUTES.start_draw_tunnel_if_available()
            started = await _wait_for(lambda: DT.TUNNEL.is_running())
            polled = await _wait_for(lambda: len(relay_.polls) >= 1)
            etat = DT.TUNNEL.status()
            await DT.TUNNEL.stop()
            return ok, started, polled, etat

        ok, started, polled, etat = _run_loop(relay, calls, scenario)
        assert ok is True, "le crochet de chargement ne doit jamais lever"
        assert started is True, "le tunnel démarre avec le pack, sans session"
        assert polled is True, "un long-poll sortant doit partir"
        assert etat == {"running": True, "reason": ""}

    def test_the_credentials_route_wakes_the_tunnel(self, monkeypatch):
        """Enregistrer la clé API réveille le tunnel (sans redémarrer Python)."""
        from aih import routes as AIH_ROUTES

        monkeypatch.setattr(DT, "loopback_base", lambda: "http://127.0.0.1:8188")
        _write_credentials(server_url="", api_key="")
        app = web.Application()
        table = web.RouteTableDef()
        AIH_ROUTES._register_credentials_group(table)
        app.add_routes(table)

        async def scenario():
            client = TestClient(TestServer(app))
            await client.start_server()
            tunnel = DT.DrawTunnel(wait=0.2)
            monkeypatch.setattr(DT, "TUNNEL", tunnel)
            try:
                resp = await client.post("/aih/credentials", json={
                    "api_key": "clef-test",
                    "server_url": "https://aih.invalid",
                })
                assert resp.status == 200
                return await _wait_for(lambda: tunnel.is_running())
            finally:
                await tunnel.stop()
                await client.close()

        assert asyncio.run(scenario()) is True

    def test_missing_credentials_logs_once_and_starts_nothing(self, monkeypatch, caplog):
        _write_credentials(server_url="", api_key="")
        monkeypatch.setattr(DT, "loopback_base", lambda: "http://127.0.0.1:8188")

        async def scenario():
            tunnel = DT.DrawTunnel(wait=0.05)
            with caplog.at_level(logging.INFO, logger="Holaf.DrawTunnel"):
                etats = [tunnel.start(), tunnel.start(), tunnel.start()]
            await asyncio.sleep(0.05)
            return etats, tunnel.is_running()

        etats, running = asyncio.run(scenario())
        assert all(e == {"running": False, "reason": DT.REASON_NO_SERVER} for e in etats)
        assert running is False, "aucune tâche ne doit partir sans credentials"
        avertissements = [rec for rec in caplog.records
                          if "tunnel NON démarré (no_server)" in rec.getMessage()]
        assert len(avertissements) == 1, "un seul avertissement, pas un par appel"

    def test_no_event_loop_at_load_arms_a_bounded_retry(self, monkeypatch):
        """Hors boucle (chargement du pack), on retente un peu puis on rend la main."""
        _write_credentials(server_url="https://aih.invalid", api_key="clef-test")
        monkeypatch.setattr(DT, "loopback_base", lambda: "http://127.0.0.1:8188")
        monkeypatch.setattr(DT, "server_loop", lambda: None)
        monkeypatch.setattr(DT, "AUTOSTART_RETRY_S", 0.02)
        monkeypatch.setattr(DT, "AUTOSTART_MAX_ATTEMPTS", 2)

        tunnel = DT.DrawTunnel(wait=0.05)
        assert tunnel.start() == {"running": False, "reason": DT.REASON_NO_LOOP}
        assert tunnel._retry_thread is not None
        tunnel._retry_thread.join(timeout=3.0)
        assert tunnel._retry_thread.is_alive() is False, "le veilleur doit être borné"
        assert tunnel.is_running() is False

    def test_start_from_a_foreign_thread_creates_the_task_on_the_server_loop(self):
        from aih import mcp_comfy

        relay = _Relay()
        calls = []

        async def scenario():
            relay_client = TestClient(TestServer(relay.app()))
            await relay_client.start_server()
            previous_base = DT.loopback_base
            previous_instance = mcp_comfy._instance_serveur
            try:
                _write_credentials(
                    server_url=str(relay_client.make_url("/")).rstrip("/"),
                    api_key="clef-test")
                DT.loopback_base = lambda: "http://127.0.0.1:8188"
                loop = asyncio.get_running_loop()
                mcp_comfy._instance_serveur = lambda: types.SimpleNamespace(
                    loop=loop, app=None)
                tunnel = DT.DrawTunnel(wait=0.05)
                await asyncio.to_thread(tunnel.start)
                started = await _wait_for(lambda: tunnel.is_running())
                polled = await _wait_for(lambda: len(relay.polls) >= 1)
                await tunnel.stop()
                return started, polled
            finally:
                DT.loopback_base = previous_base
                mcp_comfy._instance_serveur = previous_instance
                await relay_client.close()

        started, polled = asyncio.run(scenario())
        assert started is True, "la tâche doit être créée DANS la boucle du serveur"
        assert polled is True

    def test_a_node_reload_reuses_the_same_tunnel_instance(self, monkeypatch):
        """Recharger les nodes ne doit pas créer un SECOND tunnel (deux polls)."""
        from aih import mcp_comfy

        fake = types.SimpleNamespace(app=None, loop=None)
        monkeypatch.setattr(mcp_comfy, "_instance_serveur", lambda: fake)
        first = DT._process_tunnel()
        second = DT._process_tunnel()          # module rejoué
        assert first is second
        assert getattr(fake, DT._TUNNEL_ATTR) is first
        # Un autre serveur (nouveau process logique) repart d'un tunnel neuf.
        other = types.SimpleNamespace(app=None, loop=None)
        monkeypatch.setattr(mcp_comfy, "_instance_serveur", lambda: other)
        assert DT._process_tunnel() is not first

    def test_server_loop_is_unknown_off_runtime(self):
        """Hors runtime ComfyUI (tests), aucune boucle de serveur n'est exposée."""
        assert DT.server_loop() is None

    def test_the_loop_waits_instead_of_stopping_when_credentials_vanish(
            self, monkeypatch, caplog):
        """Credentials effacés en cours de route : la boucle ATTEND, elle ne s'arrête pas."""
        from aih import credentials as CREDS_MOD

        monkeypatch.setattr(DT, "BACKOFF_SECONDS", (0.05,))
        monkeypatch.setattr(DT, "BACKOFF_JITTER_RATIO", 0.0)
        relay = _Relay()
        calls = []

        async def scenario(tunnel, relay_, calls_):
            tunnel.start()
            await _wait_for(lambda: len(relay_.polls) >= 1)
            url = CREDS_MOD._load_aih_credentials(use_cache=False).get("server_url", "")
            with caplog.at_level(logging.INFO, logger="Holaf.DrawTunnel"):
                _write_credentials(server_url="", api_key="")
                await asyncio.sleep(0.3)
                running = tunnel.is_running()
                gel = len(relay_.polls)
                # Les credentials reviennent : la boucle repart d'elle-même.
                _write_credentials(server_url=url, api_key="clef-test")
                resume = await _wait_for(lambda: len(relay_.polls) > gel, timeout=3.0)
            await tunnel.stop()
            return running, resume

        running, resume = _run_loop(relay, calls, scenario)
        assert running is True, "credentials absents : la boucle attend, elle ne meurt pas"
        assert resume is True, "credentials revenus : les polls reprennent seuls"


# ══════════════════ 3 bis. Envoi d'un dessin par le tunnel ══════════════


def _png_bytes(size):
    """PNG VALIDE de ``size`` octets environ (bourrage dans un chunk ``tEXt``)."""

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\xff\x00\x00" * 8 for _ in range(8))
    out = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw))
    reste = max(0, int(size) - len(out) - 1024)
    while reste > 0:
        n = min(reste, 900000)
        out += chunk(b"tEXt", b"pad\x00" + b"x" * n)
        reste -= n
    return out + chunk(b"IEND", b"")


def _multipart_body(data, boundary="----AIHFormBoundary0123456789abcd"):
    """Corps multipart tel que l'app l'envoie (champ ``data`` + réglages)."""
    morceaux = [
        ("--" + boundary + "\r\n").encode(),
        b'Content-Disposition: form-data; name="data"; filename="drawing.png"\r\n',
        b"Content-Type: image/png\r\n\r\n",
        data,
        b"\r\n",
    ]
    for nom, valeur in (("model_type", "SDXL"), ("megapixels", "2.5")):
        morceaux.append(("--" + boundary + "\r\n").encode())
        morceaux.append((
            f'Content-Disposition: form-data; name="{nom}"\r\n\r\n{valeur}\r\n'
        ).encode())
    morceaux.append(("--" + boundary + "--\r\n").encode())
    return b"".join(morceaux), "multipart/form-data; boundary=" + boundary


def _upload_pack_app(calls):
    """Serveur local qui PARSE le multipart comme la route d'upload du pack."""
    app = web.Application()

    async def draw_post(request):
        content_type = request.headers.get("Content-Type") or ""
        if not (request.content_type or "").lower().startswith("multipart/"):
            return web.json_response({"error": "multipart/form-data attendu"}, status=400)
        reader = await request.multipart()
        payload = bytearray()
        fields = {}
        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name == "data":
                while True:
                    chunk = await part.read_chunk(64 * 1024)
                    if not chunk:
                        break
                    payload.extend(chunk)
            else:
                raw = bytearray()
                while True:
                    chunk = await part.read_chunk(1024)
                    if not chunk:
                        break
                    raw.extend(chunk)
                fields[part.name] = raw.decode("utf-8", "replace").strip()
        calls.append({"method": request.method, "path": request.path,
                      "content_type": content_type, "size": len(payload),
                      "fields": fields})
        return web.json_response({"name": "img_a.png", "rev": 1, "uploads": 1,
                                  "size": len(payload)})

    app.router.add_post("/aih/draw/{token}", draw_post)
    return app


class TestUploadThroughTheTunnel:
    def test_a_large_upload_frame_is_read_whole_and_executed(self):
        """RÉGRESSION : la frame de poll d'un ENVOI fait plusieurs Mio.

        ``StreamReader.read(n)`` ne rend que ce qui est DÉJÀ en tampon : la
        frame (2,8 Mio de JSON pour un PNG de 2 Mio) était tronquée, le JSON
        illisible, la frame jetée en SILENCE — le relais attendait alors son
        résultat jusqu'au délai (504 ``tunnel_timeout`` sur l'ENVOI, alors que
        l'OUVERTURE marchait : sa frame de poll tient en un paquet).
        """
        relay = _Relay()
        calls = []
        png = _png_bytes(2 * 1024 * 1024)
        corps, content_type = _multipart_body(png)

        async def scenario(tunnel, relay_, calls_):
            token = _new_session()
            relay_.responses = [
                (200, _frame("POST", path="/aih/draw/" + token, body=corps,
                             headers={"Content-Type": content_type})),
                (204, None),
            ]
            depart = time.monotonic()
            tunnel.session_started(token)
            got = await _wait_for(lambda: len(relay_.result_frames) >= 1, timeout=10.0)
            duree = time.monotonic() - depart
            await tunnel.stop()
            return got, duree, token

        got, duree, token = _run_loop(relay, calls, scenario,
                                      pack_app=_upload_pack_app(calls))
        assert got is True, "la frame d'envoi doit être exécutée et son résultat déposé"
        assert duree < 5.0, f"l'envoi par le tunnel a pris {duree:.1f} s"
        # Le corps arrive ENTIER, avec le Content-Type (frontière comprise) :
        # le multipart est donc réellement parsable sur la boucle locale.
        assert calls == [{"method": "POST", "path": "/aih/draw/" + token,
                          "content_type": content_type, "size": len(png),
                          "fields": {"model_type": "SDXL", "megapixels": "2.5"}}]
        frame = relay.result_frames[0]
        assert frame["error"] is None and frame["status"] == 200
        assert json.loads(base64.b64decode(frame["body_b64"]))["size"] == len(png)
        # Un seul poll a servi la frame : aucun re-poll en aveugle.
        assert len(relay.polls) <= 2


class TestPollBodyRead:
    """Lecture du CORPS de la réponse du poll (helper ``_read_all_bounded``)."""

    def test_a_multi_chunk_response_is_read_whole(self):
        payload = {"v": 1, "id": "11111111-2222-3333-4444-555555555555",
                   "body_b64": "A" * (2 * 1024 * 1024)}

        async def scenario():
            app = web.Application()
            async def big(_request):
                return web.json_response(payload)

            app.router.add_get("/big", big)
            client = TestClient(TestServer(app))
            await client.start_server()
            try:
                async with client.get("/big") as resp:
                    return await DT._read_all_bounded(resp, DT.MAX_FRAME_BYTES)
            finally:
                await client.close()

        brut = asyncio.run(scenario())
        assert brut is not None
        assert json.loads(brut.decode("utf-8")) == payload

    def test_a_body_beyond_the_cap_is_refused(self):
        async def scenario(limit):
            app = web.Application()

            async def big(request):
                resp = web.StreamResponse()
                resp.enable_chunked_encoding()
                await resp.prepare(request)
                for _ in range(8):
                    await resp.write(b"x" * (32 * 1024))
                await resp.write_eof()
                return resp

            app.router.add_get("/big", big)
            client = TestClient(TestServer(app))
            await client.start_server()
            try:
                async with client.get("/big") as resp:
                    return await DT._read_all_bounded(resp, limit)
            finally:
                await client.close()

        assert asyncio.run(scenario(4096)) is None
        assert len(asyncio.run(scenario(1024 * 1024))) == 8 * 32 * 1024


# ══════════════════ 4. Repli progressif (fonction pure) ═════════════════


class TestBackoff:
    def test_the_scale_grows_and_is_capped(self, monkeypatch):
        monkeypatch.setattr(DT, "BACKOFF_JITTER_RATIO", 0.0)
        assert [DT.backoff_delay(n) for n in (1, 2, 3, 4, 5)] == [1.0, 2.0, 5.0, 10.0, 30.0]
        assert DT.backoff_delay(6) == 30.0
        assert DT.backoff_delay(999) == 30.0
        assert DT.backoff_delay(0) == 1.0

    def test_jitter_stays_within_bounds(self, monkeypatch):
        monkeypatch.setattr(DT, "BACKOFF_JITTER_RATIO", 0.25)
        for attempt in (1, 3, 7):
            base = DT.BACKOFF_SECONDS[min(attempt - 1, len(DT.BACKOFF_SECONDS) - 1)]
            for _ in range(20):
                value = DT.backoff_delay(attempt)
                assert base <= value <= base * 1.25


# ══════════════════ 5. draw-links : tunnel + pack_id ════════════════════


class TestDrawLinksPayload:
    def test_the_registration_declares_the_tunnel_and_a_stable_pack_id(self):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        journal = []

        async def _send(method, url, api_key, payload=None, timeout=None):
            journal.append({"method": method, "url": url, "payload": payload})
            return DR.RelayResult(201, "")

        original = DR._send
        DR._send = _send
        try:
            assert asyncio.run(DR.register_draw_link("jeton-abc", 1700000000)) is True
            assert asyncio.run(DR.register_draw_link("jeton-abc", 1700000000)) is True
        finally:
            DR._send = original

        payload = journal[0]["payload"]
        assert payload["token"] == "jeton-abc"
        assert payload["expires"] == 1700000000
        assert payload["tunnel"] is True, "le pack s'engage à ouvrir le tunnel inverse"
        assert payload["pack_id"], "identifiant stable du pack attendu"
        assert "lan_bases" not in payload, "la découverte LAN est abandonnée"
        assert payload == journal[1]["payload"], "le pack_id doit être STABLE"

    def test_the_registration_declares_whether_the_tunnel_really_started(self):
        """Le pack AVOUE s'il n'a pas pu ouvrir le tunnel (et pourquoi)."""
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        journal = []

        async def _send(method, url, api_key, payload=None, timeout=None):
            journal.append(payload)
            return DR.RelayResult(200, "")

        original = DR._send
        DR._send = _send
        try:
            asyncio.run(DR.register_draw_link(
                "jeton-abc", 1700000000, tunnel={"running": False,
                                                 "reason": DT.REASON_NO_API_KEY}))
            asyncio.run(DR.register_draw_link(
                "jeton-abc", 1700000000, tunnel={"running": True, "reason": ""}))
            asyncio.run(DR.register_draw_link("jeton-abc", 1700000000))
        finally:
            DR._send = original

        assert journal[0]["tunnel_ready"] is False
        assert journal[0]["tunnel_reason"] == "no_api_key"
        assert journal[1]["tunnel_ready"] is True
        assert journal[1]["tunnel_reason"] == ""
        # État inconnu (appelant historique) : AUCUN champ ajouté.
        assert "tunnel_ready" not in journal[2] and "tunnel_reason" not in journal[2]

    def test_an_unexpected_reason_code_is_never_forwarded(self):
        """Un motif hors contrat (texte libre) n'est pas relayé tel quel."""
        assert DR.tunnel_readiness({"running": False, "reason": "a b c"}) is False
        assert DR._tunnel_reason({"running": False, "reason": "a b c"}) == ""
        assert DR._tunnel_reason({"running": False, "reason": "no_api_key"}) == "no_api_key"
        assert DR.tunnel_readiness(None) is None

    def test_the_pack_id_survives_a_process_restart(self, user_root):
        _write_credentials(server_url="https://aih.holaf.fr", api_key="clef-test")
        first = DR.pack_id()
        DR._PACK_ID_CACHE.clear()          # simule un redémarrage de ComfyUI
        assert DR.pack_id() == first
        assert len(first) >= 8
        # Le fichier vit à côté des credentials (dossier utilisateur isolé).
        assert (user_root / "config" / DR.PACK_ID_FILENAME).read_text(
            encoding="utf-8").strip() == first


if __name__ == "__main__":  # pragma: no cover
    sys.exit(pytest.main([__file__, "-v"]))

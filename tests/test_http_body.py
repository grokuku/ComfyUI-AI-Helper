# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# ``aih/http_body.py`` — lecture COMPLÈTE et BORNÉE d'un corps HTTP (aiohttp).
#
# Ce que ce fichier verrouille (chaque test ÉCHOUE avec un ``read(n)`` naïf) :
#
#   1. un corps de PLUSIEURS TAMPONS (300 Kio, 1 Mio) est lu EN ENTIER — en
#      réponse comme en corps de requête — là où ``StreamReader.read(n)`` ne
#      rend que le premier morceau (~64–128 Kio) et tronque en SILENCE ;
#   2. la borne est RESPECTÉE : ``Content-Length`` annoncé trop grand ⇒ refus
#      immédiat, corps ``chunked`` trop gros ⇒ refus au compteur, borne exacte
#      ⇒ acceptée ;
#   3. la source est UNIQUE : ``draw_tunnel``, ``mcp_canvas`` et ``mcp_gateway``
#      passent tous par ce module et n'appellent plus ``.content.read(``.
#
# Usage : pytest tests/test_http_body.py

import asyncio
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from aih import http_body as HB  # noqa: E402

KIO = 1024
MIO = 1024 * 1024


def _jouer(fabrique_app, scenario):
    """Monte une app NEUVE (une par boucle asyncio) et joue ``scenario(client)``.

    ``aiohttp`` lie un ``web.Application`` à sa boucle d'événements : chaque
    appel à ``asyncio.run`` doit donc recevoir une app fraîche.
    """

    async def run():
        client = TestClient(TestServer(fabrique_app()))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(run())


def _app_get(charge):
    """App à UNE route ``GET /gros`` qui rend ``charge`` telle quelle."""
    app = web.Application()

    async def gros(_request):
        return web.Response(body=charge)

    app.router.add_get("/gros", gros)
    return app


# ══════════════════ ① Lecture complète (plusieurs tampons) ═════════════════


class TestLectureComplete:
    """Un corps plus gros qu'un tampon doit arriver ENTIER."""

    @pytest.mark.parametrize("taille", [300 * KIO, MIO])
    def test_reponse_volumineuse_est_lue_en_entier(self, taille):
        charge = b"z" * taille

        async def scenario(client):
            async with client.get("/gros") as resp:
                return await HB.read_body_bounded(resp, 8 * MIO)

        assert _jouer(lambda: _app_get(charge), scenario) == charge

    @pytest.mark.parametrize("taille", [300 * KIO, MIO])
    def test_corps_de_requete_volumineux_est_lu_en_entier(self, taille):
        """Le cas des routes du pack : ``request`` est un ``web.Request``."""
        corps = b"q" * taille

        def fabrique():
            app = web.Application()

            async def recu(request):
                lu = await HB.read_body_bounded(request, 8 * MIO)
                return web.json_response({"octets": None if lu is None else len(lu)})

            app.router.add_post("/recu", recu)
            return app

        async def scenario(client):
            async with client.post("/recu", data=corps) as resp:
                return await resp.json()

        assert _jouer(fabrique, scenario) == {"octets": taille}

    def test_un_flux_nu_est_accepte(self):
        """Un ``StreamReader`` passé directement (sans ``.content``) marche aussi."""

        def fabrique():
            app = web.Application()

            async def recu(request):
                lu = await HB.read_body_bounded(request.content, 8 * MIO)
                return web.json_response({"octets": None if lu is None else len(lu)})

            app.router.add_post("/recu", recu)
            return app

        async def scenario(client):
            async with client.post("/recu", data=b"n" * (300 * KIO)) as resp:
                return await resp.json()

        assert _jouer(fabrique, scenario) == {"octets": 300 * KIO}

    def test_corps_vide_rend_des_octets_vides(self):
        """Un corps vide n'est PAS un dépassement : ``b""``, jamais ``None``."""

        async def scenario(client):
            async with client.get("/gros") as resp:
                return await HB.read_body_bounded(resp, 1024)

        assert _jouer(lambda: _app_get(b""), scenario) == b""


# ══════════════════════════ ② La borne est respectée ══════════════════════


class TestBorne:
    """Au-delà de la borne ⇒ ``None`` (refus explicite de l'appelant)."""

    def test_content_length_annonce_trop_grand_est_refuse(self):
        """Refus IMMÉDIAT, sans lire le corps (la longueur annoncée suffit)."""

        async def scenario(client):
            async with client.get("/gros") as resp:
                return await HB.read_body_bounded(resp, 4096)

        charge = b"x" * (8 * KIO)
        assert _jouer(lambda: _app_get(charge), scenario) is None

    def test_corps_chunked_au_dela_de_la_borne_est_refuse(self):
        """``chunked`` : aucune longueur annoncée ⇒ c'est le COMPTEUR qui borne."""
        total = 8 * 32 * KIO

        def fabrique():
            app = web.Application()

            async def flux(request):
                resp = web.StreamResponse()
                resp.enable_chunked_encoding()
                await resp.prepare(request)
                for _ in range(8):
                    await resp.write(b"x" * (32 * KIO))
                await resp.write_eof()
                return resp

            app.router.add_get("/flux", flux)
            return app

        async def scenario(client, limite):
            async with client.get("/flux") as resp:
                return await HB.read_body_bounded(resp, limite)

        assert _jouer(fabrique, lambda c: scenario(c, 4096)) is None
        assert _jouer(fabrique, lambda c: scenario(c, MIO)) == b"x" * total

    def test_borne_exacte_est_acceptee(self):
        """Un corps de EXACTEMENT ``limit`` octets passe (borne inclusive)."""
        charge = b"e" * (300 * KIO)

        async def scenario(client):
            async with client.get("/gros") as resp:
                return await HB.read_body_bounded(resp, len(charge))

        assert _jouer(lambda: _app_get(charge), scenario) == charge

    def test_borne_depassee_d_un_seul_octet_est_refusee(self):
        charge = b"e" * (300 * KIO)

        async def scenario(client):
            async with client.get("/gros") as resp:
                return await HB.read_body_bounded(resp, len(charge) - 1)

        assert _jouer(lambda: _app_get(charge), scenario) is None

    @pytest.mark.parametrize("limite", [None, "64", 64.0, True])
    def test_limite_non_entiere_refusee(self, limite):
        with pytest.raises(TypeError):
            asyncio.run(HB.read_body_bounded(object(), limite))

    def test_limite_negative_ou_morceau_nul_refuses(self):
        with pytest.raises(ValueError):
            asyncio.run(HB.read_body_bounded(object(), -1))
        with pytest.raises(ValueError):
            asyncio.run(HB.read_body_bounded(object(), 64, chunk_bytes=0))


# ═══════════════════════ ③ Source unique de la lecture ═════════════════════


SOURCES = (
    "aih/draw_tunnel.py",
    "aih/mcp_canvas.py",
    "aih/mcp_gateway.py",
)


def test_aucun_module_ne_lit_plus_le_flux_avec_read():
    """Garde-fou : ``StreamReader.read(n)`` tronque ⇒ interdit dans ces modules."""
    for chemin in SOURCES:
        texte = (PACKAGE_DIR / chemin).read_text(encoding="utf-8")
        assert ".content.read(" not in texte, chemin
        assert "http_body" in texte, chemin


def test_draw_tunnel_delegue_au_helper_commun():
    """``_read_all_bounded`` reste l'API du tunnel mais n'a plus de copie locale."""
    import inspect

    from aih import draw_tunnel as DT

    source = inspect.getsource(DT._read_all_bounded)
    assert "read_body_bounded" in source
    assert "iter_chunked" not in source

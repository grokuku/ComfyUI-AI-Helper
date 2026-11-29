"""Flux, écriture atomique, signature et quotas (``aih/web_fetch.py``) — 2b.

Serveurs LOCAUX uniquement (aucun accès Internet requis) :

  * un serveur aiohttp pour les cas « normaux » (plafond en flux, gzip, coupure
    en cours de flux, corps vide, HTTP 404, déduplication, quotas) ;
  * un serveur TCP BRUT pour le ``Content-Length`` MENTEUR (un serveur aiohttp
    refuse d'annoncer une longueur qu'il n'envoie pas).

La boucle locale est autorisée pour ces serveurs (``127.0.0.0/8`` retirée de la
politique) : toutes les autres plages restent refusées, donc les preuves de
refus gardent leur valeur.
"""

import asyncio
import ipaddress
import os
import shutil
import socket
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

pytest.importorskip("aiohttp")

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestServer  # noqa: E402

from aih import web_fetch as wf  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 1024
LIMIT = 64 * 1024  # plafond des tests : 64 Kio (rapide, même logique)


def _allow_loopback(monkeypatch):
    kept = tuple(n for n in wf.BLOCKED_NETWORKS if str(n) != "127.0.0.0/8")
    assert len(kept) == len(wf.BLOCKED_NETWORKS) - 1
    monkeypatch.setattr(wf, "BLOCKED_NETWORKS", kept)


def _app():
    async def png(request):
        return web.Response(
            body=PNG,
            headers={
                # Ces deux en-têtes sont POURRIS : ils doivent être ignorés
                # (extension et mime viennent de la signature magique).
                "Content-Type": "text/plain",
                "Content-Disposition": 'attachment; filename="evil.exe"',
            },
        )

    async def huge(request):
        # 2× le plafond, SANS Content-Length (chunked) : seul le compteur de
        # flux peut l'arrêter (M11).
        resp = web.StreamResponse()
        resp.enable_chunked_encoding()
        resp.content_type = "application/octet-stream"
        await resp.prepare(request)
        for _ in range(4):
            await resp.write(b"x" * LIMIT)
        await resp.write_eof()
        return resp

    async def gzip(request):
        return web.Response(body=b"\x1f\x8b" + b"x" * 64,
                            headers={"Content-Encoding": "gzip"})

    async def broken(request):
        resp = web.StreamResponse()
        resp.enable_chunked_encoding()
        await resp.prepare(request)
        await resp.write(PNG[:600])
        request.transport.close()  # coupure brutale en cours de flux
        return resp

    async def empty(request):
        return web.Response(body=b"")

    async def notfound(request):
        return web.Response(status=404, text="nope")

    app = web.Application()
    app.router.add_get("/png", png)
    app.router.add_get("/huge", huge)
    app.router.add_get("/gzip", gzip)
    app.router.add_get("/broken", broken)
    app.router.add_get("/empty", empty)
    app.router.add_get("/notfound", notfound)
    return app


async def _attempt(coro):
    """Rend ``FetchResult`` ou l'erreur typée (jamais d'exception non codée)."""
    try:
        return await coro
    except wf.WebFetchError as exc:
        return exc


def _run(tmp_dir, path="/png", **kwargs):
    """Démarre le serveur local, tente UN téléchargement, rend le résultat."""
    kwargs.setdefault("max_bytes", LIMIT)

    async def scenario():
        server = TestServer(_app(), host="127.0.0.1", port=0)
        await server.start_server()
        try:
            url = f"http://127.0.0.1:{server.port}{path}"
            return await _attempt(wf.fetch_to_directory(url, str(tmp_dir), **kwargs))
        finally:
            await server.close()

    return asyncio.run(scenario())


def _leftovers(tmp_dir):
    return sorted(p.name for p in Path(tmp_dir).iterdir())


# ── 1. Plafond appliqué PENDANT le flux ────────────────────────────────────

def test_stream_ceiling_enforced_without_content_length(monkeypatch, tmp_path):
    """4 × 64 Kio envoyés sans Content-Length ⇒ trop_gros (M11)."""
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/huge", max_bytes=LIMIT)
    assert isinstance(result, wf.WebFetchError), "sans Content-Length, le flux doit être coupé"
    assert result.code == "too_large"
    assert _leftovers(tmp_path) == [], "aucun fichier (ni .part) ne doit rester"


def test_content_length_over_ceiling_refused_before_stream(monkeypatch, tmp_path):
    """Content-Length menteur (1e9 annoncés, corps minuscule) ⇒ refus IMMÉDIAT (M12)."""
    _allow_loopback(monkeypatch)
    payload = (
        b"HTTP/1.1 200 OK\r\n"
        b"Content-Length: 999999999\r\n"
        b"Content-Type: application/octet-stream\r\n"
        b"Connection: close\r\n\r\n" + PNG
    )

    async def serve(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
        except Exception:
            pass
        try:
            writer.write(payload)
            await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def scenario():
        server = await asyncio.start_server(serve, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            return await _attempt(
                wf.fetch_to_directory(f"http://127.0.0.1:{port}/", str(tmp_path),
                                      max_bytes=LIMIT)
            )
        finally:
            server.close()
            await server.wait_closed()

    result = asyncio.run(scenario())
    assert isinstance(result, wf.WebFetchError), \
        "un Content-Length énorme doit être refusé SANS lire le corps (M12)"
    assert result.code == "too_large"
    assert _leftovers(tmp_path) == []


def test_raw_server_control_small_body_accepted(monkeypatch, tmp_path):
    """Contrôle négatif : le même serveur brut avec une longueur JUSTE passe."""
    _allow_loopback(monkeypatch)
    payload = (
        b"HTTP/1.1 200 OK\r\n"
        + f"Content-Length: {len(PNG)}\r\n".encode()
        + b"Connection: close\r\n\r\n" + PNG
    )

    async def serve(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
        except Exception:
            pass
        try:
            writer.write(payload)
            await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def scenario():
        server = await asyncio.start_server(serve, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            return await _attempt(
                wf.fetch_to_directory(f"http://127.0.0.1:{port}/", str(tmp_path),
                                      max_bytes=LIMIT)
            )
        finally:
            server.close()
            await server.wait_closed()

    result = asyncio.run(scenario())
    assert isinstance(result, wf.FetchResult), f"téléchargement attendu, obtenu {result}"
    assert result.size == len(PNG)


# ── 2. Encodage déclaré refusé ─────────────────────────────────────────────

def test_gzip_response_refused(monkeypatch, tmp_path):
    """Tout Content-Encoding déclaré est refusé (M13)."""
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/gzip")
    assert isinstance(result, wf.WebFetchError)
    assert result.code == "unsupported_encoding"
    assert _leftovers(tmp_path) == []


def test_request_asks_identity_encoding():
    """La requête impose Accept-Encoding: identity (aucune compression)."""
    assert wf._REQUEST_HEADERS["Accept-Encoding"] == "identity"


# ── 3. Échec en cours de flux : le .part disparaît ─────────────────────────

def test_part_file_removed_on_midstream_failure(monkeypatch, tmp_path):
    """Coupure réseau en plein flux ⇒ échec codé ET aucun .part résiduel (M14)."""
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/broken")
    assert isinstance(result, wf.WebFetchError)
    assert result.code == "fetch_error"
    assert _leftovers(tmp_path) == [], "le fichier .part doit être supprimé (M14)"


def test_empty_body_refused(monkeypatch, tmp_path):
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/empty")
    assert isinstance(result, wf.WebFetchError)
    assert result.code == "empty_body"
    assert _leftovers(tmp_path) == []


def test_http_error_keeps_status(monkeypatch, tmp_path):
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/notfound")
    assert isinstance(result, wf.WebFetchError)
    assert result.code == "http_error"
    assert result.status == 404, "le statut distant est conservé pour la route"


# ── 4. Écriture ATOMIQUE (os.replace) et nom issu de la signature ──────────

def test_atomic_replace_used_and_part_removed(monkeypatch, tmp_path):
    """Écriture en ``.part-<aléa>`` puis ``os.replace`` (jamais en direct) (M15)."""
    _allow_loopback(monkeypatch)
    real_replace = os.replace
    calls = []

    def spy(src, dst):
        calls.append((str(src), str(dst)))
        return real_replace(src, dst)

    monkeypatch.setattr(wf.os, "replace", spy)
    result = _run(tmp_path, "/png")
    assert isinstance(result, wf.FetchResult), f"téléchargement attendu, obtenu {result}"
    assert len(calls) == 1, f"un seul os.replace attendu, obtenu {calls} (M15)"
    src, dst = calls[0]
    assert os.path.basename(src).startswith(".part-"), "la source est un fichier .part"
    assert os.path.dirname(src) == os.path.dirname(dst) == str(tmp_path), \
        "écriture dans le dossier cible (jamais ailleurs)"
    assert os.path.basename(dst) == result.name
    assert (tmp_path / result.name).read_bytes() == PNG
    assert _leftovers(tmp_path) == [result.name], "aucun .part résiduel"


def test_name_comes_from_signature_not_content_disposition(monkeypatch, tmp_path):
    """Nom = ``<sha256[:16]><ext>`` d'après la signature (M16)."""
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/png")
    assert isinstance(result, wf.FetchResult)
    assert result.name.endswith(".png"), f"signature PNG attendue, obtenu {result.name}"
    assert len(result.name) == 16 + 4 and result.name[:16].isalnum()
    assert "evil" not in result.name, "Content-Disposition ignoré (M16)"
    assert result.mime == "image/png", f"mime de la LISTE BLANCHE, obtenu {result.mime}"
    # Le nom est bien dérivé du contenu.
    import hashlib
    assert result.name.startswith(hashlib.sha256(PNG).hexdigest()[:16])
    assert result.sha256 == hashlib.sha256(PNG).hexdigest(), "hash calculé pendant le flux"


def test_name_prefix_is_decorative_and_filtered(monkeypatch, tmp_path):
    """Le préfixe client est re-filtré : ni chemin, ni extension imposée."""
    _allow_loopback(monkeypatch)
    result = _run(tmp_path, "/png", name_prefix=wf.sanitize_name_prefix("../../Evil NAME.png"))
    assert isinstance(result, wf.FetchResult)
    assert "/" not in result.name and ".." not in result.name
    assert result.name.startswith("evilnamepng_"), f"préfixe filtré attendu, obtenu {result.name}"
    assert result.name.endswith(".png")


def test_sanitize_name_prefix_limits():
    assert wf.sanitize_name_prefix("a" * 100) == "a" * 48, "48 caractères maximum"
    assert wf.sanitize_name_prefix("ÉTÉ/../x") == "tx"
    assert wf.sanitize_name_prefix(None) == ""
    assert wf.sanitize_name_prefix(123) == ""


# ── 5. Quotas ──────────────────────────────────────────────────────────────

def test_total_quota_exceeded(monkeypatch, tmp_path):
    """Cumul du dossier cible au-delà du plafond ⇒ quota_exceeded."""
    _allow_loopback(monkeypatch)
    (tmp_path / "deja-la.bin").write_bytes(b"z" * 4096)
    result = _run(tmp_path, "/png", max_total_bytes=2048)
    assert isinstance(result, wf.WebFetchError)
    assert result.code == "quota_exceeded"
    assert _leftovers(tmp_path) == ["deja-la.bin"], "les fichiers existants restent intacts"


def test_disk_full_when_free_space_too_low(monkeypatch, tmp_path):
    """256 Mio libres minimum APRÈS écriture (shutil.disk_usage) ⇒ disk_full."""
    _allow_loopback(monkeypatch)

    class _Usage:
        free = 8 * 1024 * 1024  # 8 Mio : bien moins que le minimum requis

    monkeypatch.setattr(wf.shutil, "disk_usage", lambda path: _Usage())
    result = _run(tmp_path, "/png")
    assert isinstance(result, wf.WebFetchError)
    assert result.code == "disk_full"
    assert _leftovers(tmp_path) == []


def test_free_space_threshold_is_256_mib():
    assert wf.MIN_FREE_BYTES == 256 * 1024 * 1024
    assert wf.DEFAULT_MAX_BYTES == 32 * 1024 * 1024
    assert wf.DEFAULT_MAX_TOTAL_BYTES == 512 * 1024 * 1024


def test_directory_total_ignores_part_files(tmp_path):
    (tmp_path / "a.bin").write_bytes(b"x" * 100)
    (tmp_path / ".part-abc").write_bytes(b"x" * 500)
    assert wf.directory_total(str(tmp_path)) == 100


# ── 6. Déduplication ───────────────────────────────────────────────────────

def test_second_download_is_deduplicated(monkeypatch, tmp_path):
    _allow_loopback(monkeypatch)
    first = _run(tmp_path, "/png")
    assert isinstance(first, wf.FetchResult) and first.dedup is False
    stat_before = (tmp_path / first.name).stat().st_mtime_ns

    second = _run(tmp_path, "/png")
    assert isinstance(second, wf.FetchResult)
    assert second.name == first.name and second.dedup is True, "même nom+taille ⇒ dedup"
    assert (tmp_path / second.name).stat().st_mtime_ns == stat_before, \
        "aucune réécriture du fichier existant"
    assert _leftovers(tmp_path) == [first.name]


# ── 7. Signature magique et URL finale (unitaires) ─────────────────────────

@pytest.mark.parametrize("head,ext,mime", [
    (b"\x89PNG\r\n\x1a\nrest", ".png", "image/png"),
    (b"\xff\xd8\xff\xe0rest", ".jpg", "image/jpeg"),
    (b"RIFF\x24\x00\x00\x00WEBPVP8 ", ".webp", "image/webp"),
    (b"GIF89a...", ".gif", "image/gif"),
    (b"GIF87a...", ".gif", "image/gif"),
    (b"%PDF-1.7\n", ".pdf", "application/pdf"),
    (b"PK\x03\x04rest", ".zip", "application/zip"),
    (b"\x00\x00\x00\x18ftypmp42", ".mp4", "video/mp4"),
    (b"RIFF\x24\x00\x00\x00WAVEfmt ", ".wav", "audio/wav"),
    (b"fLaC\x00\x00\x00\x22", ".flac", "audio/flac"),
    (b"pas une signature connue", ".bin", "application/octet-stream"),
    (b"", ".bin", "application/octet-stream"),
])
def test_signature_table(head, ext, mime):
    assert wf.detect_signature(head) == (ext, mime)


def test_sniff_window_is_512_bytes():
    assert wf.SNIFF_BYTES == 512


def test_sanitize_final_url():
    long_url = "http://example.com/" + "a" * 400
    cleaned = wf.sanitize_final_url(long_url)
    assert len(cleaned) <= wf.FINAL_URL_MAX == 200
    assert cleaned.endswith("…"), "troncature signalée"
    assert wf.sanitize_final_url("http://ex.com/a\r\nb\x00c") == "http://ex.com/abc", \
        "caractères de contrôle retirés"
    assert wf.sanitize_final_url("http://ex.com/é") == "http://ex.com/%C3%A9", \
        "non-ASCII percent-encodé"
    assert wf.sanitize_final_url("http://ex.com/?a=1&b=2") == "http://ex.com/?a=1&b=2"


def test_chunk_size_is_64_kib():
    assert wf.CHUNK_SIZE == 64 * 1024, "lecture par blocs de 64 Kio (jamais globale)"


def test_timeouts_are_60s_total_and_20s_idle():
    assert wf.TOTAL_TIMEOUT_S == 60.0
    assert wf.SOCK_READ_TIMEOUT_S == 20.0

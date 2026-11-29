"""Politique anti-SSRF du pack (``aih/web_fetch.py``) — sous-phase 2a.

Ce fichier verrouille la politique SEULE (aucun téléchargement) :

  1. le TUPLE exact des réseaux refusés (IPv4 et IPv6 mêlés, source unique) ;
  2. la validation d'URL (schéma, longueur, identifiants, forme) ;
  3. le contrôle DNS de TOUTES les adresses en TOUT-OU-RIEN ;
  4. le DÉPLIAGE des formes IPv6 encapsulant de l'IPv4 (mapped, 6to4, Teredo,
     NAT64) : c'est l'IPv4 EFFECTIVE qui est contrôlée ;
  5. l'ÉPINGLAGE anti-rebinding (la connexion va sur l'IP validée, pas sur une
     seconde résolution DNS) ;
  6. les redirections manuelles (revalidation intégrale, ré-épinglage, refus du
     downgrade https → http, plafond de 3).

Chaque refus est prouvé par un cas explicite, et les mutants de la politique
sont tués nommément (voir ``test_web_fetch_mutants`` en fin de fichier pour la
correspondance mutant → test).
"""

import asyncio
import ipaddress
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


# ── Utilitaires ─────────────────────────────────────────────────────────────

def _allow_loopback(monkeypatch):
    """Autorise la boucle locale (les serveurs de test écoutent sur 127.0.0.x).

    Seul ``127.0.0.0/8`` est retiré : toutes les AUTRES plages restent en
    vigueur, donc les refus testés (10/8, 169.254/16, ::ffff:0:0/96…) gardent
    leur valeur de preuve.
    """
    kept = tuple(n for n in wf.BLOCKED_NETWORKS if str(n) != "127.0.0.0/8")
    assert len(kept) == len(wf.BLOCKED_NETWORKS) - 1
    monkeypatch.setattr(wf, "BLOCKED_NETWORKS", kept)


def _refusal(url):
    """Code d'erreur levé pour ``url`` (validation + résolution), ou ``None``."""
    try:
        wf.resolve_target(wf.validate_url(url))
    except wf.WebFetchError as exc:
        return exc.code
    return None


# ── 1. Tuple exact des réseaux refusés ─────────────────────────────────────

EXPECTED_V4 = [
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
    "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
    "224.0.0.0/4", "240.0.0.0/4",
]
EXPECTED_V6 = [
    "::/128", "::1/128", "::ffff:0:0/96", "64:ff9b::/96", "64:ff9b:1::/96",
    "100::/64", "2001::/32", "2001:db8::/32", "2002::/16", "fc00::/7",
    "fe80::/10", "fec0::/10", "ff00::/8",
]


def test_blocklist_contains_exactly_expected_networks():
    """Tuple UNIQUE, IPv4 et IPv6 mêlés, sans plage manquante ni ajoutée."""
    got = [str(n) for n in wf.BLOCKED_NETWORKS]
    assert got == EXPECTED_V4 + EXPECTED_V6, "tuple des réseaux refusés altéré"
    assert len(wf.BLOCKED_NETWORKS) == len(EXPECTED_V4) + len(EXPECTED_V6) == 28
    # Aucun doublon (un doublon masquerait une plage réellement absente).
    assert len(set(got)) == len(got)


def _probe(network):
    """Une adresse de la plage (jamais d'énumération : 240/4 = 268 M adresses)."""
    return network.network_address if network.num_addresses == 1 else network.network_address + 1


@pytest.mark.parametrize("cidr", ["240.0.0.0/4", "198.18.0.0/15", "192.0.0.0/24",
                                  "192.88.99.0/24", "100.64.0.0/10",
                                  "203.0.113.0/24", "198.51.100.0/24",
                                  "192.0.2.0/24", "0.0.0.0/8", "224.0.0.0/4"])
def test_blocklist_effective_for_ipv4_networks(cidr):
    """Chaque plage IPv4 est EFFECTIVE (sonde intérieure réellement refusée)."""
    network = ipaddress.ip_network(cidr)
    assert wf.blocked_network(_probe(network)) is not None, f"{cidr} n'est pas appliquée"


@pytest.mark.parametrize("cidr", ["fec0::/10", "ff00::/8", "100::/64",
                                  "2001:db8::/32", "fc00::/7", "fe80::/10"])
def test_blocklist_effective_for_ipv6_networks(cidr):
    """Chaque plage IPv6 est EFFECTIVE (y compris fec0::/10, site-local)."""
    network = ipaddress.ip_network(cidr)
    assert wf.blocked_network(_probe(network)) is not None, f"{cidr} n'est pas appliquée"


def test_public_addresses_are_allowed():
    """Contrôle négatif : sans lui, un tuple TOUJOURS-refusant passerait."""
    for ip in ("93.184.216.34", "8.8.8.8", "2606:4700::1111"):
        assert wf.blocked_network(ipaddress.ip_address(ip)) is None


# ── 2. Dépliage des formes IPv6 → IPv4 effective ───────────────────────────

def test_unfold_ipv4_mapped():
    """``::ffff:127.0.0.1`` se déplie en 127.0.0.1 (M9)."""
    addr = ipaddress.ip_address("::ffff:127.0.0.1")
    assert wf.effective_ipv4_addresses(addr) == (ipaddress.ip_address("127.0.0.1"),)


def test_unfold_sixtofour():
    """6to4 ``2002:7f00:1::`` → IPv4 encapsulée 127.0.0.1 (M7)."""
    addr = ipaddress.ip_address("2002:7f00:1::")
    assert wf.effective_ipv4_addresses(addr) == (ipaddress.ip_address("127.0.0.1"),)


def test_unfold_teredo():
    """Teredo ``2001::/32`` → serveur ET client (XOR 0xFFFF) (M8)."""
    addr = ipaddress.ip_address("2001:0:4136:e378:8000:63bf:3fff:fdd2")
    embedded = wf.effective_ipv4_addresses(addr)
    assert ipaddress.ip_address("65.54.227.120") in embedded, "serveur Teredo non déplié"
    assert ipaddress.ip_address("192.0.2.45") in embedded, "client Teredo (obfusqué) non déplié"


def test_unfold_nat64():
    """NAT64 ``64:ff9b::a9fe:a9fe`` → 169.254.169.254 (métadonnées cloud)."""
    for prefix in ("64:ff9b::", "64:ff9b:1::"):
        addr = ipaddress.ip_address(prefix + "a9fe:a9fe")
        assert wf.effective_ipv4_addresses(addr) == (
            ipaddress.ip_address("169.254.169.254"),
        ), f"{prefix} non déplié"


def test_unfold_native_ipv6_has_no_embedded_ipv4():
    assert wf.effective_ipv4_addresses(ipaddress.ip_address("2606:4700::1111")) == ()


def test_unfold_effective_ipv4_is_what_gets_blocked(monkeypatch):
    """Une IPv6 PUBLIQUE encapsulant une IPv4 privée est refusée (tout-ou-rien).

    ``2001:0:4136:e378:8000:63bf:3fff:fdd2`` (Teredo) n'est pas, en soi, dans
    ``2001::/32``… si : elle y est. On neutralise donc la plage littérale pour
    prouver que c'est bien l'IPv4 EFFECTIVE (192.0.2.x) qui déclenche le refus,
    et non la seule correspondance IPv6.
    """
    kept = tuple(
        n for n in wf.BLOCKED_NETWORKS if str(n) not in ("2001::/32", "2001:db8::/32")
    )
    monkeypatch.setattr(wf, "BLOCKED_NETWORKS", kept)
    monkeypatch.setattr(
        socket, "getaddrinfo",
        lambda *a, **k: [(socket.AF_INET6, socket.SOCK_STREAM, 6, "",
                          ("2001:0:4136:e378:8000:63bf:3fff:fdd2", 0, 0, 0))],
    )
    assert _refusal("http://teredo.example.test/") == "web_blocked_url"


# ── 3. Cas explicites exigés ───────────────────────────────────────────────

@pytest.mark.parametrize("url,code", [
    ("http://[::ffff:127.0.0.1]/", "web_blocked_url"),
    ("http://[2002:7f00:1::]/", "web_blocked_url"),
    ("http://[64:ff9b::a9fe:a9fe]/", "web_blocked_url"),
    ("http://169.254.169.254/", "web_blocked_url"),
    ("http://0x7f.1/", "web_blocked_url"),
    ("http://10.0.0.1/", "web_blocked_url"),
    ("http://[fe80::1]/", "web_blocked_url"),
    ("http://127.0.0.1/", "web_blocked_url"),
    ("http://[::1]/", "web_blocked_url"),
    ("http://192.168.1.1/", "web_blocked_url"),
    ("http://[fc00::1]/", "web_blocked_url"),
    ("file:///etc/passwd", "scheme_forbidden"),
    ("ftp://example.com/x", "scheme_forbidden"),
    ("gopher://example.com/", "scheme_forbidden"),
    ("http://user:pass@example.com/", "web_blocked_url"),
    ("http://user@example.com/", "web_blocked_url"),
    ("http://[::1", "invalid_url"),
    ("http://example.com:99999/", "invalid_url"),
    ("http://", "invalid_url"),
    ("", "invalid_url"),
])
def test_explicit_refusals(url, code):
    """Chaque URL piégée est refusée avec SON code, sans réseau."""
    assert _refusal(url) == code


def test_url_length_limit_is_2048():
    base = "http://example.com/"
    ok = base + "a" * (2048 - len(base))
    assert len(ok) == 2048
    assert wf.validate_url(ok).host == "example.com", "2048 caractères acceptés"
    too_long = base + "a" * (2049 - len(base))
    with pytest.raises(wf.WebFetchError) as err:
        wf.validate_url(too_long)
    assert err.value.code == "invalid_url"


def test_control_characters_refused():
    with pytest.raises(wf.WebFetchError) as err:
        wf.validate_url("http://example.com/\r\nHost: evil")
    assert err.value.code == "invalid_url"


def test_valid_url_parsed():
    target = wf.validate_url("  HTTPS://Example.COM/Path?q=1  ")
    assert target.scheme == "https"
    assert target.host == "example.com", "hôte normalisé en minuscules"
    assert target.port == 443, "port par défaut selon le schéma"


# ── 4. DNS : TOUTES les adresses, TOUT-OU-RIEN ─────────────────────────────

def _stub_dns(monkeypatch, addresses):
    calls = []

    def fake_getaddrinfo(host, port, *args, **kwargs):
        calls.append((host, port))
        return [
            (socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "",
             (ip, port, 0, 0) if ":" in ip else (ip, port))
            for ip in addresses
        ]

    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
    return calls


def test_dns_all_or_nothing_mixed_answer_refused(monkeypatch):
    """UNE adresse privée au milieu d'adresses publiques ⇒ refus GLOBAL (M6)."""
    calls = _stub_dns(monkeypatch, ["93.184.216.34", "127.0.0.1"])
    assert _refusal("http://mixed.example.test/") == "web_blocked_url"
    assert calls == [("mixed.example.test", 80)], "une seule résolution, décision globale"


def test_dns_all_or_nothing_order_independent(monkeypatch):
    _stub_dns(monkeypatch, ["127.0.0.1", "93.184.216.34"])
    assert _refusal("http://mixed.example.test/") == "web_blocked_url"


def test_dns_all_public_allowed(monkeypatch):
    _stub_dns(monkeypatch, ["93.184.216.34", "8.8.8.8"])
    pinned = wf.resolve_target(wf.validate_url("http://ok.example.test/"))
    assert [str(a) for a in pinned.addresses] == ["93.184.216.34", "8.8.8.8"]


def test_dns_failure_is_dns_failed(monkeypatch):
    def boom(*args, **kwargs):
        raise socket.gaierror(-2, "name or service not known")

    monkeypatch.setattr(socket, "getaddrinfo", boom)
    assert _refusal("http://nx.example.test/") == "dns_failed"


def test_dns_empty_answer_is_dns_failed(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [])
    assert _refusal("http://empty.example.test/") == "dns_failed"


def test_ip_literal_does_no_dns(monkeypatch):
    """Une IP littérale n'appelle JAMAIS getaddrinfo (preuve de non-réseau)."""
    def boom(*args, **kwargs):
        raise AssertionError("getaddrinfo ne doit pas être appelé pour une IP littérale")

    monkeypatch.setattr(socket, "getaddrinfo", boom)
    assert _refusal("http://169.254.169.254/") == "web_blocked_url"
    assert _refusal("http://10.0.0.1/") == "web_blocked_url"


# ── 5. Épinglage anti-rebinding ────────────────────────────────────────────

def test_pinned_resolver_returns_validated_address_only():
    pinned = wf.PinnedResolver("ex.test", [ipaddress.ip_address("93.184.216.34")])
    records = asyncio.run(pinned.resolve("ex.test", 443, socket.AF_UNSPEC))
    assert [r["host"] for r in records] == ["93.184.216.34"]
    assert records[0]["hostname"] == "ex.test", "le NOM reste porté (TLS/SNI)"
    with pytest.raises(OSError):
        asyncio.run(pinned.resolve("autre.test", 443, socket.AF_UNSPEC))
    asyncio.run(pinned.close())


def test_pinned_resolver_family_filter():
    """Une adresse d'une autre famille n'est jamais « inventée » (OSError)."""
    pinned = wf.PinnedResolver("ex.test", [ipaddress.ip_address("2606:4700::1111")])
    with pytest.raises(OSError):
        asyncio.run(pinned.resolve("ex.test", 443, socket.AF_INET))
    records = asyncio.run(pinned.resolve("ex.test", 443, socket.AF_INET6))
    assert records[0]["family"] == socket.AF_INET6


def _body_app(body):
    async def handler(request):
        return web.Response(body=body, headers={"Content-Type": "text/plain"})

    app = web.Application()
    app.router.add_get("/", handler)
    return app


def _rebinding_stub(calls, first="127.0.0.1", later="127.0.0.2"):
    """getaddrinfo qui CHANGE de réponse après le premier appel (rebinding)."""

    def fake_getaddrinfo(host, port, *args, **kwargs):
        calls.append((host, port))
        ip = first if len(calls) == 1 else later
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]

    return fake_getaddrinfo


def test_pinning_blocks_dns_rebinding(monkeypatch, tmp_path):
    """Une SECONDE résolution ne peut pas détourner la connexion (M10).

    La validation DNS rend 127.0.0.1 (serveur A) ; toute résolution ULTÉRIEURE
    rend 127.0.0.2 (serveur B, « attaquant »). Avec l'épinglage, la connexion
    va sur A et getaddrinfo n'est appelé QU'UNE fois ; sans épinglage, aiohttp
    re-résout, obtient B, et le corps prouve le détour.
    """
    _allow_loopback(monkeypatch)
    calls = []
    monkeypatch.setattr(socket, "getaddrinfo", _rebinding_stub(calls))

    async def scenario():
        server_a = TestServer(_body_app(b"AAAA"), host="127.0.0.1", port=0)
        await server_a.start_server()
        port = server_a.port
        server_b = TestServer(_body_app(b"BBBB"), host="127.0.0.2", port=port)
        await server_b.start_server()
        try:
            result = await wf.fetch_to_directory(
                f"http://pin.example.test:{port}/", str(tmp_path), max_bytes=1 << 20
            )
            return (tmp_path / result.name).read_bytes()
        finally:
            await server_b.close()
            await server_a.close()

    data = asyncio.run(scenario())
    assert data == b"AAAA", "la connexion doit aller sur l'IP VALIDÉE (127.0.0.1) (M10)"
    assert len(calls) == 1, "une seule résolution DNS (aucune re-résolution aiohttp) (M10)"


# ── 6. Redirections ────────────────────────────────────────────────────────

def test_redirect_to_private_address_refused(monkeypatch, tmp_path):
    """302 vers ``http://10.0.0.1/`` refusé — et aucune connexion vers la cible."""
    _allow_loopback(monkeypatch)

    async def handler(request):
        raise web.HTTPFound("http://10.0.0.1/evil")

    async def scenario():
        app = web.Application()
        app.router.add_get("/", handler)
        server = TestServer(app, host="127.0.0.1", port=0)
        await server.start_server()
        try:
            with pytest.raises(wf.WebFetchError) as err:
                await wf.fetch_to_directory(
                    f"http://127.0.0.1:{server.port}/", str(tmp_path), max_bytes=1 << 20
                )
        finally:
            await server.close()
        return err.value

    error = asyncio.run(scenario())
    assert error.code == "web_blocked_url"
    assert "10.0.0.0/8" in error.message
    assert not list(tmp_path.iterdir()), "aucun fichier écrit (ni .part, ni final)"


def test_redirect_downgrade_refused_without_network():
    """https → http : refus AVANT toute connexion à la nouvelle cible."""
    with pytest.raises(wf.WebFetchError) as err:
        wf.check_redirect("https", "http://example.com/x", "https://example.com/")
    assert err.value.code == "web_blocked_url"


def test_redirect_relative_location_resolved():
    target = wf.check_redirect("https", "/next?a=1", "https://example.com/base/")
    assert target.url == "https://example.com/next?a=1"
    assert target.scheme == "https"


def test_redirect_scheme_forbidden_on_location():
    with pytest.raises(wf.WebFetchError) as err:
        wf.check_redirect("http", "file:///etc/passwd", "http://example.com/")
    assert err.value.code == "scheme_forbidden"


def test_redirect_credentials_forbidden_on_location():
    with pytest.raises(wf.WebFetchError) as err:
        wf.check_redirect("http", "http://u:p@example.com/", "http://example.com/")
    assert err.value.code == "web_blocked_url"


def test_too_many_redirects(monkeypatch, tmp_path):
    """Le plafond de 3 redirections est appliqué (la 4ᵉ est refusée)."""
    _allow_loopback(monkeypatch)

    async def handler(request):
        raise web.HTTPFound("/encore")

    async def scenario():
        app = web.Application()
        app.router.add_get("/encore", handler)
        server = TestServer(app, host="127.0.0.1", port=0)
        await server.start_server()
        try:
            with pytest.raises(wf.WebFetchError) as err:
                await wf.fetch_to_directory(
                    f"http://127.0.0.1:{server.port}/encore", str(tmp_path), max_bytes=1 << 20
                )
        finally:
            await server.close()
        return err.value

    assert asyncio.run(scenario()).code == "too_many_redirects"


def test_cross_host_redirect_is_revalidated(monkeypatch, tmp_path):
    """Une redirection vers un hôte INTERDIT est revalidée par la politique."""
    _allow_loopback(monkeypatch)

    async def handler(request):
        raise web.HTTPFound("http://[::ffff:127.0.0.1]/")

    async def scenario():
        app = web.Application()
        app.router.add_get("/", handler)
        server = TestServer(app, host="127.0.0.1", port=0)
        await server.start_server()
        try:
            with pytest.raises(wf.WebFetchError) as err:
                await wf.fetch_to_directory(
                    f"http://127.0.0.1:{server.port}/", str(tmp_path), max_bytes=1 << 20
                )
        finally:
            await server.close()
        return err.value

    assert asyncio.run(scenario()).code == "web_blocked_url"


def test_error_codes_are_stable_strings():
    """Le contrat de codes ne dérive pas (relayé tel quel par la route)."""
    for code in ("invalid_url", "scheme_forbidden", "web_blocked_url", "dns_failed",
                 "too_many_redirects", "unsupported_encoding", "fetch_timeout",
                 "fetch_error", "too_large", "empty_body"):
        assert wf.WebFetchError(code).code == code, f"code {code} non stable"
    err = wf.WebFetchError("http_error", "HTTP 404", status=404)
    assert err.code == "http_error" and err.status == 404, "http_error porte le statut"
    assert str(err) == "HTTP 404", "message conservé pour le log"

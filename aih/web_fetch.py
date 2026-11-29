# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""web_fetch.py — politique anti-SSRF et téléchargement HTTP du pack.

Rôle
----
Cœur PUR (aucune dépendance ComfyUI) du téléchargement de fichiers demandé
par Blobby : ``POST /aih/blobby/download`` (voir ``aih/routes.py``) résout la
DESTINATION depuis un enum serveur puis délègue ici. Le fichier atterrit donc
DANS le process Python du pack, là où ComfyUI peut l'utiliser (``input/``) —
jamais via un double transfert backend → pack.

⚠️ BARRIÈRE PRODUIT, PAS FRONTIÈRE DE SÉCURITÉ
----------------------------------------------
Le pack n'a AUCUNE authentification applicative (décision produit : la
protection est assurée en amont par le reverse-proxy Caddy/Authentik placé
devant ComfyUI). Le drapeau ``blobbyWebDownload`` de ``blobby.json`` est donc
une barrière PRODUIT (opt-in explicite, défaut faux, fail-closed) : tout
client capable de joindre ComfyUI en direct (localhost, LAN, port 8188 exposé)
peut le mettre à vrai via ``POST /aih/blobby/save``. La vraie mitigation est
STRUCTURELLE et vit ici :

  * aucun chemin fourni par le client — la destination est un enum serveur,
    le nom est dérivé du SHA-256 du contenu ;
  * toute destination réseau passe la politique SSRF ci-dessous (adresses
    privées / loopback / métadonnées cloud / IPv4 encapsulée refusées) ;
  * plafonds durs (octets, cumul du dossier, espace libre résiduel).

Politique SSRF (résumé)
-----------------------
1. ``http``/``https`` uniquement, URL ≤ 2048 caractères, identifiants
   embarqués (``user:pass@``) refusés, URL re-parsable exigée ;
2. DNS (``getaddrinfo``, AF_UNSPEC) puis contrôle de TOUTES les adresses
   résolues — TOUT-OU-RIEN : une seule adresse interdite invalide la requête ;
3. les formes IPv6 encapsulant de l'IPv4 sont DÉPLIÉES avant contrôle
   (IPv4-mapped ``::ffff:0:0/96``, 6to4 ``2002::/16``, Teredo ``2001::/32``,
   NAT64 ``64:ff9b::/96`` et ``64:ff9b:1::/96``) : c'est l'IPv4 EFFECTIVE qui
   est contrôlée, pas seulement le littéral IPv6 ;
4. ÉPINGLAGE anti-rebinding : la connexion TCP se fait sur l'adresse VALIDÉE
   (``aiohttp.abc.AbstractResolver`` statique passé au ``TCPConnector``), l'URL
   conservant le nom pour TLS/SNI — une seconde résolution DNS ne peut pas
   détourner la connexion ;
5. redirections suivies MANUELLEMENT (3 maximum), chaque ``Location`` étant
   revalidée intégralement et ré-épinglée ; downgrade ``https`` → ``http``
   refusé.

Téléchargement (résumé)
-----------------------
``Accept-Encoding: identity`` (tout encodage déclaré ⇒ ``unsupported_encoding``),
``Content-Length`` pré-vérifié puis compteur sur ``iter_chunked(64 Kio)`` —
jamais de lecture globale —, timeout total 60 s / inactivité 20 s, signature
magique sur les 512 premiers octets (extension et mime issus d'une LISTE
BLANCHE, jamais de ``Content-Type``/``Content-Disposition``), écriture
``.part-<aléa>`` puis ``os.replace`` vers ``<sha256[:16]><ext>`` (hash calculé
pendant le flux), ``.part`` supprimé quelle que soit la cause de l'échec.

Écritures disque via ``asyncio.to_thread`` : ``aiofiles`` n'est pas installé
dans l'environnement ComfyUI cible.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import logging
import os
import re
import secrets
import shutil
import socket
from dataclasses import dataclass
from typing import Sequence, Tuple
from urllib.parse import quote, urljoin, urlsplit

import aiohttp

logger = logging.getLogger(__name__)

# ─── Plafonds et bornes (défauts ; les réglages serveur peuvent les abaisser) ─
DEFAULT_MAX_BYTES = 32 * 1024 * 1024            # 32 Mio par fichier
DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024     # 512 Mio cumulés par dossier
MIN_FREE_BYTES = 256 * 1024 * 1024              # 256 Mio libres après écriture
MAX_BYTES_CEILING = 512 * 1024 * 1024           # garde-fou sur les réglages
MAX_TOTAL_CEILING = 8 * 1024 * 1024 * 1024      # garde-fou sur les réglages

CHUNK_SIZE = 64 * 1024                          # bloc de lecture (jamais global)
SNIFF_BYTES = 512                               # fenêtre de signature magique
MAX_URL_LENGTH = 2048
MAX_REDIRECTS = 3
TOTAL_TIMEOUT_S = 60.0
SOCK_READ_TIMEOUT_S = 20.0
CONNECT_TIMEOUT_S = 10.0
FINAL_URL_MAX = 200                             # final_url exposée (tronquée)
_DISK_CHECK_EVERY = 1024 * 1024                 # contrôle d'espace tous les Mio
_NAME_PREFIX_MAX = 48

_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_ALLOWED_SCHEMES = ("http", "https")
_DEFAULT_PORTS = {"http": 80, "https": 443}
_REQUEST_HEADERS = {
    "Accept-Encoding": "identity",
    "Accept": "*/*",
    "User-Agent": "ComfyUI-AI-Helper-Blobby/1.0",
}


# ─── Erreurs typées ─────────────────────────────────────────────────────────-

class WebFetchError(Exception):
    """Échec de récupération, TOUJOURS porteur d'un code stable.

    ``code`` fait partie du contrat (relayé tel quel par la route, réinjecté
    au LLM). ``status`` n'est renseigné que pour ``http_error`` (statut HTTP
    distant), jamais recopié ailleurs.
    """

    def __init__(self, code: str, message: str = "", *, status: int | None = None):
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.status = status

    def __str__(self) -> str:
        return self.message


# ─── Tuple des réseaux refusés (IPv4 et IPv6 mêlés, source unique) ──────────

BLOCKED_NETWORKS_V4: Tuple[str, ...] = (
    "0.0.0.0/8",          # « ce réseau »
    "10.0.0.0/8",         # RFC1918
    "100.64.0.0/10",      # CGNAT (RFC6598)
    "127.0.0.0/8",        # loopback
    "169.254.0.0/16",     # link-local / métadonnées cloud (169.254.169.254)
    "172.16.0.0/12",      # RFC1918
    "192.0.0.0/24",       # IETF protocol assignments
    "192.0.2.0/24",       # TEST-NET-1
    "192.88.99.0/24",     # 6to4 relay anycast
    "192.168.0.0/16",     # RFC1918
    "198.18.0.0/15",      # bancs d'essai / benchmarking
    "198.51.100.0/24",    # TEST-NET-2
    "203.0.113.0/24",     # TEST-NET-3
    "224.0.0.0/4",        # multicast
    "240.0.0.0/4",        # réservé + broadcast (255.255.255.255)
)

BLOCKED_NETWORKS_V6: Tuple[str, ...] = (
    "::/128",             # adresse non spécifiée
    "::1/128",            # loopback
    "::ffff:0:0/96",      # IPv4-mapped
    "64:ff9b::/96",       # NAT64 (well-known)
    "64:ff9b:1::/96",     # NAT64 (local-use)
    "100::/64",           # discard-only
    "2001::/32",          # Teredo
    "2001:db8::/32",      # documentation
    "2002::/16",          # 6to4
    "fc00::/7",           # unique local
    "fe80::/10",          # link-local
    "fec0::/10",          # site-local (déprécié)
    "ff00::/8",           # multicast
)

# Un SEUL tuple de réseaux, IPv4 et IPv6 mêlés : toute vérification itère
# dessus, sans branche parallèle où une plage pourrait être oubliée.
BLOCKED_NETWORKS: Tuple[ipaddress._BaseNetwork, ...] = tuple(
    ipaddress.ip_network(net) for net in (BLOCKED_NETWORKS_V4 + BLOCKED_NETWORKS_V6)
)

_NAT64_NETWORKS = tuple(
    ipaddress.ip_network(net) for net in ("64:ff9b::/96", "64:ff9b:1::/96")
)


def blocked_network(address: ipaddress._BaseAddress):
    """Réseau interdit contenant ``address`` (``None`` si l'adresse est permise).

    Le tuple est lu à CHAQUE appel (nom global) : une politique patchée en
    test, ou resserrée plus tard, prend effet immédiatement.
    """
    version = address.version
    for network in BLOCKED_NETWORKS:
        if network.version != version:
            continue
        if address in network:
            return network
    return None


def effective_ipv4_addresses(address) -> Tuple[ipaddress.IPv4Address, ...]:
    """IPv4 réellement joignable derrière ``address`` (dépliage des formes IPv6).

    - IPv4                → elle-même ;
    - IPv4-mapped         → ``::ffff:0:0/96`` → IPv4 encapsulée ;
    - 6to4                → ``2002::/16``    → IPv4 encapsulée (bits 16-48) ;
    - Teredo              → ``2001::/32``    → serveur ET client (XOR 0xFFFF) ;
    - NAT64               → ``64:ff9b::/96`` et ``64:ff9b:1::/96`` → 32 derniers
      bits.

    Un tuple vide signifie « pas d'IPv4 sous-jacente » (IPv6 natif).
    """
    if address.version == 4:
        return (address,)

    found = []
    mapped = getattr(address, "ipv4_mapped", None)
    if mapped is not None:
        found.append(mapped)
    sixtofour = getattr(address, "sixtofour", None)
    if sixtofour is not None:
        found.append(sixtofour)
    teredo = getattr(address, "teredo", None)
    if teredo:
        # (serveur Teredo, client obfusqué) : les DEUX sont contrôlées.
        found.extend(list(teredo))
    for network in _NAT64_NETWORKS:
        if address in network:
            found.append(ipaddress.IPv4Address(address.packed[-4:]))
            break
    # Déduplication en conservant l'ordre (tuple trié = sortie déterministe).
    unique = []
    for addr in found:
        if addr not in unique:
            unique.append(addr)
    return tuple(unique)


# ─── Validation d'URL ───────────────────────────────────────────────────────

@dataclass(frozen=True)
class Target:
    """URL validée (aucune résolution DNS encore effectuée)."""

    url: str
    scheme: str
    host: str
    port: int


@dataclass(frozen=True)
class PinnedTarget:
    """URL validée + adresses contrôlées : la connexion est ÉPINGLÉE dessus."""

    url: str
    scheme: str
    host: str
    port: int
    addresses: Tuple[ipaddress._BaseAddress, ...]

    @property
    def pinned_ip(self) -> str:
        return str(self.addresses[0]) if self.addresses else ""


def _parse_literal_ip(host: str):
    """IP littérale si ``host`` en est une (zone IPv6 ``%eth0`` retirée)."""
    try:
        return ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return None


def validate_url(raw) -> Target:
    """Valide une URL AVANT tout accès réseau (schéma, forme, identifiants)."""
    if not isinstance(raw, str):
        raise WebFetchError("invalid_url", "URL absente ou non textuelle")
    url = raw.strip()
    if not url:
        raise WebFetchError("invalid_url", "URL vide")
    if len(url) > MAX_URL_LENGTH:
        raise WebFetchError(
            "invalid_url", f"URL trop longue ({len(url)} > {MAX_URL_LENGTH} caractères)"
        )
    # Caractères de contrôle / espaces : une URL valide n'en contient aucun
    # (un espace ou un CR/LF peut servir à déguiser un en-tête ou un hôte).
    if any(ord(ch) < 0x21 or ord(ch) == 0x7F for ch in url):
        raise WebFetchError("invalid_url", "URL contenant un caractère interdit")
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise WebFetchError("invalid_url", f"URL illisible : {exc}") from exc

    scheme = (parts.scheme or "").lower()
    if scheme not in _ALLOWED_SCHEMES:
        raise WebFetchError(
            "scheme_forbidden", f"schéma « {scheme or '(absent)'} » interdit (http/https seulement)"
        )
    if not parts.netloc:
        raise WebFetchError("invalid_url", "URL sans hôte")
    # Identifiants embarqués : jamais transmis, jamais journalisés.
    if "@" in parts.netloc or parts.username is not None or parts.password is not None:
        raise WebFetchError(
            "web_blocked_url", "identifiants embarqués (user:pass@) interdits dans l'URL"
        )
    host = (parts.hostname or "").strip()
    if not host:
        raise WebFetchError("invalid_url", "URL sans hôte exploitable")
    try:
        port = parts.port
    except ValueError as exc:
        raise WebFetchError("invalid_url", f"port invalide : {exc}") from exc
    if port is None:
        port = _DEFAULT_PORTS[scheme]
    if not 0 < port < 65536:
        raise WebFetchError("invalid_url", f"port hors bornes : {port}")
    return Target(url=url, scheme=scheme, host=host.lower(), port=port)


def resolve_target(target: Target) -> PinnedTarget:
    """Résout le nom puis contrôle TOUTES les adresses (tout-ou-rien).

    Une seule adresse interdite ⇒ refus GLOBAL : une réponse DNS mélangeant
    une adresse publique et une adresse privée (rebinding « partiel ») ne
    permet jamais d'atteindre la privée.
    """
    literal = _parse_literal_ip(target.host)
    if literal is not None:
        addresses: list = [literal]
    else:
        try:
            infos = socket.getaddrinfo(
                target.host, target.port, socket.AF_UNSPEC, socket.SOCK_STREAM
            )
        except (socket.gaierror, UnicodeError, OSError) as exc:
            raise WebFetchError("dns_failed", f"résolution DNS impossible : {exc}") from exc
        addresses = []
        for info in infos or ():
            try:
                addr = ipaddress.ip_address(str(info[4][0]).split("%")[0])
            except (ValueError, IndexError, TypeError):
                continue
            if addr not in addresses:
                addresses.append(addr)
        if not addresses:
            raise WebFetchError("dns_failed", "aucune adresse résolue pour cet hôte")

    for address in addresses:
        network = blocked_network(address)
        if network is not None:
            raise WebFetchError(
                "web_blocked_url", f"adresse refusée par la politique SSRF ({network})"
            )
        for embedded in effective_ipv4_addresses(address):
            embedded_network = blocked_network(embedded)
            if embedded_network is not None:
                raise WebFetchError(
                    "web_blocked_url",
                    f"adresse IPv4 effective refusée par la politique SSRF ({embedded_network})",
                )
    return PinnedTarget(
        url=target.url,
        scheme=target.scheme,
        host=target.host,
        port=target.port,
        addresses=tuple(addresses),
    )


def check_redirect(previous_scheme: str, location: str, base_url: str) -> Target:
    """Valide une redirection SANS réseau : schéma, identifiants, downgrade.

    Le ``Location`` est résolu relativement à l'URL courante, puis soumis à la
    MÊME validation que l'URL initiale (aucun passe-droit) ; le passage
    ``https`` → ``http`` est refusé (perte de confidentialité en cours de
    route).
    """
    try:
        next_url = urljoin(base_url, str(location or "").strip())
    except ValueError as exc:
        raise WebFetchError("invalid_url", f"redirection illisible : {exc}") from exc
    if not next_url:
        raise WebFetchError("invalid_url", "redirection sans destination")
    target = validate_url(next_url)
    if previous_scheme == "https" and target.scheme == "http":
        raise WebFetchError(
            "web_blocked_url", "downgrade https → http refusé sur redirection"
        )
    return target


# ─── Résolveur statique : la connexion va sur l'IP VALIDÉE ─────────────────

class PinnedResolver(aiohttp.abc.AbstractResolver):
    """Résolveur à adresse unique déjà validée (anti-rebinding DNS).

    aiohttp appelle ``resolve()`` au moment de connecter : on rend l'adresse
    contrôlée par ``resolve_target``, jamais une nouvelle réponse DNS. L'URL
    garde le nom, donc TLS/SNI et ``Host`` restent corrects.
    """

    def __init__(self, host: str, addresses: Sequence[ipaddress._BaseAddress]):
        self._host = host
        self._addresses = tuple(addresses)

    def _records(self, port: int, family) -> list:
        records = []
        for address in self._addresses:
            wanted = socket.AF_INET if address.version == 4 else socket.AF_INET6
            if family not in (socket.AF_UNSPEC, wanted):
                continue
            records.append(
                {
                    "hostname": self._host,
                    "host": str(address),
                    "port": port,
                    "family": wanted,
                    "proto": 0,
                    "flags": 0,
                }
            )
        return records

    async def resolve(self, host: str, port: int = 0, family=socket.AF_INET) -> list:
        if str(host).lower() != self._host:
            raise OSError(f"résolveur épinglé : hôte inattendu {host!r}")
        records = self._records(port, family)
        if not records:
            raise OSError("résolveur épinglé : aucune adresse pour cette famille")
        return records

    async def close(self) -> None:
        return None


def build_session(pinned: PinnedTarget) -> aiohttp.ClientSession:
    """Session aiohttp ÉPINGLÉE sur les adresses validées de ``pinned``."""
    connector = aiohttp.TCPConnector(
        resolver=PinnedResolver(pinned.host, pinned.addresses),
        use_dns_cache=False,
        force_close=True,
        ttl_dns_cache=0,
    )
    timeout = aiohttp.ClientTimeout(
        total=TOTAL_TIMEOUT_S,
        sock_read=SOCK_READ_TIMEOUT_S,
        sock_connect=CONNECT_TIMEOUT_S,
    )
    # auto_decompress=False : le corps n'est jamais décompressé en douce ; tout
    # Content-Encoding déclaré est refusé par la politique (unsupported_encoding).
    return aiohttp.ClientSession(
        connector=connector, timeout=timeout, trust_env=False, auto_decompress=False
    )


# ─── Signature magique → extension + mime (liste blanche) ──────────────────

_SIGNATURES = (
    (b"\x89PNG\r\n\x1a\n", ".png", "image/png"),
    (b"\xff\xd8\xff", ".jpg", "image/jpeg"),
    (b"GIF87a", ".gif", "image/gif"),
    (b"GIF89a", ".gif", "image/gif"),
    (b"%PDF-", ".pdf", "application/pdf"),
    (b"fLaC", ".flac", "audio/flac"),
    (b"PK\x03\x04", ".zip", "application/zip"),
    (b"PK\x05\x06", ".zip", "application/zip"),
    (b"PK\x07\x08", ".zip", "application/zip"),
)
_FALLBACK_SIGNATURE = (".bin", "application/octet-stream")


def detect_signature(head: bytes) -> Tuple[str, str]:
    """``(extension, mime)`` depuis les 512 premiers octets.

    Le ``Content-Type`` et le ``Content-Disposition`` distants ne sont JAMAIS
    utilisés : ils sont contrôlés par le serveur visité (renommage/extension
    piégée) alors que la signature magique fait foi.
    """
    head = head or b""
    for magic, ext, mime in _SIGNATURES:
        if head.startswith(magic):
            return ext, mime
    if len(head) >= 12 and head[:4] == b"RIFF":
        if head[8:12] == b"WEBP":
            return ".webp", "image/webp"
        if head[8:12] == b"WAVE":
            return ".wav", "audio/wav"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return ".mp4", "video/mp4"
    return _FALLBACK_SIGNATURE


# ─── Petits utilitaires (tous appelés via asyncio.to_thread) ────────────────

def sanitize_name_prefix(raw) -> str:
    """Préfixe décoratif re-filtré : ``^[a-z0-9_-]{0,48}$`` (sinon vide).

    Un nom fourni par le client ne peut donc ni changer le dossier, ni
    introduire un ``..``, ni imposer une extension : il ne fait que préfixer
    le nom dérivé du hash.
    """
    if not isinstance(raw, str):
        return ""
    return re.sub(r"[^a-z0-9_-]", "", raw.strip().lower())[:_NAME_PREFIX_MAX]


def sanitize_final_url(url) -> str:
    """URL finale exposée : contrôles retirés, non-ASCII percent-encodé, ≤ 200."""
    text = "".join(ch for ch in str(url or "") if ord(ch) >= 0x20 and ord(ch) != 0x7F)
    text = quote(text, safe=":/?#[]@!$&'()*+,;=%~._-")
    if len(text) > FINAL_URL_MAX:
        text = text[: FINAL_URL_MAX - 1] + "…"
    return text


def directory_total(directory: str) -> int:
    """Octets cumulés des fichiers réguliers du dossier cible (parts exclues)."""
    total = 0
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    if entry.name.startswith(".part-"):
                        continue
                    total += entry.stat(follow_symlinks=False).st_size
                except OSError:
                    continue
    except OSError:
        return 0
    return total


def ensure_free_space(directory: str) -> None:
    """Refuse AVANT que le disque ne soit plein (256 Mio doivent rester libres)."""
    try:
        free = shutil.disk_usage(directory).free
    except OSError as exc:
        raise WebFetchError("write_failed", f"espace disque illisible : {exc}") from exc
    if free < MIN_FREE_BYTES:
        raise WebFetchError(
            "disk_full",
            f"espace libre insuffisant ({free // (1024 * 1024)} Mio libres, "
            f"{MIN_FREE_BYTES // (1024 * 1024)} Mio requis après écriture)",
        )


def _remove_quietly(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


# ─── Téléchargement ─────────────────────────────────────────────────────────

@dataclass(frozen=True)
class FetchResult:
    """Résultat d'un téléchargement réussi (AUCUN chemin absolu exposé)."""

    name: str
    url: str
    final_url: str
    size: int
    mime: str
    sha256: str
    dedup: bool
    pinned_ip: str


@dataclass(frozen=True)
class _Partial:
    part_path: str
    size: int
    head: bytes
    sha256: str


async def _stream_to_part(resp, directory: str, *, max_bytes: int,
                          max_total_bytes: int) -> _Partial:
    """Écrit le corps en ``.part`` en comptant (jamais de ``read()`` global)."""
    encoding = (resp.headers.get("Content-Encoding") or "").strip().lower()
    if encoding and encoding != "identity":
        raise WebFetchError(
            "unsupported_encoding", f"encodage de réponse refusé ({encoding})"
        )
    declared = resp.headers.get("Content-Length")
    if declared:
        try:
            declared_size = int(declared)
        except (TypeError, ValueError):
            declared_size = None  # valeur illisible ⇒ on se fie au compteur
        if declared_size is not None and declared_size > max_bytes:
            raise WebFetchError(
                "too_large",
                f"fichier annoncé trop gros ({declared_size} > {max_bytes} octets)",
            )

    existing_total = await asyncio.to_thread(directory_total, directory)
    if existing_total >= max_total_bytes:
        raise WebFetchError(
            "quota_exceeded",
            f"quota du dossier déjà atteint ({existing_total} / {max_total_bytes} octets)",
        )
    await asyncio.to_thread(ensure_free_space, directory)

    part_path = os.path.join(directory, ".part-" + secrets.token_hex(8))
    try:
        handle = await asyncio.to_thread(open, part_path, "wb")
    except OSError as exc:
        raise WebFetchError("write_failed", f"écriture impossible : {exc}") from exc

    hasher = hashlib.sha256()
    head = bytearray()
    total = 0
    next_disk_check = _DISK_CHECK_EVERY
    ok = False
    try:
        try:
            async for chunk in resp.content.iter_chunked(CHUNK_SIZE):
                if not chunk:
                    continue
                if len(head) < SNIFF_BYTES:
                    head.extend(chunk[: SNIFF_BYTES - len(head)])
                total += len(chunk)
                if total > max_bytes:
                    raise WebFetchError(
                        "too_large",
                        f"fichier plus gros que le plafond ({max_bytes} octets)",
                    )
                if existing_total + total > max_total_bytes:
                    raise WebFetchError(
                        "quota_exceeded",
                        f"quota du dossier dépassé ({max_total_bytes} octets)",
                    )
                if total >= next_disk_check:
                    await asyncio.to_thread(ensure_free_space, directory)
                    next_disk_check = total + _DISK_CHECK_EVERY
                hasher.update(chunk)
                await asyncio.to_thread(handle.write, chunk)
            await asyncio.to_thread(handle.flush)
        except asyncio.TimeoutError as exc:
            raise WebFetchError("fetch_timeout", "délai de lecture dépassé") from exc
        except aiohttp.ClientError as exc:
            raise WebFetchError("fetch_error", f"flux interrompu : {exc}") from exc
        except OSError as exc:
            raise WebFetchError("write_failed", f"écriture impossible : {exc}") from exc
        ok = True
    finally:
        try:
            await asyncio.to_thread(handle.close)
        except OSError:
            pass
        if not ok:
            # Quelle que soit la cause (plafond, quota, réseau, écriture), le
            # fichier partiel ne doit JAMAIS rester dans le dossier cible.
            await asyncio.to_thread(_remove_quietly, part_path)
    return _Partial(part_path=part_path, size=total, head=bytes(head),
                    sha256=hasher.hexdigest())


async def fetch_to_directory(
    url: str,
    directory: str,
    *,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_total_bytes: int = DEFAULT_MAX_TOTAL_BYTES,
    name_prefix: str = "",
) -> FetchResult:
    """Télécharge ``url`` dans ``directory`` (chemin imposé par l'APPELANT).

    La destination n'est jamais fournie par le client HTTP : la route la résout
    depuis un enum serveur. Renvoie un :class:`FetchResult` (nom dérivé du
    hash, mime de la signature) ou lève :class:`WebFetchError` avec un code.
    """
    target = await asyncio.to_thread(resolve_target, validate_url(url))
    hops = 0
    session = None
    try:
        while True:
            if session is not None:
                await session.close()
            session = build_session(target)
            try:
                resp = await session.get(
                    target.url, headers=_REQUEST_HEADERS, allow_redirects=False
                )
            except asyncio.TimeoutError as exc:
                raise WebFetchError("fetch_timeout", "délai de connexion dépassé") from exc
            except aiohttp.ClientError as exc:
                raise WebFetchError("fetch_error", f"requête impossible : {exc}") from exc
            except OSError as exc:
                raise WebFetchError("fetch_error", f"requête impossible : {exc}") from exc

            if resp.status in _REDIRECT_STATUSES:
                location = resp.headers.get("Location")
                resp.close()
                if not location:
                    raise WebFetchError("fetch_error", "redirection sans Location")
                hops += 1
                if hops > MAX_REDIRECTS:
                    raise WebFetchError(
                        "too_many_redirects",
                        f"plus de {MAX_REDIRECTS} redirections successives",
                    )
                # Chaque Location est REVALIDÉE intégralement puis RÉ-ÉPINGLÉE.
                target = await asyncio.to_thread(
                    resolve_target, check_redirect(target.scheme, location, target.url)
                )
                continue

            if not 200 <= resp.status < 300:
                status = resp.status
                resp.close()
                raise WebFetchError("http_error", f"le serveur a répondu HTTP {status}",
                                    status=status)

            try:
                os.makedirs(directory, exist_ok=True)
            except OSError as exc:
                resp.close()
                raise WebFetchError("write_failed", f"dossier cible inutilisable : {exc}")

            partial = await _stream_to_part(
                resp, directory, max_bytes=max_bytes, max_total_bytes=max_total_bytes
            )
            break
    finally:
        if session is not None:
            await session.close()

    if partial.size == 0:
        await asyncio.to_thread(_remove_quietly, partial.part_path)
        raise WebFetchError("empty_body", "le serveur a renvoyé un corps vide")

    ext, mime = detect_signature(partial.head)
    stem = partial.sha256[:16]
    name = f"{name_prefix}_{stem}{ext}" if name_prefix else f"{stem}{ext}"
    final_path = os.path.join(directory, name)

    # Déduplication par (nom, taille) : le hash n'est connu qu'en fin de flux,
    # donc on a TOUJOURS téléchargé ; on évite seulement la réécriture.
    dedup = False
    try:
        if os.path.isfile(final_path) and os.path.getsize(final_path) == partial.size:
            dedup = True
    except OSError:
        dedup = False

    if dedup:
        await asyncio.to_thread(_remove_quietly, partial.part_path)
        return FetchResult(name=name, url=url, final_url=target.url,
                           size=partial.size, mime=mime, sha256=partial.sha256,
                           dedup=True, pinned_ip=target.pinned_ip)

    await asyncio.to_thread(ensure_free_space, directory)
    try:
        # os.replace : le nom définitif n'apparaît qu'une fois complet (aucun
        # fichier tronqué visible dans input/).
        await asyncio.to_thread(os.replace, partial.part_path, final_path)
    except OSError as exc:
        await asyncio.to_thread(_remove_quietly, partial.part_path)
        raise WebFetchError("write_failed", f"renommage final impossible : {exc}")
    return FetchResult(name=name, url=url, final_url=target.url, size=partial.size,
                       mime=mime, sha256=partial.sha256, dedup=False,
                       pinned_ip=target.pinned_ip)

# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""monitor.py — Monitoring AGRÉGÉ du serveur (snapshot unique pour l'app).

L'app compagnon (AI-Helper-Companion) ne doit pas multiplier les appels : un
SEUL ``GET /aih/monitor`` lui rend l'état de la file, de la machine et du dernier
rendu, et ``GET /aih/monitor/preview`` la dernière image de prévisualisation.

Tout est BORNÉ et mis en cache :

* **file d'exécution** : ``mcp_comfy.etat_file()`` (``GET /queue`` local, déjà
  borné à ``MAX_ENTREES_FILE`` entrées) — cache :data:`CACHE_FILE_S` ;
* **machine** : ``GET /system_stats`` (VRAM/RAM, in-process via
  ``mcp_comfy.requete``) — cache :data:`CACHE_SYSTEME_S` ;
* **CPU/RAM %** : la route ``/holaf/images/perf`` (source unique, mais COÛTEUSE :
  elle marche jusqu'à 2000 fichiers) — cache :data:`CACHE_PERF_S` ≥ 1 s
  OBLIGATOIRE, exécutée hors de la boucle d'événements ;
* **% GPU** : sonde pynvml légère (``nvmlDeviceGetUtilizationRates`` /
  ``nvmlDeviceGetMemoryInfo``), la même que le profiler ; pynvml ou driver
  absent ⇒ ``null``, JAMAIS d'exception ;
* **derniers rendus** : ``GET /history`` borné à :data:`MAX_RUNS` exécutions ;
* **preview** : la dernière trame binaire vue passer sur
  ``PromptServer.instance.send_sync`` (motif du hook du profiler,
  ``__init__.py``), gardée en MÉMOIRE, bornée à :data:`PREVIEW_MAX_OCTETS`,
  périmée au-delà de :data:`PREVIEW_TTL_S`.

⚠️ Aucune authentification applicative (contrat ``tests/test_no_password.py`` du
pack) : la protection vient du reverse-proxy devant ComfyUI, comme pour les
autres routes ``/aih/*``. Ces routes ne FONT QUE lire (GET) : le middleware CSRF
same-host n'a rien à filtrer.
"""

import asyncio
import json
import logging
import os
import threading
import time

# ── Bornes (toutes les limites sont ici, jamais dispersées) ──────────────

#: Nombre maximal d'exécutions passées rendues dans ``last_runs``.
MAX_RUNS = 5

#: Taille maximale d'une trame de prévisualisation gardée en mémoire (2 Mio).
PREVIEW_MAX_OCTETS = 2 * 1024 * 1024

#: Au-delà de ce délai (s), la trame de preview est OUBLIÉE (``preview: null``).
PREVIEW_TTL_S = 30.0

#: Au-delà de ce délai (s), la trame est encore servie mais marquée ``stale``.
PREVIEW_FRAICHEUR_S = 8.0

#: Durées de cache (secondes). ``CACHE_PERF_S`` ≥ 1 s : la collecte perf marche
#: le dossier de sortie (jusqu'à 2000 fichiers) — jamais à chaque requête.
CACHE_FILE_S = 1.0
CACHE_SYSTEME_S = 2.0
CACHE_PERF_S = 5.0
CACHE_RENDUS_S = 2.0

#: Délai des appels HTTP LOCAUX de ce module (``/system_stats``, ``/history``).
#: Court volontairement : un monitoring qui traîne est pire qu'un champ nul.
DELAI_LOCAL_S = 5.0

#: Événements binaires de ComfyUI (``server.BinaryEventTypes``) reconnus comme
#: une trame de prévisualisation. Le core n'est pas importable ici : les deux
#: valeurs historiques (1 = image encodée, 2 = tenseur brut) sont tolérées.
EVENEMENTS_BINAIRES_PREVIEW = (1, 2)

#: Clés d'un ``data`` de type ``dict`` pouvant porter la trame binaire.
CLES_TRAME = ("image", "data", "bytes", "blob", "buffer", "frame", "preview")

#: Clés d'un ``data`` de type ``dict`` pouvant porter l'identifiant du nœud.
CLES_NOEUD = ("node_id", "node", "display_node_id", "nodeId")


# ── Cache mémoire (par ressource, TTL en secondes) ──────────────────────

#: Sentinelle « rien en cache » (distincte d'une valeur ``None`` valide).
_ABSENT = object()

#: ``{clé: (horodatage monotone, valeur)}``.
_CACHE = {}
_VERROU_CACHE = threading.Lock()


def _cache_lire(cle, ttl):
    """Valeur en cache si elle a moins de ``ttl`` secondes, sinon ``_ABSENT``."""
    with _VERROU_CACHE:
        entree = _CACHE.get(cle)
        if entree is None:
            return _ABSENT
        horodatage, valeur = entree
        if (time.monotonic() - horodatage) >= float(ttl):
            return _ABSENT
        return valeur


def _cache_ecrire(cle, valeur):
    """Range ``valeur`` en cache pour la clé ``cle``."""
    with _VERROU_CACHE:
        _CACHE[cle] = (time.monotonic(), valeur)
    return valeur


def vider_caches():
    """Oublie tous les caches (tests, ou après un changement de configuration)."""
    with _VERROU_CACHE:
        _CACHE.clear()


# ── Utilitaires de typage (jamais d'exception) ──────────────────────────


def _entier(valeur):
    """``int`` si ``valeur`` est un nombre exploitable, sinon ``None``."""
    if isinstance(valeur, bool) or not isinstance(valeur, (int, float)):
        return None
    try:
        return int(valeur)
    except (TypeError, ValueError, OverflowError):  # pragma: no cover - défense
        return None


def _flottant(valeur):
    """``float`` si ``valeur`` est un nombre exploitable, sinon ``None``."""
    if isinstance(valeur, bool) or not isinstance(valeur, (int, float)):
        return None
    try:
        return float(valeur)
    except (TypeError, ValueError, OverflowError):  # pragma: no cover - défense
        return None


# ── File d'exécution (cache court) ──────────────────────────────────────


def _collecter_file():
    """État borné de la file (``GET /queue`` local), mis en cache.

    Raises:
        mcp_comfy.ErreurComfy: serveur local injoignable ou réponse illisible
            (rien n'est mis en cache : la requête suivante réessaie).
    """
    valeur = _cache_lire("file", CACHE_FILE_S)
    if valeur is not _ABSENT:
        return valeur
    from aih import mcp_comfy

    etat = mcp_comfy.etat_file()
    return _cache_ecrire("file", etat)


# ── Machine : VRAM/RAM (``GET /system_stats``) ──────────────────────────


def _collecter_systeme():
    """``{vram_total, vram_free, ram_total, ram_free}`` — champs nullables.

    Jamais d'exception : un ``/system_stats`` injoignable laisse les champs à
    ``None`` (la file, elle, répond déjà puisque c'est le même serveur).
    """
    valeur = _cache_lire("systeme", CACHE_SYSTEME_S)
    if valeur is not _ABSENT:
        return valeur
    resultat = {"vram_total": None, "vram_free": None, "ram_total": None, "ram_free": None}
    try:
        from aih import mcp_comfy

        statut, donnees = mcp_comfy.requete(
            "GET", "/system_stats", delai=DELAI_LOCAL_S
        )
        if statut == 200 and isinstance(donnees, dict):
            appareils = donnees.get("devices")
            if isinstance(appareils, list) and appareils and isinstance(appareils[0], dict):
                appareil = appareils[0]
                resultat["vram_total"] = _entier(appareil.get("vram_total"))
                resultat["vram_free"] = _entier(appareil.get("vram_free"))
            systeme = donnees.get("system")
            if isinstance(systeme, dict):
                resultat["ram_total"] = _entier(systeme.get("ram_total"))
                resultat["ram_free"] = _entier(systeme.get("ram_free"))
    except Exception as exc:
        logging.warning("[AIH-Monitor] /system_stats indisponible: %s", exc)
    return _cache_ecrire("systeme", resultat)


# ── CPU / RAM % : route perf de la galerie, avec cache obligatoire ───────


def _module_perf():
    """Module de la route ``/holaf/images/perf``, ou ``None`` s'il est absent.

    Import PARESSEUX : le module de la galerie tire ``folder_paths`` (global de
    ComfyUI) et sa base SQLite — hors runtime ComfyUI (tests) il n'est pas
    importable, et le repli ``psutil`` prend alors le relais.
    """
    try:
        from holaf_image_viewer_backend.routes import image_routes

        return image_routes
    except Exception:
        return None


def _perf_via_route(module):
    """Exécute ``get_perf_route`` (sans requête HTTP réelle) et rend son JSON.

    La route ne touche pas à ``request`` : on lui passe ``None``. Elle est
    ``async`` sans ``await`` interne : on la déroule dans une boucle jetable,
    donc depuis un THREAD de travail (jamais la boucle d'événements du serveur).
    """
    async def _lire():
        reponse = await module.get_perf_route(None)
        return json.loads(getattr(reponse, "text", "") or "{}")

    return asyncio.run(_lire())


def _perf_psutil():
    """Repli SANS marche disque : ``psutil`` seulement (champs nullables)."""
    resultat = {"cpu_percent": None, "memory_percent": None}
    try:
        import psutil
    except Exception:
        return resultat
    try:
        # ``interval=None`` : mesure NON bloquante (delta depuis l'appel précédent).
        resultat["cpu_percent"] = _flottant(psutil.cpu_percent(interval=None))
    except Exception:
        pass
    try:
        resultat["memory_percent"] = _flottant(psutil.virtual_memory().percent)
    except Exception:
        pass
    return resultat


def _perf_brute():
    """Échantillon CPU/RAM : route perf (source unique) sinon repli ``psutil``."""
    module = _module_perf()
    if module is not None:
        try:
            brut = _perf_via_route(module)
            if isinstance(brut, dict):
                return {
                    "cpu_percent": _flottant(brut.get("cpu_percent")),
                    "memory_percent": _flottant(brut.get("memory_percent")),
                }
        except Exception as exc:
            logging.warning("[AIH-Monitor] /holaf/images/perf illisible: %s", exc)
    return _perf_psutil()


def _collecter_perf():
    """``{cpu_percent, memory_percent}`` avec cache ≥ 1 s (jamais de marche/req)."""
    valeur = _cache_lire("perf", CACHE_PERF_S)
    if valeur is not _ABSENT:
        return valeur
    return _cache_ecrire("perf", _perf_brute())


# ── GPU : sonde pynvml légère (jamais d'exception) ──────────────────────

#: ``{tente, module, handle}`` — l'initialisation NVML n'est tentée qu'UNE fois.
_ETAT_NVML = {"tente": False, "module": None, "handle": None}
_VERROU_NVML = threading.Lock()


def _index_gpu():
    """Index NVML du premier GPU visible (``CUDA_VISIBLE_DEVICES`` sinon 0)."""
    visible = str(os.environ.get("CUDA_VISIBLE_DEVICES") or "").strip()
    for element in visible.split(","):
        element = element.strip()
        if not element:
            continue
        try:
            return int(element)
        except ValueError:
            break
    return 0


def _nvml():
    """``(module, handle)`` pynvml, ou ``(None, None)`` : jamais d'exception.

    L'échec est MÉMORISÉ : sans driver, on ne rappelle pas ``nvmlInit`` à chaque
    requête de monitoring (l'échec d'init NVML n'est pas gratuit).
    """
    with _VERROU_NVML:
        if _ETAT_NVML["tente"]:
            return _ETAT_NVML["module"], _ETAT_NVML["handle"]
        _ETAT_NVML["tente"] = True
        try:
            import pynvml
        except Exception as exc:
            logging.info("[AIH-Monitor] pynvml absent, %% GPU indisponible: %s", exc)
            return None, None
        try:
            pynvml.nvmlInit()
            handle = pynvml.nvmlDeviceGetHandleByIndex(_index_gpu())
        except Exception as exc:
            logging.info("[AIH-Monitor] NVML indisponible, %% GPU indisponible: %s", exc)
            return None, None
        _ETAT_NVML["module"] = pynvml
        _ETAT_NVML["handle"] = handle
        return pynvml, handle


def sonde_gpu():
    """``{util_percent, vram_used}`` via pynvml — ``None`` si indisponible.

    Jamais d'exception : pynvml absent, driver absent, ou erreur d'appel NVML
    laissent simplement les deux champs à ``None``.
    """
    resultat = {"util_percent": None, "vram_used": None}
    pynvml, handle = _nvml()
    if pynvml is None or handle is None:
        return resultat
    try:
        memoire = pynvml.nvmlDeviceGetMemoryInfo(handle)
        resultat["vram_used"] = _entier(getattr(memoire, "used", None))
    except Exception:
        pass
    try:
        taux = pynvml.nvmlDeviceGetUtilizationRates(handle)
        resultat["util_percent"] = _entier(getattr(taux, "gpu", None))
    except Exception:
        pass
    return resultat


def oublier_nvml():
    """Autorise une nouvelle tentative d'initialisation NVML (tests, reload)."""
    with _VERROU_NVML:
        _ETAT_NVML.update(tente=False, module=None, handle=None)


# ── Derniers rendus (``GET /history``) ──────────────────────────────────


def _resume_rendu(prompt_id, entree):
    """Forme compacte d'une entrée d'historique (jamais d'exception)."""
    from aih import mcp_comfy

    etat = entree.get("status") if isinstance(entree.get("status"), dict) else {}
    statut = etat.get("status_str")
    if not isinstance(statut, str) or not statut.strip():
        statut = "unknown"
    try:
        images = mcp_comfy.images_du_resultat(entree)
    except Exception:  # pragma: no cover - défense
        images = []
    return {
        "prompt_id": str(prompt_id),
        "status": statut,
        "completed": bool(etat.get("completed")),
        "images": images if isinstance(images, list) else [],
    }


def _collecter_rendus():
    """Dernières exécutions terminées, la plus récente en premier (borné)."""
    valeur = _cache_lire("rendus", CACHE_RENDUS_S)
    if valeur is not _ABSENT:
        return valeur
    resultat = []
    try:
        from aih import mcp_comfy

        statut, donnees = mcp_comfy.requete(
            "GET", "/history?max_items=%d" % MAX_RUNS, delai=DELAI_LOCAL_S
        )
        if statut == 200 and isinstance(donnees, dict):
            entrees = [
                (cle, valeur) for cle, valeur in donnees.items()
                if isinstance(valeur, dict)
            ]
            # L'historique est ordonné par insertion (fin d'exécution) : la fin
            # de la liste est le rendu le plus récent.
            for prompt_id, entree in entrees[-MAX_RUNS:]:
                resultat.append(_resume_rendu(prompt_id, entree))
            resultat.reverse()
    except Exception as exc:
        logging.warning("[AIH-Monitor] /history indisponible: %s", exc)
    return _cache_ecrire("rendus", resultat)


# ── Preview : dernière trame vue sur ``send_sync`` ──────────────────────

#: Dernière trame : ``{octets, mime, node_id, horodatage}`` (horodatage epoch).
_PREVIEW = {"octets": b"", "mime": "", "node_id": None, "horodatage": 0.0}
_VERROU_PREVIEW = threading.Lock()


def _mime_image(octets):
    """Type MIME déduit des octets magiques (``None`` si ce n'est pas une image)."""
    if octets.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if octets.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(octets) >= 12 and octets[:4] == b"RIFF" and octets[8:12] == b"WEBP":
        return "image/webp"
    return None


def enregistrer_preview(octets, node_id=None, mime=None):
    """Mémorise la dernière trame de preview — jamais d'exception.

    Refuse (sans lever) ce qui n'est pas une image exploitable : trame vide,
    plus grosse que :data:`PREVIEW_MAX_OCTETS`, ou dont la signature n'est
    reconnue ni par ``mime`` ni par les octets magiques.

    Returns:
        bool: True si la trame a remplacé la précédente.
    """
    try:
        if isinstance(octets, str) or not isinstance(octets, (bytes, bytearray, memoryview)):
            return False
        donnees = bytes(octets)
        if not donnees or len(donnees) > PREVIEW_MAX_OCTETS:
            return False
        type_mime = mime if isinstance(mime, str) and mime else _mime_image(donnees)
        if not type_mime:
            return False
        identifiant = None
        if node_id is not None and str(node_id).strip():
            identifiant = str(node_id).strip()
        with _VERROU_PREVIEW:
            _PREVIEW.update(
                octets=donnees,
                mime=type_mime,
                node_id=identifiant,
                horodatage=time.time(),
            )
        return True
    except Exception:  # pragma: no cover - défense
        logging.warning("[AIH-Monitor] trame de preview ignorée")
        return False


def _purger_preview_perimee():
    """Oublie la trame au-delà de :data:`PREVIEW_TTL_S` (appelé sous verrou)."""
    if _PREVIEW["octets"] and (time.time() - _PREVIEW["horodatage"]) > PREVIEW_TTL_S:
        _PREVIEW.update(octets=b"", mime="", node_id=None, horodatage=0.0)


def preview_info():
    """Descripteur JSON de la preview (``{ts, node_id, mime, stale}``) ou ``None``.

    ``None`` quand aucune trame n'est en mémoire (ou que la dernière est
    périmée). ``stale`` vaut True au-delà de :data:`PREVIEW_FRAICHEUR_S` : la
    trame est encore affichable, mais elle ne bouge plus.
    """
    with _VERROU_PREVIEW:
        _purger_preview_perimee()
        if not _PREVIEW["octets"]:
            return None
        age = max(0.0, time.time() - _PREVIEW["horodatage"])
        return {
            "ts": round(float(_PREVIEW["horodatage"]), 3),
            "node_id": _PREVIEW["node_id"],
            "mime": _PREVIEW["mime"],
            "stale": bool(age > PREVIEW_FRAICHEUR_S),
        }


def preview_courante():
    """``(octets, mime)`` de la dernière preview encore valable, ou ``None``."""
    with _VERROU_PREVIEW:
        _purger_preview_perimee()
        if not _PREVIEW["octets"]:
            return None
        return _PREVIEW["octets"], _PREVIEW["mime"]


def oublier_preview():
    """Efface la trame mémorisée (tests, ou après un redémarrage de file)."""
    with _VERROU_PREVIEW:
        _PREVIEW.update(octets=b"", mime="", node_id=None, horodatage=0.0)


def _evenement_preview(evenement):
    """Vrai si ``evenement`` (``send_sync``) peut porter une trame de preview."""
    if isinstance(evenement, bool):
        return False
    if isinstance(evenement, int):
        return evenement in EVENEMENTS_BINAIRES_PREVIEW
    return "preview" in str(evenement or "").strip().lower()


def _node_id_de(meta):
    """Identifiant de nœud extrait d'un ``dict`` de métadonnées, sinon ``None``."""
    if not isinstance(meta, dict):
        return None
    for cle in CLES_NOEUD:
        valeur = meta.get(cle)
        if valeur is not None and str(valeur).strip():
            return str(valeur).strip()
    return None


def _trame_preview(donnees):
    """``(octets, node_id)`` extraits de ``data``, ou ``None``.

    Formes acceptées (le core ComfyUI n'est pas importable ici, on ne parie donc
    sur une seule) : octets nus, ``dict`` portant les octets sous une des
    :data:`CLES_TRAME`, ou couple ``(métadonnées, octets)``.
    """
    if isinstance(donnees, (bytes, bytearray, memoryview)):
        return bytes(donnees), None
    if isinstance(donnees, (tuple, list)) and len(donnees) == 2:
        meta, trame = donnees
        if isinstance(trame, (bytes, bytearray, memoryview)):
            return bytes(trame), _node_id_de(meta)
        return None
    if isinstance(donnees, dict):
        for cle in CLES_TRAME:
            valeur = donnees.get(cle)
            if isinstance(valeur, (bytes, bytearray, memoryview)):
                return bytes(valeur), _node_id_de(donnees)
    return None


def _instance_serveur():
    """``PromptServer.instance`` (``None`` hors runtime ComfyUI)."""
    try:
        from aih import mcp_comfy

        return mcp_comfy._instance_serveur()
    except Exception:  # pragma: no cover - défense
        return None


def installer_hook(instance=None):
    """Pose l'espion de preview sur ``PromptServer.instance.send_sync``.

    Motif du hook du profiler (``__init__.py``) : on CHAÎNE l'appel précédent
    (jamais de remplacement sec) et on n'enveloppe qu'une fois (marqueur
    ``_aih_monitor``). Toute erreur d'analyse de trame est avalée : le flux
    d'événements de ComfyUI ne doit JAMAIS dépendre du monitoring.

    Args:
        instance: objet portant ``send_sync`` (défaut : ``PromptServer.instance``).

    Returns:
        bool: True si l'espion a été posé par cet appel.
    """
    if instance is None:
        instance = _instance_serveur()
    envoyer = getattr(instance, "send_sync", None)
    if not callable(envoyer) or getattr(envoyer, "_aih_monitor", False):
        return False
    original = envoyer

    def espion_send_sync(evenement, donnees, *args, **kwargs):
        try:
            if _evenement_preview(evenement):
                trame = _trame_preview(donnees)
                if trame is not None:
                    enregistrer_preview(trame[0], node_id=trame[1])
        except Exception:  # pragma: no cover - défense
            logging.warning("[AIH-Monitor] trame de preview ignorée")
        return original(evenement, donnees, *args, **kwargs)

    espion_send_sync._aih_monitor = True
    try:
        instance.send_sync = espion_send_sync
    except Exception as exc:
        logging.warning("[AIH-Monitor] hook send_sync impossible: %s", exc)
        return False
    logging.info("[AIH-Monitor] espion de preview posé sur send_sync")
    return True


# ── Instantané agrégé ──────────────────────────────────────────────────


def instantane():
    """Instantané complet du monitoring (corps de ``GET /aih/monitor``).

    Fonction BLOQUANTE (appels HTTP locaux + collecte perf) : l'appelant la
    déroule dans un thread de travail pour ne pas figer la boucle d'événements.

    Returns:
        dict: ``{queue, system, gpu, preview, last_runs}``.

    Raises:
        mcp_comfy.ErreurComfy: file d'exécution illisible (seul cas fatal : sans
            la file, il n'y a pas de monitoring).
    """
    file_etat = _collecter_file()
    systeme = _collecter_systeme()
    perf = _collecter_perf()
    gpu = sonde_gpu()
    return {
        "queue": {
            "running_count": _entier(file_etat.get("running_count")) or 0,
            "pending_count": _entier(file_etat.get("pending_count")) or 0,
            "running": list(file_etat.get("running") or []),
            "pending": list(file_etat.get("pending") or []),
        },
        "system": {
            "vram_total": systeme.get("vram_total"),
            "vram_free": systeme.get("vram_free"),
            "ram_total": systeme.get("ram_total"),
            "ram_free": systeme.get("ram_free"),
            "cpu_percent": perf.get("cpu_percent"),
            "memory_percent": perf.get("memory_percent"),
        },
        "gpu": {
            "util_percent": gpu.get("util_percent"),
            "vram_used": gpu.get("vram_used"),
        },
        "preview": preview_info(),
        "last_runs": _collecter_rendus(),
    }

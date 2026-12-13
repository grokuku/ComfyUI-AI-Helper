# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_comfy.py — Accès LOCAL de la passerelle MCP au serveur ComfyUI.

Ce module est la seule couche qui « touche » au serveur : les outils du lot ③
(``aih/mcp_outils.py``) l'appellent, jamais ``urllib``/``aiohttp`` directement.

Trois familles d'accès, toutes BORNÉES :

1. **API HTTP du serveur lui-même** (``127.0.0.1``/``localhost`` UNIQUEMENT) :
   ``POST /prompt``, ``GET /history/{id}``, ``GET /view``, ``GET /queue``,
   ``POST /queue``, ``POST /interrupt``. ⚠️ Aucun appel SORTANT : l'hôte est
   construit ici (jamais fourni par un client) et refusé s'il n'est pas une
   boucle locale. Aucune redirection n'est suivie.
2. **Fichiers de workflow** (``<ComfyUI>/user/default/workflows/``) : lecture
   bornée en taille, résolution de chemin qui REFUSE toute évasion
   (``..``, chemin absolu, ``file://``), écriture atomique avec sauvegarde
   ``.bak`` — mêmes helpers que ``aih/routes.py`` (source unique).
3. **Diffusion WebSocket** (``PromptServer.instance.send_sync``) : les outils
   « canvas » n'ont AUCUN état de canvas côté passerelle ; ils diffusent un
   événement aux clients ComfyUI connectés, qui l'appliquent.

⚠️ Ce module n'ouvre aucun port, ne télécharge rien et n'écrit jamais hors du
dossier des workflows.
"""

import json
import logging
import os
import time
import urllib.error
import urllib.parse
import urllib.request

# ── Bornes (toutes les limites sont ici, jamais dispersées) ──────────────

#: Taille maximale d'un fichier de workflow lu (4 Mio).
MAX_FICHIER_OCTETS = 4 * 1024 * 1024

#: Taille maximale d'une réponse HTTP du serveur local (16 Mio).
MAX_REPONSE_OCTETS = 16 * 1024 * 1024

#: Taille maximale d'une image récupérée via ``GET /view`` (8 Mio).
MAX_IMAGE_OCTETS = 8 * 1024 * 1024

#: Nombre maximal d'images rendues par ``run_result``.
MAX_IMAGES = 8

#: Délai HTTP par défaut d'un appel (secondes).
DELAI_HTTP = 30.0

#: Attente maximale de ``run_result`` (secondes) et intervalle de scrutation.
ATTENTE_MAX = 60.0
INTERVALLE_SCRUTATION = 0.4

#: Nombre maximal d'entrées de file rendues par ``queue_status``.
MAX_ENTREES_FILE = 20

#: Nombre maximal de types de nœuds rendus par ``nodes_list`` (borne les tokens).
MAX_TYPES_NOEUDS = 500

#: Nombre maximal de sous-dossiers explorés par ``workflows_list``.
MAX_WORKFLOWS = 500

#: Hôtes autorisés : le serveur ComfyUI local, rien d'autre.
HOTES_LOCAUX = ("127.0.0.1", "localhost", "::1")


class _RefusRedirection(urllib.request.HTTPRedirectHandler):
    """Aucune redirection n'est suivie : un 3xx ne peut pas nous envoyer ailleurs.

    Sans ce garde-fou, ``urllib`` suivrait une redirection émise par le serveur
    local et sortirait de la boucle locale (contraire à la règle « aucun appel
    réseau sortant »).
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        raise urllib.error.URLError(
            "redirection HTTP refusée (sortie de la boucle locale interdite)"
        )


#: Ouvreur HTTP unique : boucle locale + aucune redirection suivie.
_OUVREUR = urllib.request.build_opener(_RefusRedirection())

#: Suffixe de sauvegarde (même convention que ``aih/routes.py``).
SUFFIXE_SAUVEGARDE = ".bak"

#: Préfixe des événements « canvas » diffusés sur le WebSocket.
PREFIXE_EVENEMENT = "aih-mcp-"


# ── Erreurs ─────────────────────────────────────────────────────────────


class ErreurComfy(Exception):
    """Échec d'accès au serveur local (ou réponse inexploitable)."""

    def __init__(self, message, statut=None):
        super().__init__(message)
        self.message = str(message)
        self.statut = statut


class ErreurChemin(Exception):
    """Chemin refusé : évasion hors du dossier des workflows, ou non-.json."""


class ErreurFichier(Exception):
    """Fichier de workflow absent, illisible, trop gros ou non conforme."""


# ── Adresse du serveur local ────────────────────────────────────────────


def _instance_serveur():
    """``PromptServer.instance`` (ou ``None`` hors runtime ComfyUI)."""
    try:  # pragma: no cover - le runtime ComfyUI n'est pas importable en test
        import server as _server  # type: ignore

        return getattr(getattr(_server, "PromptServer", None), "instance", None)
    except Exception:
        return None


def port_serveur():
    """Port HTTP du serveur ComfyUI local (jamais fourni par un client)."""
    instance = _instance_serveur()
    for attribut in ("port", "http_port"):
        valeur = getattr(instance, attribut, None)
        if isinstance(valeur, int) and 0 < valeur < 65536:
            return valeur
    try:
        return int(os.environ.get("AIH_COMFY_PORT", "8188"))
    except (TypeError, ValueError):
        return 8188


def url_base():
    """``http://127.0.0.1:<port>`` — TOUJOURS une boucle locale."""
    return "http://127.0.0.1:%d" % port_serveur()


def _verifier_hote(url):
    """Refuse toute URL dont l'hôte n'est pas une boucle locale (défense)."""
    try:
        analyse = urllib.parse.urlsplit(url)
    except Exception:
        raise ErreurComfy("URL interne invalide")
    if analyse.scheme not in ("http", "https"):
        raise ErreurComfy("schéma d'URL refusé: %s" % analyse.scheme)
    hote = (analyse.hostname or "").strip().lower()
    if hote not in HOTES_LOCAUX:
        raise ErreurComfy("hôte refusé (hors boucle locale): %s" % (hote or "?"))
    return url


# ── Requête HTTP locale ─────────────────────────────────────────────────


def requete(methode, chemin, corps=None, delai=None, lecture_max=None):
    """Appelle l'API du serveur ComfyUI LOCAL.

    Args:
        methode: ``"GET"`` ou ``"POST"``.
        chemin: chemin absolu de l'API (``/prompt``, ``/history/<id>``…).
        corps: objet JSON sérialisé comme corps ``POST`` (``None`` ⇒ aucun).
        delai: délai HTTP en secondes (défaut :data:`DELAI_HTTP`).
        lecture_max: plafond de lecture de la réponse en octets.

    Returns:
        tuple: ``(statut, donnees)`` où ``donnees`` est le JSON décodé quand la
        réponse est du JSON, sinon les octets.

    Raises:
        ErreurComfy: serveur injoignable, réponse trop grosse ou illisible.
    """
    url = _verifier_hote(url_base() + str(chemin))
    methode = (methode or "GET").upper()
    donnees_corps = None
    entetes = {"Accept": "application/json"}
    if corps is not None:
        donnees_corps = json.dumps(corps, ensure_ascii=False).encode("utf-8")
        entetes["Content-Type"] = "application/json"
    demande = urllib.request.Request(url, data=donnees_corps, headers=entetes,
                                     method=methode)
    plafond = MAX_REPONSE_OCTETS if lecture_max is None else int(lecture_max)
    try:
        with _OUVREUR.open(demande, timeout=delai or DELAI_HTTP) as reponse:
            brut = reponse.read(plafond + 1)
            statut = int(getattr(reponse, "status", 200) or 200)
            type_contenu = (reponse.headers.get("Content-Type") or "").lower()
    except urllib.error.HTTPError as e:
        # Une erreur HTTP du serveur reste une réponse EXPLOITABLE (corps JSON).
        try:
            brut = e.read(plafond + 1)
        except Exception:
            brut = b""
        type_contenu = ""
        statut = int(getattr(e, "code", 0) or 0)
        if not brut:
            raise ErreurComfy(
                "le serveur local a répondu %d sur %s" % (statut, chemin), statut
            )
    except urllib.error.URLError as e:
        raise ErreurComfy("serveur ComfyUI local injoignable: %s" % (e.reason,))
    except Exception as e:  # pragma: no cover - défense
        raise ErreurComfy("échec de l'appel local : %s" % (e,))
    if len(brut) > plafond:
        raise ErreurComfy(
            "réponse trop volumineuse (> %d octets) pour %s" % (plafond, chemin), statut
        )
    if "json" in type_contenu:
        try:
            return statut, json.loads(brut.decode("utf-8") or "null")
        except Exception:
            raise ErreurComfy("réponse JSON illisible pour %s" % chemin, statut)
    # Sans en-tête JSON : tenter un décodage (le core répond parfois sans type).
    texte = brut.strip()
    if texte[:1] in (b"{", b"["):
        try:
            return statut, json.loads(texte.decode("utf-8"))
        except Exception:
            pass
    return statut, brut


# ── API « exécution » (prompt, file, historique, images) ────────────────


def soumettre_prompt(prompt, client_id=None):
    """``POST /prompt`` — met un prompt API en file.

    Returns:
        dict: ``{prompt_id, number, node_errors}``.
    """
    if not isinstance(prompt, dict) or not prompt:
        raise ErreurComfy("prompt API vide : rien à exécuter")
    corps = {"prompt": prompt}
    if isinstance(client_id, str) and client_id.strip():
        corps["client_id"] = client_id.strip()[:128]
    statut, donnees = requete("POST", "/prompt", corps)
    if statut != 200 or not isinstance(donnees, dict):
        raise ErreurComfy(
            "POST /prompt refusé (statut %s) : %s" % (statut, _resume(donnees)), statut
        )
    erreurs = donnees.get("node_errors")
    identifiant = donnees.get("prompt_id")
    if not isinstance(identifiant, str) or not identifiant:
        raise ErreurComfy(
            "le serveur n'a pas renvoyé de prompt_id (%s)" % _resume(erreurs), statut
        )
    return {
        "prompt_id": identifiant,
        "number": donnees.get("number"),
        "node_errors": erreurs if isinstance(erreurs, dict) else {},
    }


def etat_file():
    """``GET /queue`` — état borné de la file d'exécution."""
    statut, donnees = requete("GET", "/queue")
    if statut != 200 or not isinstance(donnees, dict):
        raise ErreurComfy("GET /queue illisible (statut %s)" % statut, statut)
    en_cours = donnees.get("queue_running") or []
    en_attente = donnees.get("queue_pending") or []
    return {
        "running": _resume_file(en_cours),
        "pending": _resume_file(en_attente),
        "running_count": len(en_cours),
        "pending_count": len(en_attente),
        "truncated": max(0, len(en_cours) + len(en_attente) - 2 * MAX_ENTREES_FILE),
    }


def _resume_file(entrees):
    """Forme compacte d'une entrée de file (``[number, prompt_id, prompt, …]``)."""
    sortie = []
    for entree in list(entrees)[:MAX_ENTREES_FILE]:
        if isinstance(entree, (list, tuple)) and len(entree) >= 2:
            sortie.append({
                "number": entree[0],
                "prompt_id": entree[1] if isinstance(entree[1], str) else None,
            })
    return sortie


def supprimer_de_file(identifiants):
    """``POST /queue {"delete": [...]}`` — retire des prompts EN ATTENTE."""
    if not isinstance(identifiants, (list, tuple)) or not identifiants:
        raise ErreurComfy("aucun identifiant de prompt fourni")
    statut, donnees = requete("POST", "/queue", {"delete": list(identifiants)})
    if statut != 200:
        raise ErreurComfy("POST /queue (delete) refusé (statut %s)" % statut, statut)
    return {"deleted": list(identifiants), "response": donnees if donnees is not None else {}}


def vider_file():
    """``POST /queue {"clear": true}`` — vide la file EN ATTENTE (pas l'exécution)."""
    statut, _ = requete("POST", "/queue", {"clear": True})
    if statut != 200:
        raise ErreurComfy("POST /queue (clear) refusé (statut %s)" % statut, statut)
    return {"cleared": True}


def interrompre():
    """``POST /interrupt`` — arrête l'exécution EN COURS (irréversible)."""
    statut, _ = requete("POST", "/interrupt", {})
    if statut != 200:
        raise ErreurComfy("POST /interrupt refusé (statut %s)" % statut, statut)
    return {"interrupted": True}


def historique(prompt_id):
    """``GET /history/{id}`` — entrée d'historique, ou ``None`` si absente."""
    statut, donnees = requete("GET", "/history/" + urllib.parse.quote(str(prompt_id), safe=""))
    if statut != 200 or not isinstance(donnees, dict):
        raise ErreurComfy("GET /history illisible (statut %s)" % statut, statut)
    entree = donnees.get(str(prompt_id))
    return entree if isinstance(entree, dict) else None


def attendre_resultat(prompt_id, attente=15.0, intervalle=None):
    """Scrute ``GET /history/{id}`` jusqu'à la fin ou l'expiration du délai.

    Returns:
        tuple: ``(entree|None, attente_effectuee_s, termine)``. ``entree`` est
        ``None`` si le prompt n'a pas terminé dans le délai (jamais une exception
        pour un simple dépassement : l'appelant rend « en cours »).
    """
    debut = time.monotonic()
    limite = max(0.0, min(float(attente if attente is not None else 15.0), ATTENTE_MAX))
    pause = INTERVALLE_SCRUTATION if intervalle is None else max(0.05, float(intervalle))
    while True:
        entree = historique(prompt_id)
        if entree is not None:
            return entree, round(time.monotonic() - debut, 3), True
        ecoule = time.monotonic() - debut
        if ecoule >= limite:
            return None, round(ecoule, 3), False
        time.sleep(min(pause, limite - ecoule))


def images_du_resultat(entree, max_images=None):
    """Extrait les références d'images d'une entrée d'historique.

    Returns:
        list: ``[{filename, subfolder, type, node_id}]`` (ordre stable).
    """
    if not isinstance(entree, dict):
        return []
    plafond = MAX_IMAGES if max_images is None else max(1, min(int(max_images), MAX_IMAGES))
    sorties = entree.get("outputs")
    references = []
    if not isinstance(sorties, dict):
        return references
    for node_id, sortie in sorties.items():
        if not isinstance(sortie, dict):
            continue
        for image in sortie.get("images") or []:
            if not isinstance(image, dict):
                continue
            nom = image.get("filename")
            if not isinstance(nom, str) or not nom.strip():
                continue
            references.append({
                "filename": nom,
                "subfolder": image.get("subfolder") or "",
                "type": image.get("type") or "output",
                "node_id": node_id,
            })
            if len(references) >= plafond:
                return references
    return references


def telecharger_image(reference):
    """``GET /view`` — octets d'une image de sortie (bornés).

    Returns:
        tuple: ``(octets, type_mime)``.
    """
    if not isinstance(reference, dict):
        raise ErreurComfy("référence d'image invalide")
    parametres = urllib.parse.urlencode({
        "filename": str(reference.get("filename") or ""),
        "subfolder": str(reference.get("subfolder") or ""),
        "type": str(reference.get("type") or "output"),
    })
    statut, donnees = requete("GET", "/view?" + parametres, lecture_max=MAX_IMAGE_OCTETS)
    if statut != 200 or not isinstance(donnees, (bytes, bytearray)):
        raise ErreurComfy("GET /view n'a pas rendu d'image (statut %s)" % statut, statut)
    octets = bytes(donnees)
    if not octets:
        raise ErreurComfy("image vide renvoyée par /view")
    return octets, _type_mime_image(str(reference.get("filename") or ""))


def _type_mime_image(nom):
    extension = os.path.splitext(nom.lower())[1]
    return {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
    }.get(extension, "application/octet-stream")


# ── Catalogue de nœuds (object_info) ────────────────────────────────────


def _reduire_definition(classe):
    """Forme réduite d'une classe de nœud (jamais d'exception)."""
    entree = {"input": {}}
    try:
        input_types = classe.INPUT_TYPES()
        if isinstance(input_types, dict):
            entree["input"] = input_types
    except Exception:
        pass
    for cle, attribut in (("display_name", "TITLE"), ("category", "CATEGORY"),
                          ("output", "RETURN_TYPES"), ("output_name", "RETURN_NAMES"),
                          ("description", "DESCRIPTION")):
        valeur = getattr(classe, attribut, None)
        if isinstance(valeur, (str, list, tuple)) and valeur:
            entree[cle] = valeur
    return entree


def definition_noeud(type_noeud):
    """Définition réduite d'UN type de nœud (coût minimal), ou ``None``.

    Évite de construire tout le catalogue (des milliers de classes) quand un
    outil n'a besoin que des widgets d'un seul type.
    """
    if not isinstance(type_noeud, str) or not type_noeud.strip():
        return None
    nom = type_noeud.strip()
    try:  # pragma: no cover - runtime ComfyUI
        import nodes as _nodes  # type: ignore

        classe = (getattr(_nodes, "NODE_CLASS_MAPPINGS", None) or {}).get(nom)
        if classe is not None:
            return _reduire_definition(classe)
    except Exception:
        pass
    catalogue, _source = catalogue_noeuds()
    definition = catalogue.get(nom)
    return definition if isinstance(definition, dict) else None


def catalogue_noeuds():
    """``{type: définition réduite}`` depuis le registre du serveur.

    Source 1 : ``nodes.NODE_CLASS_MAPPINGS`` (in-process, aucun appel réseau).
    Source 2 (seulement si le module n'est pas importable — le serveur répond
    forcément, on est DANS le serveur) : ``GET /object_info`` local, borné.

    Returns:
        tuple: ``(catalogue, source)`` — ``catalogue`` peut être vide.
    """
    try:  # pragma: no cover - runtime ComfyUI
        import nodes as _nodes  # type: ignore

        mapping = getattr(_nodes, "NODE_CLASS_MAPPINGS", None)
        if isinstance(mapping, dict) and mapping:
            return (
                {str(cle): _reduire_definition(cls) for cle, cls in mapping.items()},
                "registre",
            )
    except Exception:
        pass
    try:
        statut, donnees = requete("GET", "/object_info")
        if statut == 200 and isinstance(donnees, dict) and donnees:
            reduit = {}
            for type_noeud, entree in donnees.items():
                if not isinstance(entree, dict):
                    continue
                item = {"input": entree.get("input") or {}}
                for cle in ("display_name", "category", "output", "output_name"):
                    if entree.get(cle):
                        item[cle] = entree[cle]
                reduit[str(type_noeud)] = item
            return reduit, "object_info"
    except Exception as e:  # pragma: no cover - défense
        logging.warning("[MCP] catalogue de nœuds indisponible: %s", e)
    return {}, "indisponible"


# ── Fichiers de workflow (dossier workflows UNIQUEMENT) ─────────────────

#: Caractères interdits dans un chemin relatif de workflow (défense en amont).
_CARACTERES_INTERDITS = ("\x00", "://")


def dossier_workflows():
    """``<ComfyUI>/user/default/workflows`` (source unique : aih/routes.py)."""
    from aih import routes as _routes

    return _routes._get_workflows_dir()


def resoudre_chemin(rel_path):
    """Résout un chemin RELATIF sous le dossier des workflows (ou refuse).

    Refus EXPLICITES (jamais de normalisation silencieuse) : chemin absolu,
    segment ``..``, schéma d'URL, caractère nul, fichier non ``.json``.
    Réutilise ``aih.routes._resolve_workflow_path`` (même règle que la
    réparation de workflow : préfixe ``workflows/`` accepté, ``commonpath``
    vérifié).

    Raises:
        ErreurChemin: chemin refusé.
    """
    if not isinstance(rel_path, str) or not rel_path.strip():
        raise ErreurChemin("chemin de workflow requis (relatif, sous workflows/)")
    brut = rel_path.strip()
    if any(c in brut for c in _CARACTERES_INTERDITS):
        raise ErreurChemin("chemin refusé : caractère ou schéma interdit")
    normalise = brut.replace("\\", "/")
    if normalise.startswith("/") or (len(normalise) > 1 and normalise[1] == ":"):
        raise ErreurChemin("chemin refusé : un chemin ABSOLU n'est jamais accepté")
    if ".." in [segment for segment in normalise.split("/") if segment]:
        raise ErreurChemin("chemin refusé : remontée '..' interdite")
    if len(normalise) > 512:
        raise ErreurChemin("chemin refusé : trop long")
    base = dossier_workflows()
    from aih import routes as _routes

    resolu = _routes._resolve_workflow_path(base, normalise)
    if not resolu:
        raise ErreurChemin(
            "chemin refusé : doit être un fichier .json sous workflows/"
        )
    # Défense en profondeur : interdit aussi une évasion par lien symbolique.
    try:
        base_reelle = os.path.realpath(base)
        cible_reelle = os.path.realpath(resolu)
        if os.path.commonpath([base_reelle, cible_reelle]) != base_reelle:
            raise ErreurChemin("chemin refusé : sort du dossier des workflows")
    except ValueError:
        raise ErreurChemin("chemin refusé : sort du dossier des workflows")
    return resolu


def chemin_relatif(absolu):
    """Chemin relatif au dossier des workflows, en notation ``/``."""
    try:
        return os.path.relpath(absolu, dossier_workflows()).replace(os.sep, "/")
    except Exception:  # pragma: no cover - défense
        return os.path.basename(absolu)


def lister_workflows():
    """Liste bornée des workflows sauvegardés (``.json`` sous ``workflows/``)."""
    from aih import routes as _routes

    entrees = _routes._list_workflow_files(dossier_workflows()) or []
    tronque = max(0, len(entrees) - MAX_WORKFLOWS)
    return entrees[:MAX_WORKFLOWS], tronque


def lire_workflow(rel_path):
    """Lit et valide un fichier de workflow.

    Returns:
        tuple: ``(workflow, meta)`` où ``meta = {path, size, mtime}``.

    Raises:
        ErreurChemin: chemin refusé.
        ErreurFichier: fichier absent, trop gros, illisible ou non-objet JSON.
    """
    chemin = resoudre_chemin(rel_path)
    if not os.path.isfile(chemin):
        raise ErreurFichier("fichier de workflow introuvable: %s" % chemin_relatif(chemin))
    try:
        taille = os.path.getsize(chemin)
        mtime = os.path.getmtime(chemin)
    except OSError as e:
        raise ErreurFichier("fichier de workflow illisible: %s" % e)
    if taille > MAX_FICHIER_OCTETS:
        raise ErreurFichier(
            "fichier de workflow trop volumineux (%d octets > %d)"
            % (taille, MAX_FICHIER_OCTETS)
        )
    try:
        with open(chemin, "r", encoding="utf-8") as f:
            donnees = json.load(f)
    except Exception as e:
        raise ErreurFichier("fichier de workflow illisible (JSON invalide): %s" % e)
    if not isinstance(donnees, dict):
        raise ErreurFichier("le workflow doit être un objet JSON (racine {…})")
    return donnees, {
        "path": chemin_relatif(chemin),
        "size": taille,
        "mtime": mtime,
    }


def ecrire_workflow(rel_path, workflow, sauvegarde=True):
    """Écrit un workflow de façon atomique (sauvegarde ``.bak`` si écrasement).

    Args:
        rel_path: chemin relatif sous ``workflows/`` (refusé s'il s'évade).
        workflow: objet JSON du workflow (racine ``{…}``).
        sauvegarde: créer ``<fichier>.bak`` quand la cible existe déjà.

    Returns:
        dict: ``{path, backup, size, created}``.

    Raises:
        ErreurChemin: chemin refusé.
        ErreurFichier: contenu non conforme, ou écriture impossible.
    """
    if not isinstance(workflow, dict):
        raise ErreurFichier("seul un objet JSON peut être écrit comme workflow")
    chemin = resoudre_chemin(rel_path)
    try:
        serialise = json.dumps(workflow, ensure_ascii=False, indent=2)
    except Exception as e:
        raise ErreurFichier("workflow non sérialisable en JSON: %s" % e)
    if len(serialise.encode("utf-8")) > MAX_FICHIER_OCTETS:
        raise ErreurFichier(
            "workflow trop volumineux (%d octets > %d)"
            % (len(serialise.encode("utf-8")), MAX_FICHIER_OCTETS)
        )
    existait = os.path.isfile(chemin)
    from aih import routes as _routes

    try:
        sauvegarde_chemin = _routes._atomic_write_json(
            chemin, workflow, make_backup=bool(sauvegarde and existait)
        )
    except Exception as e:
        raise ErreurFichier("écriture impossible: %s" % e)
    try:
        taille = os.path.getsize(chemin)
    except OSError:  # pragma: no cover - défense
        taille = len(serialise.encode("utf-8"))
    return {
        "path": chemin_relatif(chemin),
        "backup": chemin_relatif(sauvegarde_chemin) if sauvegarde_chemin else None,
        "size": taille,
        "created": not existait,
    }


# ── Diffusion WebSocket (outils « canvas ») ─────────────────────────────


def diffuser(evenement, donnees):
    """Diffuse un événement aux clients ComfyUI via ``PromptServer.send_sync``.

    ⚠️ La passerelle n'a AUCUN canvas : ces outils ne modifient rien côté
    serveur, ils publient une intention que les clients connectés appliquent.

    Returns:
        bool: True si l'événement a été remis au serveur.
    """
    instance = _instance_serveur()
    envoyer = getattr(instance, "send_sync", None)
    if not callable(envoyer):
        return False
    try:
        envoyer(str(evenement), donnees)
        return True
    except Exception as e:  # pragma: no cover - défense
        logging.warning("[MCP] diffusion WebSocket impossible: %s", e)
        return False


def nom_evenement(action):
    """Nom d'événement WebSocket namespacé (``aih-mcp-<action>``)."""
    return PREFIXE_EVENEMENT + str(action).strip().lower().replace("_", "-")


# ── Utilitaires ────────────────────────────────────────────────────────


def _resume(donnees):
    """Résumé COURT d'une réponse serveur (jamais de dump)."""
    if isinstance(donnees, (bytes, bytearray)):
        return "%d octets" % len(donnees)
    if isinstance(donnees, dict):
        for cle in ("error", "message", "node_errors"):
            valeur = donnees.get(cle)
            if valeur:
                texte = valeur if isinstance(valeur, str) else json.dumps(
                    valeur, ensure_ascii=False
                )
                return texte[:400]
        return ", ".join(sorted(list(donnees))[:6]) or "réponse vide"
    return str(donnees)[:200]

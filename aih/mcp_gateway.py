# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_gateway.py — Passerelle MCP du pack (transport + authentification).

Ce module livre le **lot ②** de la passerelle MCP : le transport
(« Streamable HTTP »), l'authentification par jeton et le protocole JSON-RPC
2.0 complet. Il ne contient **AUCUN outil métier** : les outils de lecture /
écriture (modèles, workflows, réparation…) arriveront au lot ③ et s'enregistreront
dans ``OUTILS`` via le décorateur :func:`outil`.

Transport retenu
----------------
``POST /mcp`` (JSON-RPC 2.0, réponse ``application/json``) **uniquement**.

Le flux SSE serveur→client (``GET /mcp``) n'est PAS implémenté :
``GET /mcp`` répond ``405 Method Not Allowed`` avec ``Allow: POST``, ce qui est
exactement ce que la spécification Streamable HTTP prescrit à un serveur qui
n'offre pas de flux. Un appel ``tools/call`` ordinaire n'en a pas besoin.

Le serveur est **SANS ÉTAT** (choix justifié) : aucun ``Mcp-Session-Id`` n'est
émis ni exigé. Raisons : (1) un registre d'outils est global, il n'existe aucun
état de session à isoler ; (2) une session côté serveur est une carte
attaquable (fixation / rejeu / fuite mémoire non bornée) pour zéro bénéfice ;
(3) l'authentification est vérifiée à CHAQUE requête, donc rien ne dépend d'un
entretien de session. Un client MCP qui envoie ``Mcp-Session-Id`` est accepté
l'en-tête est simplement ignoré.

Authentification (PREMIÈRE du pack)
-----------------------------------
``Authorization: Bearer <jeton>``, comparaison à temps constant
(``hmac.compare_digest``). Le jeton vit dans ``blobby.json`` — le MÊME fichier
que les barrières produit existantes (``blobbyShellAccess``,
``blobbyWebDownload``, ``blobbyModelKnowledge``), lu via les helpers de
``aih/routes.py`` (source unique du chemin et de la lecture défensive). Clés :

- ``blobbyMcpEnabled`` : interrupteur DÉDIÉ du serveur MCP (strict ``is True``,
  fail-closed). ⚠️ Volontairement DISTINCT de ``blobbyShellAccess`` /
  ``blobbyWebDownload``, qui sont des permissions d'OUTIL (elles décideront au
  lot ③ quels outils sont listés), jamais des droits d'accès au serveur.
- ``blobbyMcpToken`` : jeton aléatoire ≥ 32 octets (``secrets.token_urlsafe(32)``).
- ``blobbyMode`` : mode du companion quand il est publié côté serveur ;
  toute valeur autre que ``active`` vaut « Inactif » ⇒ refus (``503``).

Sans jeton, mauvais jeton ⇒ ``401`` **sans aucun détail** (le corps ne dit pas
si le serveur est actif, ni si un jeton existe). Serveur désactivé ou Blobby
inactif ⇒ ``503`` (après authentification réussie seulement).

Codes de réponse du transport :

- ``401`` : jeton absent / invalide / non configuré ;
- ``503`` : jeton valide mais serveur désactivé ou Blobby inactif ;
- ``403`` : en-tête ``Origin`` étranger (anti-DNS-rebinding, MUST de la spec) ;
- ``400`` : JSON invalide (``-32700``), message JSON-RPC invalide (``-32600``)
  ou en-tête ``MCP-Protocol-Version`` non supporté (-32600) ;
- ``413`` : corps au-delà de ``MAX_CORPS_OCTETS`` ;
- ``200`` : message JSON-RPC valide (y compris les erreurs ``-32601``/``-32602``) ;
- ``202`` : notification (aucun corps, conformément à JSON-RPC 2.0).

Conformité Streamable HTTP (spec 2025-06-18) :

- l'en-tête ``MCP-Protocol-Version`` est contrôlé sur ``POST /mcp`` **et**
  ``GET /mcp`` : présent + méthode ≠ ``initialize`` + valeur inconnue ⇒ ``400``
  (absent ⇒ toléré : la spec le rend obligatoire côté CLIENT après négociation) ;
- l'en-tête ``Origin`` est contrôlé sur les deux routes : absent ⇒ accepté,
  présent ⇒ seul l'hôte du serveur ou la boucle locale est admis, sinon ``403``
  avec un corps JSON-RPC SANS ``id`` (aucune information d'état révélée).

⚠️ ``POST /mcp`` est EXCLU du middleware CSRF du pack (``__init__.py``) : un
client MCP n'envoie ni ``Origin`` ni ``Referer``, et son authentification est
un jeton Bearer (aucun cookie, donc aucune surface CSRF). Le contrôle
``Origin`` exigé par la spec est fait PAR LA PASSERELLE (``403`` + corps
JSON-RPC), jamais par le middleware CSRF (qui ne doit pas répondre à /mcp).
"""

import asyncio
import contextvars
import hmac
import json
import logging
import os
import secrets
import time

from aiohttp import web

try:  # import à plat (tests) / relatif (package aih)
    from aih import http_body
except ImportError:  # pragma: no cover - package aih
    from .. import http_body  # type: ignore

# ── Constantes de protocole ─────────────────────────────────────────────

# Version la plus récente que ce serveur implémente (MCP 2025-06-18).
PROTOCOLE_VERSION = "2025-06-18"

# Versions acceptées en écho lors de l'``initialize`` (négociation) : si le
# client demande une version connue, on la renvoie ; sinon on impose la nôtre.
# ⚠️ « 2024-11-05 » est ABSENT À DESSEIN : cette révision du protocole décrit le
# transport HTTP+SSE (deux points d'entrée), pas le Streamable HTTP (POST /mcp).
PROTOCOLES_SUPPORTES = ("2025-06-18", "2025-03-26")

# En-tête par lequel le client annonce la version négociée (spec 2025-06-18).
ENTETE_VERSION = "MCP-Protocol-Version"

# Hôtes de la boucle locale admis comme ``Origin`` (développement, UI locale).
HOTES_BOUCLE_LOCALE = ("localhost", "127.0.0.1", "::1")

NOM_SERVEUR = "comfyui-ai-helper"
VERSION_SERVEUR = "1.0.0"

# Plafond dur du corps d'une requête MCP (1 Mio) : une requête JSON-RPC
# légitime (appel d'outil) tient largement en dessous. Au-delà ⇒ 413.
MAX_CORPS_OCTETS = 1024 * 1024

# Codes d'erreur JSON-RPC 2.0 (+ code interne MCP pour les erreurs serveur).
ERREUR_PARSE = -32700
ERREUR_REQUETE = -32600
ERREUR_METHODE = -32601
ERREUR_PARAMS = -32602
ERREUR_INTERNE = -32603

# Clés de réglages (toutes dans blobby.json, comme les barrières existantes).
CLE_ACTIVE = "blobbyMcpEnabled"
CLE_JETON = "blobbyMcpToken"
CLE_MODE = "blobbyMode"

# Seule valeur du mode companion qui autorise la passerelle.
MODE_ACTIF = "active"

# Fenêtre de fraîcheur du compteur « N clients connectés » (secondes).
FENETRE_CLIENTS = 90.0

# Taille minimales (en octets d'entropie) exigée d'un jeton : 32 octets ⇒
# secrets.token_urlsafe(32) produit 43 caractères base64url.
ENTROPIE_JETON_OCTETS = 32

# En-têtes HTTP du transport.
ENTETE_JETON = "Authorization"
PREFIXE_BEARER = "bearer"

# Méthodes JSON-RPC implémentées par ce lot.
METHODES_SUPPORTEES = (
    "initialize",
    "notifications/initialized",
    "ping",
    "tools/list",
    "tools/call",
)

# ── Accès aux réglages (blobby.json : MÊME fichier, MÊMES helpers) ───────


def fichier_reglages():
    """Chemin de ``blobby.json`` — SOURCE UNIQUE : ``aih/routes._get_blobby_file``.

    Aucun second système de réglages n'est créé : la résolution du chemin (dont
    la migration paresseuse de l'ancien emplacement) reste celle du pack.
    Fonction volontairement surchargeable (les tests injectent ``tmp_path``).
    """
    from aih import routes as _routes

    return _routes._get_blobby_file()


def lire_reglages():
    """Contenu de ``blobby.json`` (lecture défensive, jamais d'exception).

    Délègue à ``aih/routes._blobby_settings`` : fichier absent, illisible ou
    corrompu ⇒ ``{}`` (les réglages prennent alors leur défaut fail-closed).
    """
    from aih import routes as _routes

    return _routes._blobby_settings()


def ecrire_reglage(cle, valeur):
    """Écrit UNE clé dans ``blobby.json`` (écriture atomique, clés inconnues gardées).

    Réutilise le fichier de ``POST /aih/blobby/save`` (aucun second système) :
    les clés déjà présentes (apparence, chat, barrières…) sont conservées
    telles quelles. Écriture dans un fichier temporaire puis ``os.replace`` :
    un arrêt brutal ne laisse jamais un JSON tronqué.
    """
    chemin = fichier_reglages()
    donnees = {}
    if os.path.isfile(chemin):
        try:
            with open(chemin, "r", encoding="utf-8") as f:
                contenu = json.load(f)
            if isinstance(contenu, dict):
                donnees = contenu
        except Exception as e:  # pragma: no cover - chemin défensif
            logging.warning(f"[MCP] blobby.json illisible, réécriture partielle: {e}")
    donnees[cle] = valeur
    dossier = os.path.dirname(chemin)
    if dossier:
        os.makedirs(dossier, exist_ok=True)
    temporaire = f"{chemin}.tmp"
    with open(temporaire, "w", encoding="utf-8") as f:
        json.dump(donnees, f, indent=2, ensure_ascii=False)
    os.replace(temporaire, chemin)
    return valeur


def mcp_actif():
    """True seulement si le serveur MCP a été explicitement activé.

    Strict ``is True`` (``"true"``, ``1``, ``"on"`` refusés) et lecture AU
    MOMENT DE L'APPEL (jamais mise en cache) : la désactivation prend effet
    immédiatement. Fichier absent/corrompu ⇒ ``False`` (fail-closed).
    """
    try:
        return lire_reglages().get(CLE_ACTIVE) is True
    except Exception as e:  # pragma: no cover - chemin défensif
        logging.warning(f"[MCP] état d'activation illisible: {e}")
        return False


def mode_blobby_actif():
    """False si le mode du companion est publié et vaut « Inactif ».

    ``blobbyMode`` n'est publié côté serveur (``blobby.json``) que lorsque le
    companion le pousse ; **clé absente ⇒ pas de blocage** (l'interrupteur
    ``blobbyMcpEnabled`` fait foi). Valeur publiée booléenne acceptée
    (``True`` = actif). Toute valeur textuelle autre que ``active`` ⇒ inactif
    (fail-closed).
    """
    try:
        valeur = lire_reglages().get(CLE_MODE)
    except Exception as e:  # pragma: no cover - chemin défensif
        logging.warning(f"[MCP] mode Blobby illisible: {e}")
        return False
    if valeur is None:
        return True
    if isinstance(valeur, bool):
        return valeur
    if isinstance(valeur, str):
        return valeur.strip().lower() == MODE_ACTIF
    return True


# ── Jeton Bearer ────────────────────────────────────────────────────────


def jeton_actuel():
    """Jeton configuré (chaîne nettoyée) ou ``""`` s'il n'y en a aucun."""
    try:
        valeur = lire_reglages().get(CLE_JETON)
    except Exception as e:  # pragma: no cover - chemin défensif
        logging.warning(f"[MCP] jeton illisible: {e}")
        return ""
    if not isinstance(valeur, str):
        return ""
    return valeur.strip()


def generer_jeton():
    """Génère ET persiste un jeton neuf (≥ 32 octets d'entropie).

    ``secrets.token_urlsafe(32)`` ⇒ 256 bits d'entropie, 43 caractères
    base64url (donc sans espace ni caractère de contrôle, utilisable tel quel
    dans un en-tête ``Authorization``). L'écrasement du réglage INVALIDE
    immédiatement l'ancien jeton : il n'existe qu'un seul jeton à la fois.
    """
    jeton = secrets.token_urlsafe(ENTROPIE_JETON_OCTETS)
    ecrire_reglage(CLE_JETON, jeton)
    return jeton


def regenerer_jeton():
    """Alias explicite : régénérer = écraser (l'ancien jeton ne vaut plus rien)."""
    return generer_jeton()


def assurer_jeton():
    """Jeton existant, ou jeton créé à la première activation."""
    return jeton_actuel() or generer_jeton()


def masquer_jeton(jeton):
    """Forme MASQUÉE d'un jeton pour l'affichage des réglages.

    Ne montre que les 4 derniers caractères : assez pour reconnaître « lequel »
    sans jamais exposer le secret dans une capture d'écran ou un journal.
    """
    if not jeton:
        return ""
    if len(jeton) <= 8:
        return "•" * len(jeton)
    return "•" * 8 + jeton[-4:]


def jeton_fourni(entetes):
    """Extrait le jeton d'un en-tête ``Authorization: Bearer <token>``."""
    try:
        brut = (entetes.get(ENTETE_JETON) or "").strip()
    except Exception:  # pragma: no cover - entêtes exotiques
        return ""
    if not brut:
        return ""
    morceaux = brut.split(None, 1)
    if len(morceaux) != 2 or morceaux[0].strip().lower() != PREFIXE_BEARER:
        return ""
    return morceaux[1].strip()


def _comparer_jetons(fourni, attendu):
    """Comparaison à TEMPS CONSTANT (jamais ``==`` sur un secret)."""
    try:
        return hmac.compare_digest(
            fourni.encode("utf-8"), attendu.encode("utf-8")
        )
    except Exception:  # pragma: no cover - encodage impossible
        return False


def autorisation(entetes):
    """Code de statut d'accès : ``200`` (accordé), ``401`` ou ``503``.

    ORDRE VOLONTAIRE : l'authentification est évaluée AVANT l'état du serveur.
    Un appelant non authentifié reçoit donc TOUJOURS ``401``, même quand le
    serveur est désactivé : la réponse ne révèle jamais « le serveur existe et
    il est actif » (pas d'énumération d'état).
    """
    attendu = jeton_actuel()
    fourni = jeton_fourni(entetes)
    # Aucun jeton configuré ⇒ rien ne peut être accordé (fail-closed).
    if not attendu or not fourni or not _comparer_jetons(fourni, attendu):
        return 401
    if not mcp_actif():
        return 503
    if not mode_blobby_actif():
        return 503
    return 200


# ── Compteur de clients (mémoire seule, aucune persistance) ──────────────

_CLIENTS_VUS = {}


def _purger_clients(maintenant=None):
    maintenant = time.monotonic() if maintenant is None else maintenant
    perimes = [
        identifiant
        for identifiant, vu in _CLIENTS_VUS.items()
        if maintenant - vu > FENETRE_CLIENTS
    ]
    for identifiant in perimes:
        _CLIENTS_VUS.pop(identifiant, None)
    return _CLIENTS_VUS


def noter_client(identifiant):
    """Enregistre qu'un client authentifié vient d'appeler la passerelle."""
    try:
        _CLIENTS_VUS[str(identifiant or "?")] = time.monotonic()
        _purger_clients()
    except Exception:  # pragma: no cover - jamais bloquant
        pass


def clients_connectes():
    """Nombre de clients distincts vus dans la fenêtre de fraîcheur."""
    try:
        return len(_purger_clients())
    except Exception:  # pragma: no cover - jamais bloquant
        return 0


def reinitialiser_clients():
    """Vide le compteur (tests, et redémarrage du serveur)."""
    _CLIENTS_VUS.clear()


#: Identité du client MCP en cours de traitement (journal structuré des outils).
#: Jamais le jeton : seulement le pair distant résolu par :func:`_identite_client`.
_CLIENT_COURANT = contextvars.ContextVar("aih_mcp_client", default="")


def client_courant():
    """Identifiant du client qui a déclenché l'appel d'outil en cours (ou ``""``).

    Alimenté par le transport (``POST /mcp``) puis lu par les outils qui
    journalisent (``shell_run``, ``web_download``) pour répondre à « qui l'a
    demandé ». Une valeur vide signifie « appel direct » (tests, script).
    """
    try:
        return _CLIENT_COURANT.get() or ""
    except Exception:  # pragma: no cover - contexte exotique
        return ""


# ── Permissions d'outils ────────────────────────────────────────────────
#
# Une permission est un NOM symbolique, résolu ici à chaque appel (jamais mis
# en cache : la révocation est immédiate). Un outil dont la permission est
# REFUSÉE n'est pas listé par ``tools/list`` — il n'est pas non plus appelable
# (même réponse qu'un outil inconnu : aucune fuite sur ce qui existe).
# Un nom de permission ABSENT de la table ⇒ refus (fail-closed).

#: Clés de ``blobby.json`` propres aux permissions de la passerelle.
CLE_PERM_LECTURE = "blobbyMcpPermLecture"
CLE_PERM_ECRITURE = "blobbyMcpPermEcriture"


def _permission_shell():
    from aih import routes as _routes

    return _routes._blobby_shell_access_enabled()


def _permission_web():
    from aih import routes as _routes

    return _routes._blobby_web_download_enabled()


def _valeur_permission(cle, defaut):
    """Valeur EFFECTIVE d'une permission (lue à chaque appel, fail-closed).

    Seul ``True`` ouvre la permission ; une clé absente prend le ``defaut``
    déclaré par le catalogue ; toute autre valeur (``"true"``, ``1``, ``"on"``)
    ferme (strict ``is True``).
    """
    try:
        valeur = lire_reglages().get(cle)
    except Exception as e:  # pragma: no cover - chemin défensif
        logging.warning(f"[MCP] permission '{cle}' illisible: {e}")
        return False
    if valeur is None:
        return bool(defaut)
    return valeur is True


def _permission_lecture():
    """Lecture seule : OUVERTE par défaut, refermable depuis l'interface."""
    return _valeur_permission(CLE_PERM_LECTURE, True)


def _permission_ecriture():
    """Écriture / exécution : FERMÉE par défaut (aucun outil mutant sans accord)."""
    return _valeur_permission(CLE_PERM_ECRITURE, False)


PERMISSIONS = {
    # Lecture seule (lister / lire / résumer / schéma / état).
    "lecture": _permission_lecture,
    # ⚠️ Écriture : toute mutation de fichier, toute exécution (POST /prompt),
    # toute action sur la file et toute diffusion canvas. Fail-closed.
    "ecriture": _permission_ecriture,
    # Barrières produit EXISTANTES, réutilisées comme permissions d'OUTIL
    # (elles ne décident jamais de l'accès au SERVEUR, cf. module docstring).
    "shell": _permission_shell,
    "web": _permission_web,
}

#: Catalogue des permissions exposé à l'interface (onglet « AIH · MCP »).
#
# ⚠️ SOURCE UNIQUE : l'interface web construit ses cases à cocher À PARTIR de
# cette liste (aucune permission ne peut exister sans contrôle visible, et
# aucun contrôle ne peut exister sans permission). ``cle`` est la clé de
# ``blobby.json`` réellement écrite ; ``shared`` signale une barrière produit
# PARTAGÉE avec Blobby (une seule case commande les deux, par construction).
PERMISSION_CATALOGUE = (
    {
        "id": "lecture",
        "cle": CLE_PERM_LECTURE,
        "defaut": True,
        "shared": False,
        "label_key": "settings.mcpPermLecture",
        "help_key": "settings.mcpPermLectureHint",
    },
    {
        "id": "ecriture",
        "cle": CLE_PERM_ECRITURE,
        "defaut": False,
        "shared": False,
        "label_key": "settings.mcpPermEcriture",
        "help_key": "settings.mcpPermEcritureHint",
    },
    {
        "id": "shell",
        "cle": "blobbyShellAccess",
        "defaut": False,
        "shared": True,
        "label_key": "settings.mcpPermShell",
        "help_key": "settings.mcpPermShellHint",
    },
    {
        "id": "web",
        "cle": "blobbyWebDownload",
        "defaut": False,
        "shared": True,
        "label_key": "settings.mcpPermWeb",
        "help_key": "settings.mcpPermWebHint",
    },
)

#: Index du catalogue par identifiant de permission.
PERMISSION_PAR_ID = {entree["id"]: entree for entree in PERMISSION_CATALOGUE}


def _permission_tools(registre=None):
    """``{permission: [noms d'outils]}`` (borné, pour l'affichage des réglages)."""
    source = OUTILS if registre is None else registre
    repartition = {ident: [] for ident in PERMISSIONS}
    for nom, entree in source.items():
        if not isinstance(entree, dict):
            continue
        ident = entree.get("permission")
        if ident in repartition:
            repartition[ident].append(nom)
    return {ident: sorted(noms) for ident, noms in repartition.items()}


def etat_permissions():
    """État EFFECTIF des permissions (+ outils concernés) pour l'interface."""
    repartition = _permission_tools()
    etat = {}
    for entree in PERMISSION_CATALOGUE:
        ident = entree["id"]
        etat[ident] = {
            "value": permission_accordee({"permission": ident}),
            "key": entree["cle"],
            "shared": entree["shared"],
            "default": entree["defaut"],
            "label_key": entree["label_key"],
            "help_key": entree["help_key"],
            "tools": repartition.get(ident, []),
        }
    return etat


def definir_permissions(demandees):
    """Écrit des permissions (mêmes clés que la passerelle lit vraiment).

    Args:
        demandees: ``{identifiant: bool}`` — TOUTES les entrées sont validées
            AVANT la première écriture (aucun demi-état).

    Returns:
        dict: l'état effectif relu après écriture.

    Raises:
        ValueError: identifiant inconnu, valeur non booléenne ou corps vide.
    """
    if not isinstance(demandees, dict) or not demandees:
        raise ValueError("permissions doit être un objet non vide")
    inconnues = sorted(set(demandees) - set(PERMISSION_PAR_ID))
    if inconnues:
        raise ValueError("permission(s) inconnue(s): " + ", ".join(inconnues))
    for ident, valeur in demandees.items():
        if not isinstance(valeur, bool):
            raise ValueError(f"permission '{ident}' : booléen attendu")
    for ident, valeur in demandees.items():
        ecrire_reglage(PERMISSION_PAR_ID[ident]["cle"], valeur)
    return etat_permissions()


def permission_accordee(entree):
    """True si la permission déclarée par l'outil est accordée maintenant."""
    if not isinstance(entree, dict):
        return False
    nom = entree.get("permission")
    if nom is None:
        return True
    verificateur = PERMISSIONS.get(nom)
    if verificateur is None:
        return False
    try:
        return bool(verificateur())
    except Exception as e:
        logging.warning(f"[MCP] permission '{nom}' illisible: {e}")
        return False


# ── Registre d'outils ───────────────────────────────────────────────────

# {nom: {description, schema_json, handler, permission}} — rempli par le
# décorateur ``@outil`` (lot ③ : les outils métier s'y ajouteront).
OUTILS = {}


def outil(nom, description, schema_json=None, permission=None):
    """Décorateur d'enregistrement d'un outil MCP.

    Args:
        nom: nom exposé par ``tools/list`` (unique).
        description: texte lu par le client LLM.
        schema_json: schéma JSON des ``arguments`` (objet). ``None`` ⇒
            ``{"type": "object", "properties": {}, "additionalProperties": False}``.
        permission: nom symbolique résolu dans :data:`PERMISSIONS` (``None``
            ⇒ toujours autorisé).
    """

    def _enregistrer(handler):
        OUTILS[nom] = {
            "description": str(description or ""),
            "schema_json": schema_json or {"type": "object", "properties": {}},
            "handler": handler,
            "permission": permission,
        }
        return handler

    return _enregistrer


def outils_visibles(registre=None):
    """Sous-ensemble du registre dont la permission est ACCORDÉE maintenant."""
    source = OUTILS if registre is None else registre
    return {
        nom: entree
        for nom, entree in source.items()
        if isinstance(entree, dict) and permission_accordee(entree)
    }


# ── Outil trivial de bout en bout (LOT ② : AUCUN outil métier) ───────────


@outil(
    "server_info",
    "Identité et état de la passerelle MCP du pack ComfyUI-AI-Helper : "
    "version, version de protocole, permissions actives et outils exposés.",
    schema_json={"type": "object", "properties": {}, "additionalProperties": False},
    permission="lecture",
)
def _outil_server_info(arguments):
    """Renvoie l'état de la passerelle — preuve que la chaîne est complète."""
    noms = sorted(outils_visibles())
    donnees = {
        "server": {
            "name": NOM_SERVEUR,
            "version": VERSION_SERVEUR,
            "protocolVersion": PROTOCOLE_VERSION,
            "transport": "streamable-http (POST only)",
            "stateless": True,
        },
        "pack": "ComfyUI-AI-Helper",
        "permissions": {
            nom: permission_accordee({"permission": nom})
            for nom in sorted(PERMISSIONS)
        },
        "permission_keys": {
            nom: entree["cle"] for nom, entree in sorted(PERMISSION_PAR_ID.items())
        },
        "tools": noms,
        "tool_count": len(noms),
        "clients": clients_connectes(),
    }
    return [{"type": "text", "text": json.dumps(donnees, ensure_ascii=False, indent=2)}]


# ── JSON-RPC 2.0 ────────────────────────────────────────────────────────


def _erreur(id_message, code, message, donnees=None):
    erreur = {"code": code, "message": message}
    if donnees is not None:
        erreur["data"] = donnees
    return {"jsonrpc": "2.0", "id": id_message, "error": erreur}


def _resultat(id_message, resultat):
    return {"jsonrpc": "2.0", "id": id_message, "result": resultat}


def _valider_arguments(entree, arguments):
    """Validation MINIMALE du schéma (objet, requis, pas de clé inconnue).

    Pas de dépendance à un validateur JSON-Schema complet : les outils de ce
    lot n'ont aucun paramètre. Les outils du lot ③ pourront durcir localement.
    """
    if not isinstance(arguments, dict):
        return "les arguments doivent être un objet JSON"
    schema = entree.get("schema_json") if isinstance(entree, dict) else None
    if not isinstance(schema, dict):
        return None
    requis = schema.get("required") or []
    manquants = [cle for cle in requis if cle not in arguments]
    if manquants:
        return "arguments requis manquants: " + ", ".join(sorted(manquants))
    proprietes = schema.get("properties")
    if schema.get("additionalProperties") is False and isinstance(proprietes, dict):
        inconnus = [cle for cle in arguments if cle not in proprietes]
        if inconnus:
            return "arguments inconnus: " + ", ".join(sorted(inconnus))
    return None


def _negocier_protocole(params):
    """Écho de la version demandée si elle est connue, sinon la nôtre."""
    if isinstance(params, dict):
        demandee = params.get("protocolVersion")
        if isinstance(demandee, str) and demandee in PROTOCOLES_SUPPORTES:
            return demandee
    return PROTOCOLE_VERSION


def _initialiser(params, contexte):
    contexte["initialise"] = True
    return {
        "protocolVersion": _negocier_protocole(params),
        # Capacité « tools » déclarée : le client sait qu'il peut lister/appeler.
        "capabilities": {"tools": {"listChanged": False}},
        "serverInfo": {
            "name": NOM_SERVEUR,
            "title": "ComfyUI-AI-Helper MCP",
            "version": VERSION_SERVEUR,
        },
        "instructions": (
            "Passerelle MCP du pack ComfyUI-AI-Helper. Transport : POST /mcp "
            "(JSON-RPC 2.0), serveur sans état. Les outils exposés dépendent "
            "des permissions accordées (lecture / ecriture / shell / web) : "
            "tools/list ne montre que les outils autorisés MAINTENANT."
        ),
    }


def _lister_outils(registre):
    outils = []
    for nom, entree in sorted(outils_visibles(registre).items()):
        schema = entree.get("schema_json")
        if not isinstance(schema, dict):
            schema = {"type": "object", "properties": {}}
        outils.append(
            {
                "name": nom,
                "description": entree.get("description", ""),
                "inputSchema": schema,
            }
        )
    return {"tools": outils}


def _appeler_outil(params, registre, contexte=None):
    """Exécute un outil. Toute anomalie devient une erreur JSON-RPC PROPRE."""
    if not isinstance(params, dict):
        return _erreur(None, ERREUR_PARAMS, "params doit être un objet")
    nom = params.get("name")
    if not isinstance(nom, str) or not nom.strip():
        return _erreur(None, ERREUR_PARAMS, "name d'outil requis")
    nom = nom.strip()
    visibles = outils_visibles(registre)
    entree = visibles.get(nom)
    if entree is None:
        # Outil inexistant OU permission refusée : MÊME réponse (aucune fuite).
        return _erreur(None, ERREUR_PARAMS, f"outil inconnu: {nom}")
    arguments = params.get("arguments")
    if arguments is None:
        arguments = {}
    probleme = _valider_arguments(entree, arguments)
    if probleme:
        return _erreur(None, ERREUR_PARAMS, probleme)
    handler = entree.get("handler")
    if not callable(handler):
        return _erreur(None, ERREUR_INTERNE, "outil indisponible")
    # Le client demandeur n'est connu que du transport : il est publié dans un
    # ContextVar le temps de l'appel (journal structuré des outils, jamais le jeton).
    client = (contexte or {}).get("client") if isinstance(contexte, dict) else ""
    jeton_contexte = _CLIENT_COURANT.set(str(client or ""))
    try:
        contenu = handler(arguments)
    except Exception:
        # JAMAIS de trace dans la réponse : le détail reste dans le journal.
        logging.exception(f"[MCP] échec de l'outil '{nom}'")
        return _erreur(None, ERREUR_INTERNE, f"échec de l'outil: {nom}")
    finally:
        _CLIENT_COURANT.reset(jeton_contexte)
    if isinstance(contenu, dict):
        return {"jsonrpc": "2.0", "result": contenu}
    if not isinstance(contenu, list):
        contenu = [{"type": "text", "text": str(contenu)}]
    return {"jsonrpc": "2.0", "result": {"content": contenu, "isError": False}}


def _repondre(methode, params, id_message, contexte, registre):
    if methode == "initialize":
        return _resultat(id_message, _initialiser(params, contexte))
    if methode == "ping":
        return _resultat(id_message, {})
    if methode == "tools/list":
        return _resultat(id_message, _lister_outils(registre))
    if methode == "tools/call":
        reponse = _appeler_outil(params, registre, contexte)
        # L'erreur interne de ``_appeler_outil`` porte un id nul : on le recale.
        reponse["id"] = id_message
        return reponse
    return _erreur(
        id_message,
        ERREUR_METHODE,
        f"méthode inconnue: {methode}",
        {"supported": list(METHODES_SUPPORTEES)},
    )


def traiter_message(message, contexte=None, registre=None):
    """Traite UN message JSON-RPC 2.0 déjà décodé.

    Returns:
        dict | None: la réponse JSON-RPC, ou ``None`` pour une notification
        (aucun corps ne doit être renvoyé).
    """
    contexte = {} if contexte is None else contexte
    registre = OUTILS if registre is None else registre

    if isinstance(message, list):
        # Lot ② : les lots JSON-RPC ne sont pas supportés (retirés de MCP).
        return {
            "jsonrpc": "2.0",
            "id": None,
            "error": {
                "code": ERREUR_REQUETE,
                "message": "lots JSON-RPC non supportés",
            },
        }
    if not isinstance(message, dict):
        return _erreur(None, ERREUR_REQUETE, "message JSON-RPC invalide")

    methode = message.get("method")
    # Une NOTIFICATION est une requête SANS ``id`` et AVEC une méthode : un
    # message sans méthode n'est jamais une notification, c'est une requête
    # invalide (elle doit donc recevoir une erreur ``-32600``, pas un silence).
    est_notification = "id" not in message
    id_message = message.get("id")

    if message.get("jsonrpc") != "2.0" or not isinstance(methode, str) or not methode:
        return _erreur(id_message, ERREUR_REQUETE, "message JSON-RPC invalide")

    params = message.get("params")

    if est_notification:
        # ``notifications/initialized`` (et toute notification) : aucun corps.
        if methode == "notifications/initialized":
            contexte["initialise"] = True
        return None

    return _repondre(methode, params, id_message, contexte, registre)


def traiter_corps(corps, contexte=None, registre=None):
    """Décode un corps d'octets puis traite le message.

    Returns:
        tuple: ``(statut_http, reponse|None)``. ``400`` + erreur JSON-RPC pour
        un JSON invalide (``-32700``) ou un message structurellement invalide
        (``-32600``) ; ``200`` pour les autres messages.
    """
    try:
        texte = corps.decode("utf-8") if isinstance(corps, (bytes, bytearray)) else corps
        message = json.loads(texte)
    except Exception:
        return 400, _erreur(None, ERREUR_PARSE, "JSON invalide")
    try:
        reponse = traiter_message(message, contexte, registre)
    except Exception:
        logging.exception("[MCP] erreur interne pendant le traitement")
        return 200, _erreur(None, ERREUR_INTERNE, "erreur interne")
    if reponse is None:
        return 202, None
    statut = 400 if reponse.get("error", {}).get("code") in (
        ERREUR_PARSE,
        ERREUR_REQUETE,
    ) else 200
    return statut, reponse


# ── Routes aiohttp (PromptServer) ───────────────────────────────────────


def _loguer(methode, nom_outil, statut, debut):
    """Journalisation SANS jeton : méthode, outil, durée, statut seulement."""
    duree_ms = int((time.monotonic() - debut) * 1000)
    logging.info(
        "[MCP] method=%s tool=%s status=%d duration_ms=%d",
        methode,
        nom_outil,
        statut,
        duree_ms,
    )


def _identite_client(request):
    """Identifiant de client pour le compteur : pair distant (jamais le jeton)."""
    transport = request.transport
    pair = transport.get_extra_info("peername") if transport is not None else None
    if isinstance(pair, (tuple, list)) and pair:
        return str(pair[0])
    return str(getattr(request, "remote", "") or "?")


def _statut_vers_reponse(statut, entetes=None):
    """Réponse d'échec d'accès — corps SANS détail sur l'état du serveur."""
    if statut == 401:
        return web.json_response(
            {"error": "unauthorized"},
            status=401,
            headers={"WWW-Authenticate": 'Bearer realm="mcp"'},
        )
    return web.json_response({"error": "service unavailable"}, status=503)


def _hote_normalise(valeur):
    """« http://Hote:8188/chemin » → « hote:8188 » (minuscules), sinon None."""
    if not isinstance(valeur, str):
        return None
    valeur = valeur.strip().lower()
    if not valeur:
        return None
    if "://" in valeur:
        valeur = valeur.split("://", 1)[1]
    valeur = valeur.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if "@" in valeur:
        valeur = valeur.rsplit("@", 1)[1]
    valeur = valeur.strip()
    return valeur or None


def _hote_seul(valeur):
    """« [::1]:8188 » / « hote:port » / « hote » → le nom d'hôte seul."""
    if not isinstance(valeur, str):
        return ""
    if valeur.startswith("["):
        fin = valeur.find("]")
        if fin != -1:
            return valeur[1:fin]
    if valeur.count(":") == 1:
        return valeur.split(":", 1)[0]
    return valeur


def _origin_autorise(request):
    """``Origin`` absent ⇒ accepté ; présent ⇒ hôte du serveur ou boucle locale.

    MUST de la spécification (anti-DNS-rebinding) : un ``Origin`` étranger est
    refusé même avec un jeton valide (un navigateur hostile peut présenter le
    jeton d'un autre onglet ou sonder l'endpoint local).
    """
    origin = request.headers.get("Origin")
    if origin is None:
        return True
    normalise = _hote_normalise(origin)
    if normalise is None:
        return False
    if _hote_seul(normalise) in HOTES_BOUCLE_LOCALE:
        return True
    attendu = _hote_normalise(request.host)
    return bool(attendu) and normalise == attendu


def _version_protocole_refusee(request, methode=None):
    """True si l'en-tête ``MCP-Protocol-Version`` est PRÉSENT et non supporté.

    ``initialize`` est exempté : aucune version n'est négociée avant lui. Un
    en-tête ABSENT est toléré (la spec le rend obligatoire côté client APRÈS
    négociation, pas côté serveur).
    """
    version = request.headers.get(ENTETE_VERSION)
    if version is None:
        return False
    if methode == "initialize":
        return False
    return version.strip() not in PROTOCOLES_SUPPORTES


def _reponse_origin_refuse():
    """``403`` : corps JSON-RPC SANS ``id`` (aucune information d'état)."""
    return web.json_response(
        {"jsonrpc": "2.0",
         "error": {"code": ERREUR_REQUETE, "message": "Origin non autorisée"}},
        status=403,
    )


def _reponse_version_refusee():
    """``400`` : version de protocole annoncée non supportée (JSON-RPC -32600)."""
    return web.json_response(
        {"jsonrpc": "2.0",
         "id": None,
         "error": {
             "code": ERREUR_REQUETE,
             "message": "MCP-Protocol-Version non supportée",
             "data": {"supported": list(PROTOCOLES_SUPPORTES)},
         }},
        status=400,
    )


def _methode_du_corps(corps):
    """Méthode JSON-RPC déclarée par un corps d'octets (None si illisible)."""
    try:
        texte = corps.decode("utf-8") if isinstance(corps, (bytes, bytearray)) else corps
        message = json.loads(texte)
    except Exception:
        return None
    if isinstance(message, dict) and isinstance(message.get("method"), str):
        return message["method"]
    return None


def enregistrer_routes(r):
    """Enregistre le groupe MCP (transport + réglages) sur ``routes``.

    Args:
        r: objet ``routes`` du PromptServer (ou ``web.RouteTableDef``).
    """

    @r.post("/mcp")
    async def mcp_post_route(request):
        """Endpoint MCP Streamable HTTP (JSON-RPC 2.0), réponse JSON."""
        debut = time.monotonic()
        methode_log = "-"
        outil_log = "-"
        statut_log = 500
        try:
            statut_acces = autorisation(request.headers)
            if statut_acces != 200:
                statut_log = statut_acces
                return _statut_vers_reponse(statut_acces)

            # MUST (spec 2025-06-18) : ``Origin`` étranger ⇒ 403 AVANT tout
            # traitement (anti-DNS-rebinding). Absent ⇒ client non navigateur.
            if not _origin_autorise(request):
                statut_log = 403
                return _reponse_origin_refuse()

            identite = _identite_client(request)
            noter_client(identite)

            try:
                # Lecture COMPLÈTE bornée : ``StreamReader.read(n)`` ne rend que
                # le premier tampon (~128 Kio) et tronquerait un message
                # JSON-RPC volumineux (gros appel d'outil) — JSON illisible.
                corps = await http_body.read_body_bounded(request, MAX_CORPS_OCTETS)
            except Exception:
                statut_log = 400
                return web.json_response(
                    {"jsonrpc": "2.0", "id": None,
                     "error": {"code": ERREUR_PARSE, "message": "corps illisible"}},
                    status=400,
                )
            if corps is None:
                statut_log = 413
                return web.json_response(
                    {"jsonrpc": "2.0", "id": None,
                     "error": {"code": ERREUR_REQUETE, "message": "corps trop volumineux"}},
                    status=413,
                )

            # MUST (spec 2025-06-18) : version annoncée inconnue ⇒ 400, sauf
            # pour ``initialize`` (aucune version négociée avant lui) ;
            # en-tête absent ⇒ toléré.
            if _version_protocole_refusee(request, _methode_du_corps(corps)):
                statut_log = 400
                return _reponse_version_refusee()

            contexte = {"client": identite}
            # ⚠️ Les outils du lot ③ font des entrées/sorties BLOQUANTES (fichiers,
            # HTTP local borné) : le traitement tourne dans un thread pour ne
            # jamais figer la boucle d'événements du serveur ComfyUI.
            statut, reponse = await asyncio.get_running_loop().run_in_executor(
                None, traiter_corps, corps, contexte
            )
            statut_log = statut
            # Journalisation informative (jamais le jeton, jamais le corps).
            try:
                message = json.loads(corps.decode("utf-8"))
                if isinstance(message, dict):
                    methode_log = str(message.get("method") or "-")
                    params = message.get("params")
                    if isinstance(params, dict) and isinstance(params.get("name"), str):
                        outil_log = params["name"]
            except Exception:
                pass

            if reponse is None:
                return web.Response(status=202)
            return web.json_response(reponse, status=statut)
        except Exception:
            logging.exception("[MCP] échec inattendu de POST /mcp")
            statut_log = 500
            return web.json_response(
                {"jsonrpc": "2.0", "id": None,
                 "error": {"code": ERREUR_INTERNE, "message": "erreur interne"}},
                status=500,
            )
        finally:
            _loguer(methode_log, outil_log, statut_log, debut)

    @r.get("/mcp")
    async def mcp_get_route(request):
        """Aucun flux SSE serveur→client dans ce lot ⇒ ``405`` + ``Allow: POST``.

        Conforme à la spécification Streamable HTTP : un serveur qui n'offre pas
        de flux doit répondre 405. L'authentification est vérifiée AVANT, pour
        ne pas révéler l'existence de l'endpoint à un appelant anonyme. Les
        contrôles ``Origin`` (403) et ``MCP-Protocol-Version`` (400) s'appliquent
        ICI AUSSI : ce sont ceux de la spec, pas seulement ceux de POST.
        """
        statut_acces = autorisation(request.headers)
        if statut_acces != 200:
            return _statut_vers_reponse(statut_acces)
        if not _origin_autorise(request):
            return _reponse_origin_refuse()
        if _version_protocole_refusee(request):
            return _reponse_version_refusee()
        return web.Response(
            status=405,
            headers={"Allow": "POST"},
            text="MCP SSE stream not offered; use POST /mcp",
        )

    @r.get("/aih/mcp/status")
    async def aih_mcp_status_route(request):
        """État des réglages MCP (jeton MASQUÉ sauf ``?reveal=1``)."""
        reveal = (request.query.get("reveal") or "").strip().lower() in ("1", "true", "yes")
        jeton = jeton_actuel()
        return web.json_response({
            "enabled": mcp_actif(),
            "mode": MODE_ACTIF if mode_blobby_actif() else "inactive",
            "token_present": bool(jeton),
            "token": jeton if reveal else masquer_jeton(jeton),
            "token_masked": masquer_jeton(jeton),
            "clients": clients_connectes(),
            "protocol_version": PROTOCOLE_VERSION,
            "server": {"name": NOM_SERVEUR, "version": VERSION_SERVEUR},
            "transport": "streamable-http-post-only",
            "stateless": True,
            # ⚠️ Permissions EFFECTIVES : l'onglet « AIH · MCP » affiche
            # exactement ce que la passerelle applique maintenant.
            "permissions": etat_permissions(),
            # ⚠️ Réglages de l'outil shell (racine cwd, délais, plafond de
            # sortie) : l'interface construit ses contrôles À PARTIR de cette
            # liste — aucun réglage n'est éditable seulement à la main.
            "shell": _etat_reglages_shell(),
            "tools_visible": sorted(outils_visibles()),
        })

    @r.post("/aih/mcp/shell")
    async def aih_mcp_shell_route(request):
        """Écrit les réglages de l'outil ``shell_run`` (racine, délais, plafond).

        Corps : ``{settings: {<id>: valeur}}`` (les identifiants sont ceux du
        catalogue ``mcp_shell.REGLAGES_CATALOGUE``). Toutes les valeurs sont
        validées AVANT la première écriture : aucun demi-état.
        """
        from aih import mcp_shell

        try:
            corps = await request.json()
        except Exception:
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        if not isinstance(corps, dict):
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        demandes = corps.get("settings", corps)
        try:
            etat = mcp_shell.definir_reglages_shell(demandes)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=400)
        except Exception:  # pragma: no cover - écriture disque
            logging.exception("[MCP] écriture des réglages shell impossible")
            return web.json_response({"error": "écriture impossible"}, status=500)
        return web.json_response({"shell": etat})

    @r.post("/aih/mcp/permissions")
    async def aih_mcp_permissions_route(request):
        """Active / désactive des permissions d'OUTIL depuis l'interface web.

        Corps : ``{permissions: {lecture?: bool, ecriture?: bool, shell?: bool,
        web?: bool}}``. Les clés écrites sont CELLES que la passerelle lit
        (``blobbyMcpPermLecture``, ``blobbyMcpPermEcriture``, et les barrières
        partagées ``blobbyShellAccess`` / ``blobbyWebDownload``) : aucune
        seconde source de vérité, aucun fichier à éditer à la main.
        """
        try:
            corps = await request.json()
        except Exception:
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        if not isinstance(corps, dict):
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        demandees = corps.get("permissions", corps)
        try:
            etat = definir_permissions(demandees)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=400)
        except Exception as e:  # pragma: no cover - écriture disque
            logging.exception("[MCP] écriture des permissions impossible")
            return web.json_response({"error": "écriture impossible"}, status=500)
        return web.json_response({"permissions": etat})

    @r.post("/aih/mcp/enabled")
    async def aih_mcp_enabled_route(request):
        """Active / désactive le serveur MCP (jeton créé à la première activation)."""
        try:
            corps = await request.json()
        except Exception:
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        if not isinstance(corps, dict) or not isinstance(corps.get("enabled"), bool):
            return web.json_response({"error": "enabled (booléen) requis"}, status=400)
        active = corps["enabled"]
        cree = False
        if active and not jeton_actuel():
            assurer_jeton()
            cree = True
        ecrire_reglage(CLE_ACTIVE, active)
        return web.json_response({
            "enabled": active,
            "token_created": cree,
            "token_masked": masquer_jeton(jeton_actuel()),
            "token_present": bool(jeton_actuel()),
        })

    @r.post("/aih/mcp/token")
    async def aih_mcp_token_route(request):
        """Régénère le jeton (l'ANCIEN devient immédiatement invalide)."""
        jeton = regenerer_jeton()
        return web.json_response({
            "token": jeton,
            "token_masked": masquer_jeton(jeton),
            "enabled": mcp_actif(),
        })

    # Pont « canvas actif » (publication d'état par la page + file d'ordres) :
    # les routes vivent dans ``aih/mcp_canvas.py`` et sont protégées par le
    # middleware CSRF du pack (même origine), contrairement à ``/mcp``.
    try:
        from aih import mcp_canvas

        mcp_canvas.enregistrer_routes(r)
    except Exception:  # pragma: no cover - défense
        logging.exception("[MCP] routes du pont canvas indisponibles")

    return r


# ── Outils métier (lot ③) et durcis (lot ④) ────────────────────────────
#
# ⚠️ Import en FIN de module : ``aih/mcp_outils.py`` utilise ``outil``,
# ``OUTILS`` et ``PERMISSIONS`` définis plus haut, et s'enregistre au chargement.
# ``mcp_shell`` / ``mcp_web`` font de même (outils ``shell_run`` et
# ``web_download``, permissions ``shell`` / ``web``). Un échec de chargement est
# JOURNALISÉ (le transport reste debout, la liste d'outils est simplement plus
# courte) : aucune passerelle à moitié cassée en silence.
for _nom_module in ("mcp_canvas", "mcp_outils", "mcp_shell", "mcp_web"):
    try:
        try:
            __import__(f"aih.{_nom_module}")
        except ImportError:  # pragma: no cover - import relatif (package aih)
            __import__(f"..{_nom_module}", globals(), locals(), [_nom_module], 1)
    except Exception:  # pragma: no cover - défense
        logging.exception("[MCP] chargement du module '%s' impossible", _nom_module)


def _etat_reglages_shell():
    """État des réglages shell pour l'interface (liste vide si module absent)."""
    try:
        from aih import mcp_shell

        return mcp_shell.etat_reglages_shell()
    except Exception:  # pragma: no cover - défense
        logging.exception("[MCP] état des réglages shell indisponible")
        return []

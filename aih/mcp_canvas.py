# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_canvas.py — pont « CANVAS ACTIF » de la passerelle MCP.

Le problème résolu : les outils MCP de fichiers lisent/écrivent
``<ComfyUI>/user/default/workflows/``. Le graphe OUVERT dans le navigateur,
lui, n'existe que dans la page. Ce module établit le pont dans les DEUX sens :

- **page → serveur** : ``js/holaf_canvas_bridge.js`` publie l'état du graphe
  ouvert (``app.graph.serialize()``, format UI) sur ``POST /aih/mcp/canvas``.
  Le serveur garde le DERNIER état **en mémoire** (aucune écriture disque) et
  renvoie, dans la même réponse, la liste des ordres en attente ;
- **serveur → page** : un outil MCP qui vise le canvas actif dépose un ORDRE
  (identifiant, opération, arguments) dans une file. La page le récupère au
  tick suivant, l'exécute sur le **graphe vivant** et renvoie son RÉSULTAT sur
  ``POST /aih/mcp/canvas/resultat``. L'appel MCP attend ce résultat (attente
  bornée) et rend ce que la page a réellement fait.

Règles tenues :

1. **Péremption** — au-delà de :data:`PEREMPTION_S` sans publication, l'état
   est déclaré périmé : les outils répondent « aucune page ComfyUI ouverte /
   état périmé (dernière publication il y a X s) », jamais une exception nue.
2. **Attente bornée** — un ordre sans réponse est abandonné au bout de
   :data:`ATTENTE_ORDRE_S` avec un message lisible (page fermée, rechargée, ou
   pont JS absent).
3. **Rien sur le disque** — l'état et la file vivent en mémoire : redémarrer
   ComfyUI ne laisse aucun résidu. La seule écriture de fichier d'un outil
   canvas passe par ``mcp_comfy.ecrire_workflow`` (sauvegarde ``.bak``).
4. **Bornes** — le corps de ``POST /aih/mcp/canvas`` est plafonné à
   :data:`MAX_CORPS_OCTETS` (413 au-delà) et le JSON rendu par un outil à
   :data:`MAX_JSON_RENDU`.

⚠️ Les constantes de ce module ne sont PAS des réglages utilisateur : il n'y
a aucun contrôle dans l'onglet « AIH · MCP » parce qu'aucune valeur n'est
persistée (rien dans ``blobby.json``). Les changer demande une modification de
code — c'est assumé et signalé.
"""

import itertools
import json
import logging
import threading
import time

try:  # import à plat (tests) / relatif (package aih)
    from aih import http_body
    from aih import mcp_comfy
    from aih import mcp_graph
except ImportError:  # pragma: no cover - package aih
    from .. import http_body  # type: ignore
    from .. import mcp_comfy  # type: ignore
    from .. import mcp_graph  # type: ignore

try:
    from aiohttp import web  # type: ignore
except Exception:  # pragma: no cover - aiohttp toujours présent sous ComfyUI
    web = None


# ── Constantes (aucune n'est un réglage utilisateur) ─────────────────────

#: Au-delà de cet âge la publication est PÉRIMÉE (page fermée ou pont absent).
#: La page publie toutes les 3 s : 60 s = ~20 publications manquées.
PEREMPTION_S = 60.0

#: Attente maximale d'une réponse de la page à un ordre (secondes).
#: La page interroge le serveur toutes les ~1 s : 15 s = 15 ticks manqués.
ATTENTE_ORDRE_S = 15.0

#: Plafond du corps accepté par ``POST /aih/mcp/canvas`` (8 Mio).
MAX_CORPS_OCTETS = 8 * 1024 * 1024

#: Plafond du JSON rendu par ``workflow_actif_json`` / ``workflow_read`` actif (2 Mio).
MAX_JSON_RENDU = 2 * 1024 * 1024

#: Purge des ordres terminés / abandonnés (secondes).
DUREE_ORDRE_S = 300.0

#: Bornes du résumé lisible renvoyé par ``workflow_actif``.
MAX_NOEUDS_RESUME = 200
MAX_LIENS_RESUME = 400
MAX_GROUPES_RESUME = 100
MAX_WIDGETS_NOEUD = 16
MAX_TEXTE_WIDGET = 160

ETAT_EN_ATTENTE = "en_attente"
ETAT_ENVOYE = "envoye"
ETAT_TERMINE = "termine"

#: Champ non fourni par la page (≠ ``None``, qui est une information).
_INCONNU = object()


class ErreurCanvas(Exception):
    """Refus ou indisponibilité du pont canvas (message destiné à l'utilisateur)."""


# ── État en mémoire ─────────────────────────────────────────────────────

_VERROU = threading.RLock()

_ETAT = {
    "recu_le": None,
    "workflow": None,
    "signature": None,
    "nom_fichier": None,
    "modifie": None,
    "client": None,
    "publications": 0,
    "octets": 0,
}

_ORDRES = {}
_COMPTEUR = itertools.count(1)


def reinitialiser():
    """Vide l'état et la file (tests, ou redémarrage logique)."""
    with _VERROU:
        _ETAT.update({
            "recu_le": None,
            "workflow": None,
            "signature": None,
            "nom_fichier": None,
            "modifie": None,
            "client": None,
            "publications": 0,
            "octets": 0,
        })
        for entree in list(_ORDRES.values()):
            evenement = entree.get("evenement")
            if isinstance(evenement, threading.Event):
                evenement.set()
        _ORDRES.clear()


# ── Formatage lisible ───────────────────────────────────────────────────


def _age_lisible(secondes):
    try:
        valeur = max(0.0, float(secondes))
    except Exception:  # pragma: no cover - défense
        return "?"
    if valeur < 1.0:
        return "moins d'1"
    if valeur < 60.0:
        return "%d" % round(valeur)
    if valeur < 3600.0:
        return "%d min %02d" % (int(valeur // 60), int(valeur % 60))
    return "%d h %02d" % (int(valeur // 3600), int((valeur % 3600) // 60))


# ── Publication d'état (page → serveur) ─────────────────────────────────


def _nom_fichier_normalise(valeur):
    """Chemin du workflow actif ramené sous ``user/default/workflows/``.

    Le frontend donne ``workflows/foo.json`` (``ComfyWorkflow.path``) ; les
    outils MCP raisonnent en chemin RELATIF au dossier des workflows
    (``foo.json``). Un chemin absolu ou remontant (``..``) est écarté (``None``).
    """
    if not isinstance(valeur, str):
        return None
    texte = valeur.strip().replace("\\", "/")
    while texte.startswith("./"):
        texte = texte[2:]
    texte = texte.lstrip("/")
    for prefixe in ("user/default/workflows/", "workflows/"):
        if texte.startswith(prefixe):
            texte = texte[len(prefixe):]
            break
    if not texte or ".." in texte:
        return None
    return texte


def publier_etat(workflow=_INCONNU, signature=_INCONNU, nom_fichier=_INCONNU,
                 modifie=_INCONNU, client=_INCONNU, maintenant=None):
    """Enregistre la publication d'une page ComfyUI.

    Args:
        workflow: graphe OUVERT au format UI (``app.graph.serialize()``).
            Omis (ou ``None``) ⇒ la page signale seulement qu'elle est vivante
            et que le graphe n'a pas changé : l'état précédent est conservé.
        signature: empreinte du graphe calculée par la page (informative).
        nom_fichier: chemin du workflow actif, ou ``None`` si inconnu.
        modifie: ``True``/``False`` selon le frontend, ``None`` si indéterminable.
        client: identifiant de la page (onglet) qui publie.

    Returns:
        dict: l'état enregistré (copie superficielle).

    Raises:
        ValueError: ``workflow`` fourni mais ce n'est pas un objet JSON.
    """
    if maintenant is None:
        maintenant = time.time()
    if workflow is not _INCONNU and workflow is not None:
        if not isinstance(workflow, dict):
            raise ValueError("workflow doit être un objet JSON (racine {…})")
    with _VERROU:
        _ETAT["recu_le"] = float(maintenant)
        _ETAT["publications"] = int(_ETAT.get("publications") or 0) + 1
        if signature is not _INCONNU:
            _ETAT["signature"] = signature if isinstance(signature, str) else None
        if client is not _INCONNU:
            _ETAT["client"] = str(client) if client is not None else None
        if workflow is not _INCONNU and isinstance(workflow, dict):
            _ETAT["workflow"] = workflow
            _ETAT["nom_fichier"] = _nom_fichier_normalise(nom_fichier)
            _ETAT["modifie"] = modifie if isinstance(modifie, bool) else None
            try:
                _ETAT["octets"] = len(json.dumps(workflow, ensure_ascii=False))
            except Exception:  # pragma: no cover - défense
                _ETAT["octets"] = 0
        elif nom_fichier is not _INCONNU or modifie is not _INCONNU:
            # La page complète (ou corrige) les métadonnées sans renvoyer le graphe.
            if nom_fichier is not _INCONNU:
                _ETAT["nom_fichier"] = _nom_fichier_normalise(nom_fichier)
            if modifie is not _INCONNU:
                _ETAT["modifie"] = modifie if isinstance(modifie, bool) else None
        return dict(_ETAT)


def age_etat(maintenant=None):
    """Âge de la dernière publication (secondes), ou ``None`` si aucune."""
    if maintenant is None:
        maintenant = time.time()
    with _VERROU:
        recu = _ETAT.get("recu_le")
    if recu is None:
        return None
    return max(0.0, float(maintenant) - float(recu))


def message_absence(maintenant=None):
    """Message lisible expliquant pourquoi il n'y a pas de canvas exploitable."""
    age = age_etat(maintenant)
    if age is None:
        return (
            "aucune page ComfyUI ouverte : aucune publication du canvas n'a "
            "jamais été reçue (ouvrez ComfyUI dans un navigateur, le pont JS "
            "publie le graphe ouvert)"
        )
    with _VERROU:
        a_un_graphe = isinstance(_ETAT.get("workflow"), dict)
    if not a_un_graphe:
        return (
            "aucune page ComfyUI ouverte : la page publie (%s s) mais aucun "
            "graphe n'a été reçu (sérialisation impossible côté page, ou "
            "graphe au-delà du plafond de %d octets)"
            % (_age_lisible(age), MAX_CORPS_OCTETS)
        )
    if age > PEREMPTION_S:
        return (
            "aucune page ComfyUI ouverte : état du canvas PÉRIMÉ (dernière "
            "publication il y a %s s, péremption %s s) — la page est fermée ou "
            "le pont JS ne publie plus"
            % (_age_lisible(age), _age_lisible(PEREMPTION_S))
        )
    return (
        "aucune page ComfyUI ouverte : état du canvas inexploitable "
        "(dernière publication il y a %s s)" % _age_lisible(age)
    )


def etat_courant(maintenant=None, peremption=None):
    """État publié s'il est FRAIS, sinon :class:`ErreurCanvas` lisible.

    Returns:
        dict: ``{recu_le, age_s, workflow, signature, nom_fichier, modifie,
        client, publications, octets}``.
    """
    if maintenant is None:
        maintenant = time.time()
    seuil = PEREMPTION_S if peremption is None else float(peremption)
    with _VERROU:
        etat = dict(_ETAT)
    recu = etat.get("recu_le")
    if recu is None or not isinstance(etat.get("workflow"), dict):
        raise ErreurCanvas(message_absence(maintenant))
    age = max(0.0, float(maintenant) - float(recu))
    if age > seuil:
        raise ErreurCanvas(message_absence(maintenant))
    etat["age_s"] = round(age, 3)
    return etat


# ── File d'ordres (serveur → page) ──────────────────────────────────────


def _purger_ordres(maintenant):
    """Retire les ordres trop vieux (appelé sous verrou)."""
    trop_vieux = [
        identifiant
        for identifiant, entree in _ORDRES.items()
        if maintenant - float(entree.get("cree_le") or maintenant) > DUREE_ORDRE_S
    ]
    for identifiant in trop_vieux:
        _ORDRES.pop(identifiant, None)


def ordres_a_executer(maintenant=None):
    """Ordres en attente, marqués « envoyés » (la page les exécute ensuite)."""
    if maintenant is None:
        maintenant = time.time()
    with _VERROU:
        _purger_ordres(maintenant)
        sortie = []
        for identifiant, entree in sorted(_ORDRES.items(),
                                          key=lambda item: item[1].get("cree_le") or 0):
            if entree.get("etat") != ETAT_EN_ATTENTE:
                continue
            entree["etat"] = ETAT_ENVOYE
            entree["envoye_le"] = maintenant
            sortie.append({
                "id": identifiant,
                "operation": entree["operation"],
                "arguments": entree["arguments"],
            })
        return sortie


def enregistrer_resultat(identifiant, ok, donnees=None, erreur=None):
    """Enregistre le résultat d'un ordre exécuté par la page.

    Returns:
        bool: ``True`` si l'ordre était encore attendu (``False`` = inconnu
        ou déjà expiré : le résultat est ignoré, sans erreur).
    """
    with _VERROU:
        entree = _ORDRES.get(str(identifiant))
        if entree is None or entree.get("etat") == ETAT_TERMINE:
            return False
        entree["ok"] = bool(ok)
        entree["donnees"] = donnees
        entree["erreur"] = None if erreur is None else str(erreur)
        entree["snapshot_id"] = None
        if isinstance(donnees, dict) and isinstance(donnees.get("snapshot_id"), str):
            entree["snapshot_id"] = donnees["snapshot_id"]
        entree["etat"] = ETAT_TERMINE
        entree["termine_le"] = time.time()
        evenement = entree.get("evenement")
        if isinstance(evenement, threading.Event):
            evenement.set()
        return True


def appeler(operation, arguments=None, attente=None):
    """Dépose un ordre à la page et attend son résultat (attente BORNÉE).

    Args:
        operation: nom de l'opération exécutée par le pont JS.
        arguments: arguments (objet JSON) transmis tels quels.
        attente: attente maximale en secondes (défaut :data:`ATTENTE_ORDRE_S`).

    Returns:
        dict: ``{id, ok, donnees, erreur, snapshot_id}``.

    Raises:
        ErreurCanvas: aucune page ouverte (ou état périmé), ou pas de réponse
            dans le délai imparti.
    """
    delai = ATTENTE_ORDRE_S if attente is None else max(0.0, float(attente))
    maintenant = time.time()
    etat_courant(maintenant)  # lève ErreurCanvas si aucune page / état périmé
    with _VERROU:
        _purger_ordres(maintenant)
        identifiant = "c%d" % next(_COMPTEUR)
        entree = {
            "id": identifiant,
            "operation": str(operation),
            "arguments": dict(arguments) if isinstance(arguments, dict) else {},
            "cree_le": maintenant,
            "etat": ETAT_EN_ATTENTE,
            "evenement": threading.Event(),
        }
        _ORDRES[identifiant] = entree
    repondu = entree["evenement"].wait(delai)
    with _VERROU:
        _ORDRES.pop(identifiant, None)
        if not repondu:
            raise ErreurCanvas(
                "pas de réponse de la page ComfyUI en %s s : ordre « %s » "
                "abandonné (page fermée, rechargée, ou pont JS du pack absent)"
                % (_age_lisible(delai), operation)
            )
        return {
            "id": identifiant,
            "ok": bool(entree.get("ok")),
            "donnees": entree.get("donnees"),
            "erreur": entree.get("erreur"),
            "snapshot_id": entree.get("snapshot_id"),
        }


# ── Résumé lisible du canvas actif ──────────────────────────────────────


def _texte_court(valeur, max_longueur=MAX_TEXTE_WIDGET):
    if isinstance(valeur, str):
        texte = valeur
    else:
        try:
            texte = json.dumps(valeur, ensure_ascii=False)
        except Exception:  # pragma: no cover - défense
            texte = str(valeur)
    if len(texte) > max_longueur:
        texte = texte[: max_longueur - 1] + "…"
    return texte


def _widgets_noeud(noeud):
    """Widgets principaux d'un nœud du graphe vivant (noms quand ils existent)."""
    valeurs = mcp_graph.valeurs_widgets(noeud)
    noms = mcp_graph.noms_widgets(noeud)
    if isinstance(valeurs, dict):
        cles = list(valeurs.keys())[:MAX_WIDGETS_NOEUD]
        return {str(cle): _texte_court(valeurs.get(cle)) for cle in cles}
    sortie = {}
    for index, valeur in enumerate(list(valeurs)[:MAX_WIDGETS_NOEUD]):
        nom = None
        if isinstance(noms, list) and index < len(noms):
            nom = noms[index]
        sortie[str(nom if nom else index)] = _texte_court(valeur)
    return sortie


def _liens_resumes(graphe):
    liens = []
    bruts = graphe.get("links") if isinstance(graphe, dict) else None
    if isinstance(bruts, list):
        for lien in bruts:
            if isinstance(lien, (list, tuple)) and len(lien) >= 5:
                liens.append({"id": lien[0], "origin_id": lien[1], "origin_slot": lien[2],
                              "target_id": lien[3], "target_slot": lien[4]})
            elif isinstance(lien, dict):
                liens.append({
                    "id": lien.get("id"),
                    "origin_id": lien.get("origin_id"),
                    "origin_slot": lien.get("origin_slot"),
                    "target_id": lien.get("target_id"),
                    "target_slot": lien.get("target_slot"),
                })
    return liens


def resume_canvas(etat=None, maintenant=None):
    """Résumé PARLANT du graphe ouvert (nom, âge, nœuds, liens, groupes).

    Assez riche pour que le LLM en parle sans autre appel : identifiants,
    types, titres, widgets principaux de chaque nœud, liens, groupes et
    subgraphs.
    """
    if maintenant is None:
        maintenant = time.time()
    if etat is None:
        etat = etat_courant(maintenant)
    workflow = etat.get("workflow") if isinstance(etat.get("workflow"), dict) else {}
    noeuds_bruts = workflow.get("nodes") if isinstance(workflow.get("nodes"), list) else []
    noeuds = []
    for noeud in noeuds_bruts[:MAX_NOEUDS_RESUME]:
        if not isinstance(noeud, dict):
            continue
        noeuds.append({
            "id": noeud.get("id"),
            "type": noeud.get("type"),
            "title": noeud.get("title"),
            "mode": noeud.get("mode"),
            "pos": noeud.get("pos"),
            "widgets": _widgets_noeud(noeud),
        })
    liens = _liens_resumes(workflow)[:MAX_LIENS_RESUME]
    groupes = []
    bruts = workflow.get("groups") if isinstance(workflow.get("groups"), list) else []
    for index, groupe in enumerate(bruts[:MAX_GROUPES_RESUME]):
        if not isinstance(groupe, dict):
            continue
        groupes.append({
            "index": index,
            "title": groupe.get("title"),
            "bounding": groupe.get("bounding"),
            "color": groupe.get("color"),
        })
    resume_graphe = {}
    try:
        resume_graphe = mcp_graph.resume(workflow)
    except Exception as e:  # pragma: no cover - défense
        resume_graphe = {"error": str(e)}
    return {
        "source": "canvas actif (graphe OUVERT dans la page ComfyUI, non le fichier)",
        "nom_fichier": etat.get("nom_fichier"),
        "modifie": etat.get("modifie"),
        "publie_il_y_a_s": etat.get("age_s"),
        "peremption_s": PEREMPTION_S,
        "signature": etat.get("signature"),
        "client": etat.get("client"),
        "octets": etat.get("octets"),
        "nodes_total": len(noeuds_bruts),
        "nodes": noeuds,
        "nodes_truncated": max(0, len(noeuds_bruts) - len(noeuds)),
        "links_total": len(liens),
        "links": liens,
        "groups": groupes,
        "graph": resume_graphe,
    }


# ── Routes HTTP (même origine ⇒ protégées par le CSRF du pack) ───────────


def enregistrer_routes(r):
    """Enregistre les routes du pont canvas sur ``routes`` (PromptServer)."""
    if web is None:  # pragma: no cover - défense
        logging.warning("[MCP] pont canvas : aiohttp absent, routes non enregistrées")
        return r

    @r.post("/aih/mcp/canvas")
    async def aih_mcp_canvas_route(request):
        """Publie l'état du canvas ouvert et renvoie les ordres en attente."""
        try:
            # Lecture COMPLÈTE bornée : ``StreamReader.read(n)`` ne rend que le
            # premier tampon (~128 Kio) et tronquerait un graphe volumineux.
            corps = await http_body.read_body_bounded(request, MAX_CORPS_OCTETS)
        except Exception:
            return web.json_response({"error": "corps illisible"}, status=400)
        if corps is None:
            return web.json_response(
                {"error": "corps trop volumineux (plafond %d octets)" % MAX_CORPS_OCTETS},
                status=413,
            )
        donnees = {}
        if corps:
            try:
                donnees = json.loads(corps.decode("utf-8"))
            except Exception:
                return web.json_response({"error": "corps JSON invalide"}, status=400)
        if not isinstance(donnees, dict):
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        publies = {
            cle: donnees[cle]
            for cle in ("workflow", "signature", "nom_fichier", "modifie", "client")
            if cle in donnees
        }
        try:
            etat = publier_etat(**publies)
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=400)
        return web.json_response({
            "ok": True,
            "recu_le": etat.get("recu_le"),
            "age_s": 0.0,
            "peremption_s": PEREMPTION_S,
            "ordres": ordres_a_executer(),
        })

    @r.post("/aih/mcp/canvas/resultat")
    async def aih_mcp_canvas_resultat_route(request):
        """Reçoit le résultat d'un ordre exécuté par la page."""
        try:
            corps = await http_body.read_body_bounded(request, MAX_CORPS_OCTETS)
        except Exception:
            return web.json_response({"error": "corps illisible"}, status=400)
        if corps is None:
            return web.json_response(
                {"error": "corps trop volumineux (plafond %d octets)" % MAX_CORPS_OCTETS},
                status=413,
            )
        try:
            donnees = json.loads(corps.decode("utf-8")) if corps else None
        except Exception:
            return web.json_response({"error": "corps JSON invalide"}, status=400)
        if not isinstance(donnees, dict) or not isinstance(donnees.get("id"), str):
            return web.json_response({"error": "id d'ordre requis"}, status=400)
        connu = enregistrer_resultat(
            donnees["id"],
            donnees.get("ok"),
            donnees.get("donnees"),
            donnees.get("erreur"),
        )
        return web.json_response({"ok": True, "known": bool(connu)})

    return r

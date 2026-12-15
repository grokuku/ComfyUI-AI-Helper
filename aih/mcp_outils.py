# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_outils.py — Les outils MÉTIER de la passerelle MCP (lot ③).

37 outils + ``server_info`` (lot ②), répartis en sept familles :

- **Canvas actif** : ``workflow_actif``, ``workflow_actif_json``,
  ``workflow_actif_save`` (lot « canvas actif ») ;
- **Workflow** : ``workflows_list``, ``workflow_read``, ``workflow_write``,
  ``workflow_create``, ``workflow_run``, ``workflow_summary`` ;
- **Nœuds / graphe** : ``nodes_list``, ``node_schema``, ``node_get``,
  ``node_widgets``, ``node_connections``, ``node_add``, ``node_remove``,
  ``node_connect``, ``node_disconnect``, ``node_set_widget``,
  ``node_set_title``, ``node_move``, ``node_set_mode`` ;
- **Groupes** : ``groups_list``, ``group_create``, ``group_edit`` ;
- **File** : ``queue_status``, ``queue_cancel``, ``queue_clear``,
  ``interrupt``, ``run_result`` ;
- **Modèles** : ``models_list``, ``model_knowledge``, ``validate_model_stack`` ;
- **Canvas (diffusion)** : ``focus_view``, ``select_node``, ``open_subgraph``,
  ``close_subgraph``.

Règles tenues par TOUS les outils :

1. **Permissions fail-closed** — ``lecture`` (lister, lire, résumer, schéma,
   état) ou ``ecriture`` (toute mutation, toute exécution, toute diffusion
   canvas). Un outil dont la permission est refusée n'est ni listé ni
   appelable (cf. ``aih/mcp_gateway.py``).
2. **DEUX sources, jamais mélangées** — ``cible='actif'`` (défaut) vise le
   graphe **OUVERT dans la page ComfyUI** (pont ``aih/mcp_canvas.py`` + les
   ordres exécutés par Blobby Tools dans la page) ; ``cible='fichier'`` vise
   un fichier de ``<ComfyUI>/user/default/workflows/`` (``aih/mcp_comfy.py``),
   avec refus des chemins qui s'évadent, borne de taille et sauvegarde
   ``.bak`` à CHAQUE écriture. Fournir ``file`` sans ``cible`` vise le fichier
   (compatibilité ascendante) ; ne fournir ni l'un ni l'autre vise le canvas
   actif, comme Blobby.
3. **Aucun appel réseau sortant** — seul le serveur ComfyUI LOCAL
   (``127.0.0.1``) est appelé, et seulement pour ``/prompt``, ``/history``,
   ``/view``, ``/queue``, ``/interrupt``.
4. **Erreurs honnêtes** — un refus (chemin, nœud introuvable, permission,
   serveur, page ComfyUI fermée, ordre sans réponse) revient en
   ``isError: true`` avec un message lisible, jamais avec une trace.
"""

import base64
import functools
import json
import os

try:  # import à plat (tests) / relatif (package aih)
    from aih import mcp_canvas
    from aih import mcp_comfy
    from aih import mcp_gateway
    from aih import mcp_graph
    from aih import repair_workflow as _rw
    from aih import stack_validator
    from aih import workflow_to_prompt as _w2p
except ImportError:  # pragma: no cover - package aih
    from .. import mcp_canvas  # type: ignore
    from .. import mcp_comfy  # type: ignore
    from .. import mcp_gateway  # type: ignore
    from .. import mcp_graph  # type: ignore
    from .. import repair_workflow as _rw  # type: ignore
    from .. import stack_validator  # type: ignore
    from .. import workflow_to_prompt as _w2p  # type: ignore

#: Nombre maximal de workflows rendus par ``workflows_list``.
MAX_WORKFLOWS_RENDUS = 200

#: Nombre maximal de types de nœuds rendus par ``nodes_list`` (défaut/plafond).
NOEUDS_DEFAUT = 50
NOEUDS_MAX = 500

#: Nombre maximal d'identifiants acceptés par ``queue_cancel``.
MAX_IDENTIFIANTS_FILE = 50

#: Nombre maximal de fichiers rendus par catégorie de ``models_list``.
MODELES_DEFAUT = 50
MODELES_MAX = 200

#: Catégories de modèles exposées par défaut (jamais un enum fermé : le
#: serveur local décide de ce qu'il connaît).
CATEGORIES_DEFAUT = ("checkpoints", "vae", "clip")

#: Nombre maximal de catégories demandées à ``models_list``.
MAX_CATEGORIES = 6

#: Borne de ``model_knowledge`` (le plafond de la route HTTP est 200).
CONNAISSANCE_DEFAUT = 20
CONNAISSANCE_MAX = 200

#: Attente par défaut et plafond de ``run_result`` (secondes).
ATTENTE_DEFAUT = 10.0
ATTENTE_PLAFOND = mcp_comfy.ATTENTE_MAX

#: Images rendues par défaut dans ``run_result``.
IMAGES_DEFAUT = 4

#: Poids TOTAL maximal des images jointes à une réponse ``run_result`` (12 Mio) :
#: au-delà, les images restantes ne sont rendues qu'en métadonnées.
MAX_OCTETS_IMAGES = 12 * 1024 * 1024

#: Profondeur maximale d'un titre / libellé.
MAX_TITRE = 200


# ── Plomberie commune ──────────────────────────────────────────────────


class ArgumentsInvalides(Exception):
    """Argument absent, de mauvais type ou hors bornes."""


def _texte(donnees):
    """Bloc de contenu MCP portant un JSON lisible."""
    return [{
        "type": "text",
        "text": json.dumps(donnees, ensure_ascii=False, indent=2),
    }]


def _resultat(donnees):
    return {"content": _texte(donnees), "isError": False}


def _echec(message):
    """Refus HONNÊTE : ``isError`` + message, jamais une trace."""
    return {"content": [{"type": "text", "text": str(message)}], "isError": True}


def _schema(proprietes, requis=None):
    schema = {
        "type": "object",
        "properties": proprietes,
        "additionalProperties": False,
    }
    if requis:
        schema["required"] = list(requis)
    return schema


_PROP_FICHIER = {
    "type": "string",
    "description": (
        "Chemin RELATIF du workflow sous <ComfyUI>/user/default/workflows/ "
        "(ex. « mon-flux.json », sous-dossiers acceptés). Un chemin absolu ou "
        "contenant « .. » est refusé."
    ),
}

_PROP_SCOPE = {
    "type": "string",
    "description": (
        "Graphe visé : « root » (défaut) ou le label de subgraph renvoyé par "
        "workflow_summary (ex. « root › Sub [#0] »)."
    ),
}

_PROP_NOEUD_ID = {
    "type": "integer",
    "minimum": 0,
    "description": "Identifiant du nœud dans le graphe visé.",
}

_PROP_DRY_RUN = {
    "type": "boolean",
    "description": (
        "true = calculer la mutation et renvoyer le résultat SANS écrire le "
        "fichier (aucune sauvegarde .bak n'est alors créée)."
    ),
}

#: Cibles d'un outil de graphe : la page ComfyUI ouverte, ou un fichier.
CIBLE_ACTIF = "actif"
CIBLE_FICHIER = "fichier"

_PROP_CIBLE = {
    "type": "string",
    "enum": [CIBLE_ACTIF, CIBLE_FICHIER],
    "description": (
        "Graphe visé : « actif » (DÉFAUT) = le workflow OUVERT dans la page "
        "ComfyUI (graphe vivant, comme Blobby) ; « fichier » = un workflow "
        "sauvegardé désigné par « file ». Fournir « file » sans « cible » "
        "vise le fichier."
    ),
}

#: Variante de ``_PROP_FICHIER`` pour un outil qui vise le canvas par défaut.
_PROP_FICHIER_OPTIONNEL = {
    "type": "string",
    "description": (
        "Chemin RELATIF du workflow sous <ComfyUI>/user/default/workflows/ "
        "(ex. « mon-flux.json »). À fournir pour viser un FICHIER : fournir "
        "« file » sans « cible » ⇒ cible='fichier' ; sans « file » ni "
        "« cible » ⇒ cible='actif' (le workflow ouvert dans la page ComfyUI)."
    ),
}


def _cible_graph(arguments):
    """Cible effective d'un outil de graphe : :data:`CIBLE_ACTIF` ou ``fichier``.

    Règle (dite dans les descriptions) : ``cible`` explicite gagne ; sinon
    ``file`` fourni ⇒ fichier (compatibilité ascendante de tous les appels
    existants) ; sinon canvas actif, comme Blobby.
    """
    explicite = arguments.get("cible")
    if explicite is not None:
        if not isinstance(explicite, str):
            raise ArgumentsInvalides("cible doit valoir '%s' ou '%s'" % (CIBLE_ACTIF, CIBLE_FICHIER))
        valeur = explicite.strip().lower()
        if valeur not in (CIBLE_ACTIF, CIBLE_FICHIER):
            raise ArgumentsInvalides("cible doit valoir '%s' ou '%s'" % (CIBLE_ACTIF, CIBLE_FICHIER))
        return valeur
    fichier = arguments.get("file")
    if isinstance(fichier, str) and fichier.strip():
        return CIBLE_FICHIER
    return CIBLE_ACTIF


def _refuser_dry_run(arguments):
    """``dry_run`` n'existe que pour un fichier : le canvas n'a pas de simulation."""
    if _arg_booleen(arguments, "dry_run", False):
        raise ArgumentsInvalides(
            "dry_run n'existe que pour cible='fichier' : le canvas actif "
            "n'a pas de simulation (relisez avec workflow_actif après l'action)"
        )


def _sur_canvas(operation, arguments):
    """Dépose un ORDRE au pont canvas et rend le résultat exécuté dans la page.

    Le résultat est enveloppé sous ``result`` : la forme d'un outil canvas ne
    peut jamais être confondue avec celle d'un outil de fichier.
    """
    resultat = mcp_canvas.appeler(operation, {
        cle: valeur for cle, valeur in (arguments or {}).items() if valeur is not None
    })
    if not resultat.get("ok"):
        return _echec(
            "la page ComfyUI a refusé l'opération « %s » : %s"
            % (operation, resultat.get("erreur") or "erreur sans message")
        )
    donnees = resultat.get("donnees")
    enveloppe = {
        "target": CIBLE_ACTIF,
        "operation": operation,
        "result": donnees,
    }
    identifiant = resultat.get("snapshot_id")
    if identifiant:
        enveloppe["snapshot_id"] = identifiant
        enveloppe["undo"] = (
            "mutation annulable : le snapshot est dans la pile d'annulation "
            "de Blobby (bouton « Annuler », 10 niveaux)"
        )
    return _resultat(enveloppe)


def outil_mcp(nom, description, schema, permission):
    """Enregistre un outil dans le registre de la passerelle (avec enveloppe).

    L'enveloppe transforme les refus CONNUS (chemin, fichier, graphe, serveur,
    arguments) en ``isError`` lisible ; tout le reste remonte au transport, qui
    répond ``-32603`` sans divulguer de trace.
    """

    def _decorer(fonction):
        @functools.wraps(fonction)
        def _enveloppe(arguments):
            donnees = arguments if isinstance(arguments, dict) else {}
            try:
                return fonction(donnees)
            except (
                ArgumentsInvalides,
                mcp_comfy.ErreurChemin,
                mcp_comfy.ErreurFichier,
                mcp_comfy.ErreurComfy,
                mcp_graph.ErreurGraphe,
                mcp_canvas.ErreurCanvas,
            ) as e:
                return _echec(str(e))

        return mcp_gateway.outil(
            nom, description, schema_json=schema, permission=permission
        )(_enveloppe)

    return _decorer


# ── Lecture/validation des arguments ───────────────────────────────────


def _arg_texte(arguments, cle, requis=True, defaut=None, max_longueur=512):
    valeur = arguments.get(cle)
    if valeur is None:
        if requis:
            raise ArgumentsInvalides("argument requis manquant: %s" % cle)
        return defaut
    if not isinstance(valeur, str):
        raise ArgumentsInvalides("%s doit être une chaîne" % cle)
    valeur = valeur.strip()
    if not valeur:
        if requis:
            raise ArgumentsInvalides("%s ne peut pas être vide" % cle)
        return defaut
    if len(valeur) > max_longueur:
        raise ArgumentsInvalides("%s dépasse %d caractères" % (cle, max_longueur))
    return valeur


def _arg_entier(arguments, cle, requis=True, defaut=None, mini=None, maxi=None):
    valeur = arguments.get(cle)
    if valeur is None:
        if requis:
            raise ArgumentsInvalides("argument requis manquant: %s" % cle)
        return defaut
    if isinstance(valeur, bool):
        raise ArgumentsInvalides("%s doit être un entier" % cle)
    if isinstance(valeur, float) and valeur.is_integer():
        valeur = int(valeur)
    if isinstance(valeur, str) and valeur.strip().lstrip("-").isdigit():
        valeur = int(valeur.strip())
    if not isinstance(valeur, int):
        raise ArgumentsInvalides("%s doit être un entier" % cle)
    if mini is not None and valeur < mini:
        raise ArgumentsInvalides("%s doit être >= %s" % (cle, mini))
    if maxi is not None and valeur > maxi:
        raise ArgumentsInvalides("%s doit être <= %s" % (cle, maxi))
    return valeur


def _arg_nombre(arguments, cle, requis=True, defaut=None, mini=None, maxi=None):
    valeur = arguments.get(cle)
    if valeur is None:
        if requis:
            raise ArgumentsInvalides("argument requis manquant: %s" % cle)
        return defaut
    if isinstance(valeur, bool) or not isinstance(valeur, (int, float)):
        raise ArgumentsInvalides("%s doit être un nombre" % cle)
    valeur = float(valeur)
    if valeur != valeur:
        raise ArgumentsInvalides("%s doit être un nombre fini" % cle)
    if mini is not None and valeur < mini:
        raise ArgumentsInvalides("%s doit être >= %s" % (cle, mini))
    if maxi is not None and valeur > maxi:
        raise ArgumentsInvalides("%s doit être <= %s" % (cle, maxi))
    return valeur


def _arg_booleen(arguments, cle, defaut=False):
    valeur = arguments.get(cle)
    if valeur is None:
        return defaut
    if not isinstance(valeur, bool):
        raise ArgumentsInvalides("%s doit être un booléen" % cle)
    return valeur


def _arg_objet(arguments, cle, requis=True):
    valeur = arguments.get(cle)
    if valeur is None:
        if requis:
            raise ArgumentsInvalides("argument requis manquant: %s" % cle)
        return None
    if not isinstance(valeur, dict):
        raise ArgumentsInvalides("%s doit être un objet JSON" % cle)
    return valeur


def _arg_liste(arguments, cle, requis=True, max_elements=None):
    valeur = arguments.get(cle)
    if valeur is None:
        if requis:
            raise ArgumentsInvalides("argument requis manquant: %s" % cle)
        return None
    if not isinstance(valeur, list):
        raise ArgumentsInvalides("%s doit être un tableau" % cle)
    if max_elements is not None and len(valeur) > max_elements:
        raise ArgumentsInvalides("%s dépasse %d éléments" % (cle, max_elements))
    return valeur


# ── Chargement / écriture des workflows ────────────────────────────────


class _DefsParesseuses(dict):
    """``{type: {"widgets": [...]}}`` calculé type par type, puis mis en cache.

    Un workflow réel porte des dizaines de types : interroger ``INPUT_TYPES``
    pour les seuls types rencontrés évite de construire tout le catalogue.
    """

    def get(self, cle, defaut=None):
        if dict.__contains__(self, cle):
            return dict.__getitem__(self, cle)
        if not isinstance(cle, str):
            return defaut
        try:
            definition = mcp_comfy.definition_noeud(cle)
        except Exception:  # pragma: no cover - défense
            definition = None
        if not isinstance(definition, dict):
            return defaut
        valeur = {
            "widgets": _rw.widget_names_from_input_types(definition.get("input"))
        }
        dict.__setitem__(self, cle, valeur)
        return valeur


def _muter(arguments, operation):
    """Applique ``operation(workflow, defs)`` au fichier puis écrit (sauf dry-run).

    ⚠️ Toute écriture crée ``<fichier>.bak`` (via ``mcp_comfy.ecrire_workflow``)
    et n'a lieu qu'après une relecture réussie du fichier : un JSON illisible
    est refusé AVANT modification.
    """
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    sec = _arg_booleen(arguments, "dry_run", False)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    defs = _DefsParesseuses()
    modifications = operation(workflow, defs)
    if sec:
        return _resultat({
            "file": meta["path"],
            "applied": False,
            "dry_run": True,
            "backup": None,
            "changes": modifications,
            "workflow": workflow,
        })
    ecriture = mcp_comfy.ecrire_workflow(meta["path"], workflow, sauvegarde=True)
    return _resultat({
        "file": ecriture["path"],
        "applied": True,
        "dry_run": False,
        "backup": ecriture["backup"],
        "size": ecriture["size"],
        "changes": modifications,
    })


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 0 — Canvas ACTIF (le graphe ouvert dans la page ComfyUI)
# ══════════════════════════════════════════════════════════════════════


@outil_mcp(
    "workflow_actif",
    "Résumé PARLANT du CANVAS ACTIF : le workflow OUVERT dans la page ComfyUI "
    "(le graphe vivant, pas un fichier du disque) : nom du fichier actif, "
    "modifié ou non, âge de la dernière publication, nombre de nœuds, liste des "
    "nœuds (id, type, titre, widgets principaux), liens, groupes et subgraphs. "
    "⚠️ Source DISTINCTE de workflow_summary, qui lit un fichier sauvegardé. "
    "Si aucune page ComfyUI n'est ouverte (ou si l'état publié date de plus de "
    "60 s), la réponse le dit lisiblement.",
    _schema({}),
    "lecture",
)
def _outil_workflow_actif(arguments):
    etat = mcp_canvas.etat_courant()
    return _resultat(mcp_canvas.resume_canvas(etat))


@outil_mcp(
    "workflow_actif_json",
    "JSON UI COMPLET du CANVAS ACTIF : le workflow OUVERT dans la page ComfyUI "
    "(dernier état publié par le pont JS, en général vieux de moins de 3 s). "
    "Réponse bornée (2 Mio) ; au-delà, un message le dit. ⚠️ Source DISTINCTE "
    "de workflow_read, qui lit un fichier sauvegardé.",
    _schema({}),
    "lecture",
)
def _outil_workflow_actif_json(arguments):
    etat = mcp_canvas.etat_courant()
    flux = etat.get("workflow")
    try:
        taille = len(json.dumps(flux, ensure_ascii=False))
    except Exception:  # pragma: no cover - défense
        taille = 0
    if taille > mcp_canvas.MAX_JSON_RENDU:
        raise mcp_canvas.ErreurCanvas(
            "le JSON du canvas actif dépasse la borne de rendu (%d octets > %d) : "
            "utilisez workflow_actif (résumé) ou workflow_actif_save (enregistrement)"
            % (taille, mcp_canvas.MAX_JSON_RENDU)
        )
    return _resultat({
        "target": CIBLE_ACTIF,
        "source": "canvas actif (page ComfyUI)",
        "nom_fichier": etat.get("nom_fichier"),
        "modifie": etat.get("modifie"),
        "publie_il_y_a_s": etat.get("age_s"),
        "signature": etat.get("signature"),
        "size": taille,
        "workflow": flux,
    })


@outil_mcp(
    "workflow_actif_save",
    "ENREGISTRE le workflow OUVERT dans la page ComfyUI dans son fichier sous "
    "<ComfyUI>/user/default/workflows/, avec sauvegarde <.fichier>.bak de "
    "l'ancien contenu. Le contenu écrit est celui de la PAGE à l'instant de "
    "l'appel (le pont le redemande : ce n'est pas la publication précédente). "
    "Sans « file », le fichier du workflow actif est utilisé ; s'il n'a pas de "
    "fichier (workflow neuf non enregistré), fournissez « file ».",
    _schema({"file": _PROP_FICHIER_OPTIONNEL}),
    "ecriture",
)
def _outil_workflow_actif_save(arguments):
    destination = _arg_texte(arguments, "file", requis=False, max_longueur=512)
    if destination:
        # Chemin validé EN PREMIER : un refus de traversée ne doit jamais être
        # masqué par un message sur l'état du pont canvas.
        mcp_comfy.resoudre_chemin(destination)
    etat = mcp_canvas.etat_courant()
    resultat = mcp_canvas.appeler("graph_json", {})
    if not resultat.get("ok"):
        return _echec(
            "la page ComfyUI n'a pas rendu son graphe : %s"
            % (resultat.get("erreur") or "erreur sans message")
        )
    workflow = resultat.get("donnees")
    if not isinstance(workflow, dict):
        return _echec("la page ComfyUI n'a pas renvoyé de graphe exploitable (objet JSON attendu)")
    _verifier_workflow_ecrit(workflow)
    if not destination:
        destination = etat.get("nom_fichier")
        if not destination:
            raise ArgumentsInvalides(
                "le workflow ouvert n'a pas de fichier connu (workflow neuf, ou "
                "frontend qui ne le dit pas) : fournissez « file »"
            )
    ecriture = mcp_comfy.ecrire_workflow(destination, workflow, sauvegarde=True)
    return _resultat({
        "target": CIBLE_ACTIF,
        "file": ecriture["path"],
        "backup": ecriture["backup"],
        "size": ecriture["size"],
        "created": ecriture["created"],
        "note": "contenu écrit = celui de la page à l'instant de l'appel",
    })


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 1 — Workflows
# ══════════════════════════════════════════════════════════════════════


@outil_mcp(
    "workflows_list",
    "Liste les workflows sauvegardés dans <ComfyUI>/user/default/workflows/ "
    "(fichiers .json, sous-dossiers compris), avec taille et date de "
    "modification. Lecture seule.",
    _schema({
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": MAX_WORKFLOWS_RENDUS,
            "description": "Nombre maximum de fichiers rendus (défaut 50).",
        },
        "search": {
            "type": "string",
            "description": "Filtre optionnel sur le chemin (insensible à la casse).",
        },
    }),
    "lecture",
)
def _outil_workflows_list(arguments):
    limite = _arg_entier(arguments, "limit", requis=False, defaut=50,
                         mini=1, maxi=MAX_WORKFLOWS_RENDUS)
    recherche = _arg_texte(arguments, "search", requis=False, max_longueur=128)
    entrees, tronque_global = mcp_comfy.lister_workflows()
    if recherche:
        motif = recherche.lower()
        entrees = [e for e in entrees if motif in str(e.get("path", "")).lower()]
    return _resultat({
        "directory": "user/default/workflows",
        "total": len(entrees),
        "truncated": tronque_global + max(0, len(entrees) - limite),
        "workflows": entrees[:limite],
    })


@outil_mcp(
    "workflow_read",
    "Renvoie le JSON COMPLET du graphe visé (format UI du frontend ComfyUI). "
    "cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT dans la page "
    "ComfyUI (dernier état publié, ≤ 3 s) ; cible='fichier' (défaut si « file » "
    "est fourni) = un workflow sauvegardé. Lecture seule ; taille bornée.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
    }),
    "lecture",
)
def _outil_workflow_read(arguments):
    if _cible_graph(arguments) == CIBLE_ACTIF:
        return _outil_workflow_actif_json(arguments)
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    return _resultat({
        "file": meta["path"],
        "size": meta["size"],
        "mtime": meta["mtime"],
        "workflow": workflow,
    })


@outil_mcp(
    "workflow_summary",
    "Résumé d'un workflow : graphes (racine + subgraphs), nombre de nœuds, de "
    "liens et de groupes, types de nœuds utilisés, et incohérences "
    "structurelles détectées. cible='actif' (DÉFAUT, sans « file ») = le "
    "workflow OUVERT dans la page ComfyUI ; cible='fichier' (défaut si "
    "« file » est fourni) = un workflow sauvegardé. Lecture seule.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
    }),
    "lecture",
)
def _outil_workflow_summary(arguments):
    if _cible_graph(arguments) == CIBLE_ACTIF:
        etat = mcp_canvas.etat_courant()
        resume = mcp_graph.resume(etat.get("workflow") or {})
        return _resultat({
            "target": CIBLE_ACTIF,
            "source": "canvas actif (page ComfyUI)",
            "file": etat.get("nom_fichier"),
            "modifie": etat.get("modifie"),
            "publie_il_y_a_s": etat.get("age_s"),
            **resume,
        })
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    resume = mcp_graph.resume(workflow)
    return _resultat({
        "file": meta["path"],
        "size": meta["size"],
        "mtime": meta["mtime"],
        **resume,
    })


@outil_mcp(
    "workflow_write",
    "ÉCRASE un workflow existant avec le JSON fourni (format UI). Une "
    "sauvegarde <fichier>.bak est créée AVANT l'écriture ; l'ancien contenu "
    "est donc récupérable, mais l'écrasement lui-même est immédiat.",
    _schema({
        "file": _PROP_FICHIER,
        "workflow": {
            "type": "object",
            "description": (
                "Objet du workflow à écrire (racine {…} avec une liste "
                "« nodes »). Format UI du frontend ComfyUI."
            ),
        },
    }, ["file", "workflow"]),
    "ecriture",
)
def _outil_workflow_write(arguments):
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    # Chemin validé AVANT tout contrôle de contenu : un refus de traversée doit
    # être la première réponse, jamais masqué par un message de format.
    mcp_comfy.resoudre_chemin(fichier)
    workflow = _arg_objet(arguments, "workflow")
    _verifier_workflow_ecrit(workflow)
    ecriture = mcp_comfy.ecrire_workflow(fichier, workflow, sauvegarde=True)
    incoherences = _rw.validate_workflow(workflow)
    return _resultat({
        "file": ecriture["path"],
        "backup": ecriture["backup"],
        "size": ecriture["size"],
        "created": ecriture["created"],
        "validation_errors": len(incoherences),
        "validation": incoherences[:10],
    })


@outil_mcp(
    "workflow_create",
    "CRÉE un nouveau workflow dans <ComfyUI>/user/default/workflows/. Refuse "
    "d'écraser un fichier existant, sauf avec overwrite=true (dans ce cas "
    "l'ancien fichier est sauvegardé en .bak).",
    _schema({
        "file": _PROP_FICHIER,
        "workflow": {
            "type": "object",
            "description": "Objet du workflow à créer (racine {…} avec « nodes »).",
        },
        "overwrite": {
            "type": "boolean",
            "description": "true = écraser un fichier existant (sauvegarde .bak créée).",
        },
    }, ["file", "workflow"]),
    "ecriture",
)
def _outil_workflow_create(arguments):
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    # Chemin validé AVANT tout contrôle de contenu (cf. workflow_write).
    chemin = mcp_comfy.resoudre_chemin(fichier)
    workflow = _arg_objet(arguments, "workflow")
    ecraser = _arg_booleen(arguments, "overwrite", False)
    _verifier_workflow_ecrit(workflow)
    if os.path.isfile(chemin) and not ecraser:
        raise mcp_comfy.ErreurFichier(
            "le fichier existe déjà: %s (utilisez workflow_write ou overwrite=true)"
            % mcp_comfy.chemin_relatif(chemin)
        )
    ecriture = mcp_comfy.ecrire_workflow(fichier, workflow, sauvegarde=True)
    return _resultat({
        "file": ecriture["path"],
        "created": ecriture["created"],
        "backup": ecriture["backup"],
        "size": ecriture["size"],
        "overwrite": ecraser,
    })


@outil_mcp(
    "workflow_run",
    "MET EN FILE ET DÉMARRE l'exécution d'un workflow sauvegardé : lit le "
    "fichier (format UI), le convertit en prompt API (subgraphs compris), "
    "l'envoie à POST /prompt et renvoie un prompt_id. ⚠️ L'exécution est "
    "réelle (GPU, temps, fichiers produits) : récupérez ensuite les images "
    "avec run_result(prompt_id).",
    _schema({
        "file": _PROP_FICHIER,
        "client_id": {
            "type": "string",
            "description": "Identifiant de client ComfyUI optionnel (128 caractères max).",
        },
    }, ["file"]),
    "ecriture",
)
def _outil_workflow_run(arguments):
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    client_id = _arg_texte(arguments, "client_id", requis=False, max_longueur=128)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    catalogue, source = mcp_comfy.catalogue_noeuds()
    if not catalogue:
        return _echec(
            "catalogue de nœuds indisponible : impossible de nommer les widgets, "
            "donc de convertir le workflow UI en prompt API"
        )
    node_defs = _w2p.definitions_depuis_object_info(catalogue)
    try:
        prompt = _w2p.workflow_ui_vers_api(workflow, node_defs)
    except _w2p.ErreurConversionWorkflow as e:
        return _echec("conversion UI → API refusée : %s" % e)
    resultat = mcp_comfy.soumettre_prompt(prompt, client_id)
    return _resultat({
        "file": meta["path"],
        "catalogue_source": source,
        "prompt_id": resultat["prompt_id"],
        "number": resultat["number"],
        "nodes": len(prompt),
        "node_errors": resultat["node_errors"],
        "next": "appelez run_result avec ce prompt_id pour récupérer les images",
    })


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 2 — Nœuds / graphe
# ══════════════════════════════════════════════════════════════════════


@outil_mcp(
    "nodes_list",
    "Liste les types de nœuds INSTALLÉS sur ce serveur ComfyUI (registre des "
    "nœuds, équivalent d'object_info) : type, nom lisible, catégorie. Lecture "
    "seule, résultat borné.",
    _schema({
        "search": {
            "type": "string",
            "description": "Filtre sur le type, le nom lisible ou la catégorie.",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": NOEUDS_MAX,
            "description": "Nombre maximum de types rendus (défaut 50).",
        },
    }),
    "lecture",
)
def _outil_nodes_list(arguments):
    recherche = _arg_texte(arguments, "search", requis=False, max_longueur=128)
    limite = _arg_entier(arguments, "limit", requis=False, defaut=NOEUDS_DEFAUT,
                         mini=1, maxi=NOEUDS_MAX)
    catalogue, source = mcp_comfy.catalogue_noeuds()
    if not catalogue:
        return _echec("registre de nœuds indisponible sur ce serveur")
    types = []
    for type_noeud, definition in catalogue.items():
        definition = definition if isinstance(definition, dict) else {}
        types.append({
            "type": type_noeud,
            "display_name": definition.get("display_name") or type_noeud,
            "category": definition.get("category") or "",
        })
    if recherche:
        motif = recherche.lower()
        types = [
            t for t in types
            if motif in t["type"].lower()
            or motif in str(t["display_name"]).lower()
            or motif in str(t["category"]).lower()
        ]
    types.sort(key=lambda t: t["type"].lower())
    return _resultat({
        "source": source,
        "total": len(types),
        "truncated": max(0, len(types) - limite),
        "nodes": types[:limite],
    })


@outil_mcp(
    "node_schema",
    "Schéma d'un type de nœud : entrées requises et optionnelles, noms des "
    "widgets (dans l'ordre des valeurs), sorties. Lecture seule.",
    _schema({
        "type": {
            "type": "string",
            "description": "Type exact du nœud (cf. nodes_list).",
        },
    }, ["type"]),
    "lecture",
)
def _outil_node_schema(arguments):
    type_noeud = _arg_texte(arguments, "type", max_longueur=200)
    definition = mcp_comfy.definition_noeud(type_noeud)
    if not isinstance(definition, dict):
        return _echec("type de nœud inconnu sur ce serveur: %s" % type_noeud)
    input_types = definition.get("input") if isinstance(definition.get("input"), dict) else {}
    entrees = {}
    for groupe in ("required", "optional"):
        spec_groupe = input_types.get(groupe)
        if not isinstance(spec_groupe, dict):
            continue
        entrees[groupe] = [
            {
                "name": nom,
                "type": _type_lisible(spec),
                "widget": _rw._is_widget_input(spec),
                "default": _defaut_lisible(spec),
            }
            for nom, spec in spec_groupe.items()
        ]
    return _resultat({
        "type": type_noeud,
        "display_name": definition.get("display_name") or type_noeud,
        "category": definition.get("category") or "",
        "inputs": entrees,
        "widget_names": _rw.widget_names_from_input_types(input_types),
        "outputs": list(definition.get("output") or []),
        "output_names": list(definition.get("output_name") or []),
    })


@outil_mcp(
    "node_get",
    "Renvoie le JSON COMPLET d'un nœud du graphe visé. cible='actif' (DÉFAUT, "
    "sans « file ») = le workflow OUVERT dans la page ComfyUI ; "
    "cible='fichier' (défaut si « file » est fourni) = un workflow sauvegardé. "
    "Lecture seule.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "scope": _PROP_SCOPE,
    }, ["node_id"]),
    "lecture",
)
def _outil_node_get(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        return _sur_canvas("get_node_by_id", {"id": node_id, "subgraph": scope})
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    donnees = mcp_graph.lire_noeud(workflow, node_id, scope)
    return _resultat({"file": meta["path"], **donnees})


@outil_mcp(
    "node_widgets",
    "Valeurs des widgets d'un nœud, avec leur NOM quand les définitions du "
    "serveur le permettent (ordre des widgets_values). cible='actif' (DÉFAUT, "
    "sans « file ») = le workflow OUVERT dans la page ComfyUI ; "
    "cible='fichier' (défaut si « file » est fourni) = un workflow sauvegardé. "
    "Lecture seule.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "scope": _PROP_SCOPE,
    }, ["node_id"]),
    "lecture",
)
def _outil_node_widgets(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        return _sur_canvas("get_node_widgets", {"id": node_id, "subgraph": scope})
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    donnees = mcp_graph.connexions_noeud(workflow, node_id, scope, _DefsParesseuses())
    return _resultat({
        "file": meta["path"],
        "scope": donnees["scope"],
        "node_id": donnees["node_id"],
        "type": donnees["type"],
        "widget_names": donnees["widget_names"],
        "widgets": donnees["widgets"],
        "raw_widgets_values": donnees["raw_widgets_values"],
    })


@outil_mcp(
    "node_connections",
    "Entrées et sorties d'un nœud avec leurs liens résolus (nœud source et "
    "nœuds cibles). cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT "
    "dans la page ComfyUI ; cible='fichier' (défaut si « file » est fourni) = "
    "un workflow sauvegardé. Lecture seule.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "scope": _PROP_SCOPE,
    }, ["node_id"]),
    "lecture",
)
def _outil_node_connections(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        return _sur_canvas("get_node_connections", {"id": node_id, "subgraph": scope})
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    donnees = mcp_graph.connexions_noeud(workflow, node_id, scope, _DefsParesseuses())
    return _resultat({"file": meta["path"], **donnees})


@outil_mcp(
    "node_add",
    "AJOUTE un nœud au graphe visé. cible='actif' (DÉFAUT, sans « file ») = le "
    "workflow OUVERT dans la page ComfyUI (mutation ANNULABLE : snapshot dans "
    "la pile d'annulation de Blobby) ; cible='fichier' (défaut si « file » est "
    "fourni) = réécrit le fichier avec sauvegarde .bak créée. Le nouvel "
    "identifiant est renvoyé. Sur le canvas, « widgets_values » et « mode » "
    "(≠ always) ne sont pas pris en charge : ajoutez le nœud puis utilisez "
    "node_set_widget / node_set_mode.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "type": {"type": "string", "description": "Type exact du nœud (cf. nodes_list)."},
        "x": {"type": "number", "description": "Abscisse canvas (défaut 0)."},
        "y": {"type": "number", "description": "Ordonnée canvas (défaut 0)."},
        "title": {"type": "string", "description": "Titre affiché optionnel."},
        "mode": {
            "type": "string",
            "enum": ["always", "mute", "bypass"],
            "description": "Mode d'exécution initial (défaut always). Fichier uniquement.",
        },
        "widgets_values": {
            "type": "array",
            "description": "Valeurs de widgets à poser (sinon défauts du registre). Fichier uniquement.",
        },
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["type"]),
    "ecriture",
)
def _outil_node_add(arguments):
    type_noeud = _arg_texte(arguments, "type", max_longueur=200)
    x = _arg_nombre(arguments, "x", requis=False, defaut=0.0)
    y = _arg_nombre(arguments, "y", requis=False, defaut=0.0)
    titre = _arg_texte(arguments, "title", requis=False, max_longueur=MAX_TITRE)
    mode = arguments.get("mode")
    if mode is None:
        mode = 0
    elif isinstance(mode, str):
        mode = mode.strip().lower()
    valeurs = _arg_liste(arguments, "widgets_values", requis=False, max_elements=256)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        if valeurs:
            raise ArgumentsInvalides(
                "widgets_values n'est pas pris en charge sur le canvas actif : "
                "ajoutez le nœud puis appelez node_set_widget (ou utilisez cible='fichier')"
            )
        if mode not in (0, "always"):
            raise ArgumentsInvalides(
                "mode n'est pas pris en charge à la création sur le canvas actif : "
                "ajoutez le nœud puis appelez node_set_mode"
            )
        charge = {"class_type": type_noeud, "x": x, "y": y, "subgraph": scope}
        if titre:
            charge["title"] = titre
        return _sur_canvas("add_node", charge)
    definition = mcp_comfy.definition_noeud(type_noeud)

    def operation(workflow, _defs):
        noeud, infos = mcp_graph.ajouter_noeud(
            workflow, type_noeud, x=x, y=y, titre=titre, mode=mode,
            widgets_values=valeurs, scope=scope, definition=definition,
        )
        return {"node": noeud, **infos}

    return _muter(arguments, operation)


@outil_mcp(
    "node_remove",
    "SUPPRIME DÉFINITIVEMENT un nœud du graphe visé, ainsi que TOUS les liens "
    "qui le relient. cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT "
    "dans la page ComfyUI (mutation ANNULABLE via la pile d'annulation de "
    "Blobby) ; cible='fichier' (défaut si « file » est fourni) = réécrit le "
    "fichier (sauvegarde .bak créée). Un identifiant inexistant est refusé.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["node_id"]),
    "ecriture",
)
def _outil_node_remove(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        return _sur_canvas("remove_node", {"id": node_id, "subgraph": scope})
    return _muter(arguments, lambda wf, _d: mcp_graph.supprimer_noeud(wf, node_id, scope))


@outil_mcp(
    "node_connect",
    "Relie la SORTIE d'un nœud à l'ENTRÉE d'un autre. cible='actif' (DÉFAUT, "
    "sans « file ») = le workflow OUVERT dans la page ComfyUI (mutation "
    "ANNULABLE) ; cible='fichier' (défaut si « file » est fourni) = réécrit le "
    "fichier (sauvegarde .bak créée) ; sur fichier, un lien déjà présent sur "
    "l'entrée est REMPLACÉ. Nœuds ou slots inexistants : refus.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "origin_id": {"type": "integer", "minimum": 0, "description": "Nœud source."},
        "origin_slot": {"type": "integer", "minimum": 0, "description": "Index de la sortie source."},
        "target_id": {"type": "integer", "minimum": 0, "description": "Nœud cible."},
        "target_slot": {"type": "integer", "minimum": 0, "description": "Index de l'entrée cible."},
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["origin_id", "origin_slot", "target_id", "target_slot"]),
    "ecriture",
)
def _outil_node_connect(arguments):
    origine = _arg_entier(arguments, "origin_id", mini=0)
    slot_origine = _arg_entier(arguments, "origin_slot", mini=0)
    cible = _arg_entier(arguments, "target_id", mini=0)
    slot_cible = _arg_entier(arguments, "target_slot", mini=0)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        return _sur_canvas("connect_nodes", {
            "from_id": origine,
            "from_slot": slot_origine,
            "to_id": cible,
            "to_input": slot_cible,
            "subgraph": scope,
        })
    return _muter(arguments, lambda wf, _d: mcp_graph.connecter(
        wf, origine, slot_origine, cible, slot_cible, scope
    ))


@outil_mcp(
    "node_disconnect",
    "Retire un lien du graphe visé (par link_id, ou par target_id + "
    "target_slot). cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT "
    "dans la page ComfyUI (mutation ANNULABLE) ; cible='fichier' (défaut si "
    "« file » est fourni) = réécrit le fichier (sauvegarde .bak créée). Lien "
    "introuvable : refus.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "link_id": {"type": "integer", "minimum": 0, "description": "Identifiant du lien à retirer."},
        "target_id": {"type": "integer", "minimum": 0, "description": "Nœud dont une entrée est reliée."},
        "target_slot": {"type": "integer", "minimum": 0, "description": "Index de l'entrée à déconnecter."},
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }),
    "ecriture",
)
def _outil_node_disconnect(arguments):
    lien = _arg_entier(arguments, "link_id", requis=False, mini=0)
    cible = _arg_entier(arguments, "target_id", requis=False, mini=0)
    slot = _arg_entier(arguments, "target_slot", requis=False, mini=0)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
        if lien is not None:
            return _sur_canvas("disconnect_link", {"link_id": lien, "subgraph": scope})
        if cible is None or slot is None:
            raise ArgumentsInvalides("fournissez link_id, ou target_id ET target_slot")
        return _sur_canvas("disconnect_nodes", {
            "to_id": cible,
            "to_input": slot,
            "subgraph": scope,
        })
    # Chemin validé EN PREMIER : un refus de traversée ne doit jamais être
    # masqué par un message sur les autres arguments.
    mcp_comfy.resoudre_chemin(_arg_texte(arguments, "file", max_longueur=512))
    if lien is None and (cible is None or slot is None):
        raise ArgumentsInvalides("fournissez link_id, ou target_id ET target_slot")
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    return _muter(arguments, lambda wf, _d: mcp_graph.deconnecter(
        wf, link_id=lien, target_id=cible, target_slot=slot, scope=scope
    ))


@outil_mcp(
    "node_set_widget",
    "Fixe la valeur d'UN widget d'un nœud (par nom de widget, ou par index). "
    "cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT dans la page "
    "ComfyUI (mutation ANNULABLE ; la valeur prend effet immédiatement dans le "
    "navigateur) ; cible='fichier' (défaut si « file » est fourni) = réécrit le "
    "fichier avec sauvegarde .bak créée. Widget inconnu ou index hors bornes : "
    "refus.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "widget": {
            "type": ["string", "integer"],
            "description": (
                "Nom du widget (cf. node_widgets) ou son index dans "
                "widgets_values quand le nom n'est pas disponible."
            ),
        },
        "value": {
            "description": "Nouvelle valeur (chaîne, nombre, booléen, tableau…).",
        },
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["node_id", "widget", "value"]),
    "ecriture",
)
def _outil_node_set_widget(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    if "value" not in arguments:
        raise ArgumentsInvalides("argument requis manquant: value")
    valeur = arguments.get("value")
    widget = arguments.get("widget")
    if isinstance(widget, bool) or not isinstance(widget, (str, int)):
        raise ArgumentsInvalides("widget doit être un nom (chaîne) ou un index (entier)")
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        return _sur_canvas("set_widget_value", {
            "id": node_id, "widget": widget, "value": valeur, "subgraph": scope,
        })

    def operation(workflow, defs):
        return mcp_graph.definir_widget(
            workflow, node_id, widget, valeur, scope=scope, class_defs=defs
        )

    return _muter(arguments, operation)


@outil_mcp(
    "node_set_title",
    "Change (ou retire, avec un titre vide) le titre affiché d'un nœud. "
    "cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT dans la page "
    "ComfyUI (mutation ANNULABLE) ; cible='fichier' (défaut si « file » est "
    "fourni) = réécrit le fichier (sauvegarde .bak créée).",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "title": {
            "type": ["string", "null"],
            "description": "Nouveau titre ; null ou chaîne vide = revenir au titre du type.",
        },
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["node_id"]),
    "ecriture",
)
def _outil_node_set_title(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    titre = arguments.get("title")
    if titre is not None and not isinstance(titre, str):
        raise ArgumentsInvalides("title doit être une chaîne ou null")
    if isinstance(titre, str) and len(titre) > MAX_TITRE:
        raise ArgumentsInvalides("title dépasse %d caractères" % MAX_TITRE)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        return _sur_canvas("set_node_title", {
            "id": node_id, "title": "" if titre is None else titre, "subgraph": scope,
        })
    return _muter(arguments, lambda wf, _d: mcp_graph.definir_titre(
        wf, node_id, titre, scope
    ))


@outil_mcp(
    "node_move",
    "Déplace un nœud sur le canvas. cible='actif' (DÉFAUT, sans « file ») = le "
    "workflow OUVERT dans la page ComfyUI (le nœud bouge VRAIMENT à l'écran ; "
    "mutation ANNULABLE) ; cible='fichier' (défaut si « file » est fourni) = "
    "coordonnées enregistrées dans le fichier (sauvegarde .bak créée). Aucun "
    "effet sur l'exécution.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "x": {"type": "number", "description": "Nouvelle abscisse canvas."},
        "y": {"type": "number", "description": "Nouvelle ordonnée canvas."},
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["node_id", "x", "y"]),
    "ecriture",
)
def _outil_node_move(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    x = _arg_nombre(arguments, "x")
    y = _arg_nombre(arguments, "y")
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        return _sur_canvas("move_node", {
            "id": node_id, "x": x, "y": y, "subgraph": scope,
        })
    return _muter(arguments, lambda wf, _d: mcp_graph.deplacer_noeud(
        wf, node_id, x, y, scope
    ))


@outil_mcp(
    "node_set_mode",
    "Change le mode d'exécution d'un nœud — « always » (exécuté), « mute » "
    "(ignoré, ses sorties deviennent vides) ou « bypass » (traversé). "
    "cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT dans la page "
    "ComfyUI (mutation ANNULABLE) ; cible='fichier' (défaut si « file » est "
    "fourni) = réécrit le fichier (sauvegarde .bak créée). Change le RÉSULTAT "
    "du workflow à la prochaine exécution.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "node_id": _PROP_NOEUD_ID,
        "mode": {
            "type": ["string", "integer"],
            "description": "« always »/« mute »/« bypass » (ou 0/2/4).",
        },
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["node_id", "mode"]),
    "ecriture",
)
def _outil_node_set_mode(arguments):
    node_id = _arg_entier(arguments, "node_id", mini=0)
    if "mode" not in arguments:
        raise ArgumentsInvalides("argument requis manquant: mode")
    mode = arguments.get("mode")
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        return _sur_canvas("set_node_mode", {
            "id": node_id, "mode": mode, "subgraph": scope,
        })
    return _muter(arguments, lambda wf, _d: mcp_graph.definir_mode(
        wf, node_id, mode, scope
    ))


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 3 — Groupes
# ══════════════════════════════════════════════════════════════════════


@outil_mcp(
    "groups_list",
    "Liste les groupes (cadres du canvas) du graphe visé. cible='actif' "
    "(DÉFAUT, sans « file ») = le workflow OUVERT dans la page ComfyUI ; "
    "cible='fichier' (défaut si « file » est fourni) = un workflow sauvegardé. "
    "Lecture seule.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "scope": _PROP_SCOPE,
    }),
    "lecture",
)
def _outil_groups_list(arguments):
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        return _sur_canvas("list_groups", {"subgraph": scope})
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    donnees = mcp_graph.lister_groupes(workflow, scope)
    return _resultat({"file": meta["path"], **donnees})


@outil_mcp(
    "group_create",
    "Crée un groupe (cadre visuel du canvas, sans aucun effet sur l'exécution). "
    "cible='actif' (DÉFAUT, sans « file ») = le workflow OUVERT dans la page "
    "ComfyUI (le cadre apparaît VRAIMENT ; mutation ANNULABLE) ; "
    "cible='fichier' (défaut si « file » est fourni) = réécrit le fichier "
    "(sauvegarde .bak créée).",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "title": {"type": "string", "description": "Titre affiché du groupe."},
        "x": {"type": "number", "description": "Abscisse du cadre."},
        "y": {"type": "number", "description": "Ordonnée du cadre."},
        "width": {"type": "number", "minimum": 10, "description": "Largeur du cadre."},
        "height": {"type": "number", "minimum": 10, "description": "Hauteur du cadre."},
        "color": {"type": "string", "description": "Couleur optionnelle (ex. « #3f789e »)."},
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["title", "x", "y", "width", "height"]),
    "ecriture",
)
def _outil_group_create(arguments):
    titre = _arg_texte(arguments, "title", max_longueur=MAX_TITRE)
    x = _arg_nombre(arguments, "x")
    y = _arg_nombre(arguments, "y")
    largeur = _arg_nombre(arguments, "width", mini=10)
    hauteur = _arg_nombre(arguments, "height", mini=10)
    couleur = _arg_texte(arguments, "color", requis=False, max_longueur=64)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        charge = {
            "title": titre, "x": x, "y": y, "width": largeur,
            "height": hauteur, "subgraph": scope,
        }
        if couleur:
            charge["color"] = couleur
        return _sur_canvas("create_group", charge)
    return _muter(arguments, lambda wf, _d: mcp_graph.creer_groupe(
        wf, titre, x, y, largeur, hauteur, couleur, scope
    ))


@outil_mcp(
    "group_edit",
    "Modifie un groupe existant (titre, position, taille, couleur). cible='actif' "
    "(DÉFAUT, sans « file ») = le workflow OUVERT dans la page ComfyUI (le cadre "
    "change VRAIMENT ; mutation ANNULABLE) ; cible='fichier' (défaut si « file » "
    "est fourni) = réécrit le fichier (sauvegarde .bak créée). Seuls les champs "
    "fournis changent ; index inexistant : refus.",
    _schema({
        "file": _PROP_FICHIER_OPTIONNEL,
        "cible": _PROP_CIBLE,
        "index": {"type": "integer", "minimum": 0, "description": "Index du groupe (cf. groups_list)."},
        "title": {"type": "string", "description": "Nouveau titre."},
        "x": {"type": "number", "description": "Nouvelle abscisse."},
        "y": {"type": "number", "description": "Nouvelle ordonnée."},
        "width": {"type": "number", "minimum": 10, "description": "Nouvelle largeur."},
        "height": {"type": "number", "minimum": 10, "description": "Nouvelle hauteur."},
        "color": {"type": "string", "description": "Nouvelle couleur (chaîne vide = retirer)."},
        "scope": _PROP_SCOPE,
        "dry_run": _PROP_DRY_RUN,
    }, ["index"]),
    "ecriture",
)
def _outil_group_edit(arguments):
    index = _arg_entier(arguments, "index", mini=0)
    titre = _arg_texte(arguments, "title", requis=False, max_longueur=MAX_TITRE)
    x = _arg_nombre(arguments, "x", requis=False)
    y = _arg_nombre(arguments, "y", requis=False)
    largeur = _arg_nombre(arguments, "width", requis=False, mini=10)
    hauteur = _arg_nombre(arguments, "height", requis=False, mini=10)
    couleur = arguments.get("color")
    if couleur is not None and not isinstance(couleur, str):
        raise ArgumentsInvalides("color doit être une chaîne")
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if _cible_graph(arguments) == CIBLE_ACTIF:
        _refuser_dry_run(arguments)
        charge = {"group": index, "subgraph": scope}
        if titre is not None:
            charge["title"] = titre
        if x is not None:
            charge["x"] = x
        if y is not None:
            charge["y"] = y
        if largeur is not None:
            charge["width"] = largeur
        if hauteur is not None:
            charge["height"] = hauteur
        if couleur is not None:
            charge["color"] = couleur
        return _sur_canvas("edit_group", charge)
    return _muter(arguments, lambda wf, _d: mcp_graph.editer_groupe(
        wf, index, titre=titre, x=x, y=y, largeur=largeur, hauteur=hauteur,
        couleur=couleur, scope=scope,
    ))


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 4 — File d'exécution
# ══════════════════════════════════════════════════════════════════════


@outil_mcp(
    "queue_status",
    "État de la file d'exécution du serveur : prompts en cours et en attente "
    "(identifiants et numéros), borné. Lecture seule.",
    _schema({}),
    "lecture",
)
def _outil_queue_status(arguments):
    return _resultat(mcp_comfy.etat_file())


@outil_mcp(
    "queue_cancel",
    "RETIRE des prompts de la file d'ATTENTE (ils ne s'exécuteront jamais). Un "
    "prompt DÉJÀ en cours n'est pas arrêté par cet outil (utilisez interrupt).",
    _schema({
        "prompt_ids": {
            "type": "array",
            "items": {"type": "string"},
            "maxItems": MAX_IDENTIFIANTS_FILE,
            "description": "Identifiants de prompts à retirer (au moins un).",
        },
    }, ["prompt_ids"]),
    "ecriture",
)
def _outil_queue_cancel(arguments):
    identifiants = _arg_liste(arguments, "prompt_ids", max_elements=MAX_IDENTIFIANTS_FILE)
    propres = []
    for valeur in identifiants:
        if not isinstance(valeur, str) or not valeur.strip():
            raise ArgumentsInvalides("prompt_ids ne doit contenir que des chaînes non vides")
        propres.append(valeur.strip()[:128])
    if not propres:
        raise ArgumentsInvalides("prompt_ids ne peut pas être vide")
    return _resultat(mcp_comfy.supprimer_de_file(propres))


@outil_mcp(
    "queue_clear",
    "VIDE la file d'ATTENTE du serveur (tous les prompts qui n'ont pas encore "
    "commencé sont abandonnés). L'exécution en cours n'est pas arrêtée.",
    _schema({}),
    "ecriture",
)
def _outil_queue_clear(arguments):
    return _resultat(mcp_comfy.vider_file())


@outil_mcp(
    "interrupt",
    "INTERROMPT l'exécution EN COURS. ⚠️ Irréversible : les sorties non "
    "terminées sont perdues. Sans exécution en cours, le serveur répond "
    "simplement qu'il n'y avait rien à arrêter.",
    _schema({}),
    "ecriture",
)
def _outil_interrupt(arguments):
    return _resultat(mcp_comfy.interrompre())


@outil_mcp(
    "run_result",
    "Récupère le RÉSULTAT d'un prompt : attend (durée bornée) la fin de "
    "l'exécution via GET /history/{prompt_id}, puis renvoie les images "
    "produites (métadonnées + contenu binaire des N premières, via GET /view). "
    "Lecture seule — n'exécute rien.",
    _schema({
        "prompt_id": {
            "type": "string",
            "description": "Identifiant renvoyé par workflow_run.",
        },
        "wait_seconds": {
            "type": "number",
            "minimum": 0,
            "maximum": ATTENTE_PLAFOND,
            "description": "Attente maximale en secondes (défaut 10, plafond 60).",
        },
        "max_images": {
            "type": "integer",
            "minimum": 1,
            "maximum": mcp_comfy.MAX_IMAGES,
            "description": "Nombre maximum d'images rendues (défaut 4, plafond 8).",
        },
    }, ["prompt_id"]),
    "lecture",
)
def _outil_run_result(arguments):
    prompt_id = _arg_texte(arguments, "prompt_id", max_longueur=128)
    attente = _arg_nombre(arguments, "wait_seconds", requis=False,
                          defaut=ATTENTE_DEFAUT, mini=0, maxi=ATTENTE_PLAFOND)
    max_images = _arg_entier(arguments, "max_images", requis=False,
                             defaut=IMAGES_DEFAUT, mini=1, maxi=mcp_comfy.MAX_IMAGES)
    entree, attente_reelle, termine = mcp_comfy.attendre_resultat(prompt_id, attente)
    if entree is None:
        return _resultat({
            "prompt_id": prompt_id,
            "completed": False,
            "waited_seconds": attente_reelle,
            "images": [],
            "hint": (
                "le prompt n'a pas terminé dans le délai : rappelez run_result "
                "avec un wait_seconds plus grand, ou vérifiez queue_status"
            ),
        })
    references = mcp_comfy.images_du_resultat(entree, max_images)
    statut = entree.get("status") if isinstance(entree.get("status"), dict) else {}
    contenu = _texte({
        "prompt_id": prompt_id,
        "completed": True,
        "waited_seconds": attente_reelle,
        "status": statut.get("status_str") or statut.get("status") or "unknown",
        "images": references,
        "image_count": len(references),
    })
    erreurs = []
    omises = []
    total = 0
    for reference in references:
        try:
            octets, type_mime = mcp_comfy.telecharger_image(reference)
        except mcp_comfy.ErreurComfy as e:
            erreurs.append({"filename": reference.get("filename"), "error": str(e)})
            continue
        if total + len(octets) > MAX_OCTETS_IMAGES:
            # Borne de SÉCURITÉ : la réponse s'arrête là, les images restantes
            # ne sont rendues qu'en métadonnées (jamais une réponse sans limite).
            omises.append(reference.get("filename"))
            continue
        total += len(octets)
        contenu.append({
            "type": "image",
            "data": base64.b64encode(octets).decode("ascii"),
            "mimeType": type_mime,
        })
    if omises:
        contenu.append({
            "type": "text",
            "text": json.dumps({
                "images_omitted": omises,
                "reason": "poids total des images supérieur à %d octets" % MAX_OCTETS_IMAGES,
            }, ensure_ascii=False),
        })
    if erreurs:
        contenu.append({
            "type": "text",
            "text": json.dumps({"image_errors": erreurs}, ensure_ascii=False),
        })
    return {"content": contenu, "isError": False}


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 5 — Modèles
# ══════════════════════════════════════════════════════════════════════


@outil_mcp(
    "models_list",
    "Liste les fichiers de modèles disponibles sur ce serveur, par catégorie "
    "(checkpoints, vae, clip…). Lecture seule, borné par catégorie.",
    _schema({
        "categories": {
            "type": "array",
            "items": {"type": "string"},
            "maxItems": MAX_CATEGORIES,
            "description": "Catégories à lister (défaut : checkpoints, vae, clip).",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": MODELES_MAX,
            "description": "Nombre maximum de fichiers par catégorie (défaut 50).",
        },
    }),
    "lecture",
)
def _outil_models_list(arguments):
    demandees = _arg_liste(arguments, "categories", requis=False,
                           max_elements=MAX_CATEGORIES)
    if demandees is None:
        categories = list(CATEGORIES_DEFAUT)
    else:
        categories = []
        for valeur in demandees:
            if not isinstance(valeur, str) or not valeur.strip():
                raise ArgumentsInvalides("categories ne doit contenir que des chaînes")
            categories.append(valeur.strip()[:64])
        if not categories:
            raise ArgumentsInvalides("categories ne peut pas être vide")
    limite = _arg_entier(arguments, "limit", requis=False, defaut=MODELES_DEFAUT,
                         mini=1, maxi=MODELES_MAX)
    try:
        import folder_paths  # type: ignore
    except Exception:
        return _echec("folder_paths indisponible : aucun dossier de modèles connu")
    resultat = {}
    for categorie in categories:
        try:
            fichiers = list(folder_paths.get_filename_list(categorie) or [])
        except Exception as e:
            resultat[categorie] = {"error": str(e)[:200], "files": []}
            continue
        resultat[categorie] = {
            "total": len(fichiers),
            "truncated": max(0, len(fichiers) - limite),
            "files": sorted(str(f) for f in fichiers)[:limite],
        }
    return _resultat({"categories": resultat})


@outil_mcp(
    "model_knowledge",
    "Interroge la base de connaissance des modèles (type, famille, canaux, "
    "rôle dans une pile) — jamais les métadonnées brutes. Lecture seule ; "
    "respecte le réglage produit « connaissance des modèles ».",
    _schema({
        "type": {"type": "string", "description": "Filtre sur le type de modèle (ex. checkpoint)."},
        "search": {"type": "string", "description": "Recherche sur le nom du modèle."},
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": CONNAISSANCE_MAX,
            "description": "Nombre maximum d'entrées (défaut 20, plafond 200).",
        },
    }),
    "lecture",
)
def _outil_model_knowledge(arguments):
    from aih import routes as _routes

    if not _routes._blobby_model_knowledge_enabled():
        return _echec(
            "connaissance des modèles désactivée dans les réglages du pack "
            "(blobbyModelKnowledge)"
        )
    type_modele = _arg_texte(arguments, "type", requis=False, max_longueur=64)
    recherche = _arg_texte(arguments, "search", requis=False, max_longueur=128)
    limite = _arg_entier(arguments, "limit", requis=False, defaut=CONNAISSANCE_DEFAUT,
                         mini=1, maxi=CONNAISSANCE_MAX)
    chemin_db = _chemin_base_donnees()
    if not chemin_db:
        return _echec("base de connaissance absente : aucun modèle n'a été indexé")
    import sqlite3

    from aih import model_knowledge as _mk

    connexion = None
    try:
        connexion = sqlite3.connect(chemin_db, timeout=10)
        _mk.ensure_model_knowledge_columns(connexion)
        donnees = _mk.fetch_model_knowledge(
            connexion, model_type=type_modele, search=recherche, limit=limite
        )
    finally:
        if connexion is not None:
            try:
                connexion.close()
            except Exception:
                pass
    return _resultat(donnees if isinstance(donnees, dict) else {"items": []})


@outil_mcp(
    "validate_model_stack",
    "Valide la PILE de modèles d'un workflow sauvegardé (checkpoint / VAE / "
    "text encoder) : incohérences détectées, modèles inconnus de la base. "
    "Lecture seule — ne modifie ni le fichier ni la base.",
    _schema({"file": _PROP_FICHIER}, ["file"]),
    "lecture",
)
def _outil_validate_model_stack(arguments):
    fichier = _arg_texte(arguments, "file", max_longueur=512)
    workflow, meta = mcp_comfy.lire_workflow(fichier)
    verdict = stack_validator.validate_stack(workflow, lookup=_lookup_modeles())
    return _resultat({"file": meta["path"], **verdict})


# ══════════════════════════════════════════════════════════════════════
# FAMILLE 6 — Canvas (diffusion WebSocket)
# ══════════════════════════════════════════════════════════════════════


def _diffuser(action, charge):
    """Diffuse un événement canvas et renvoie un compte rendu HONNÊTE."""
    evenement = mcp_comfy.nom_evenement(action)
    livre = mcp_comfy.diffuser(evenement, charge)
    return _resultat({
        "event": evenement,
        "payload": charge,
        "delivered": livre,
        "note": (
            "événement diffusé aux clients ComfyUI connectés (WebSocket)"
            if livre
            else "aucun serveur WebSocket disponible : rien n'a été diffusé"
        ),
    })


@outil_mcp(
    "focus_view",
    "Demande aux clients ComfyUI connectés de CENTRER la vue du canvas sur un "
    "nœud (ou des coordonnées). ⚠️ Diffusé par WebSocket : la passerelle n'a "
    "aucun canvas, aucun fichier n'est modifié ; sans client à l'écoute, aucun "
    "effet visible.",
    _schema({
        "node_id": {"type": "integer", "minimum": 0, "description": "Nœud à centrer."},
        "x": {"type": "number", "description": "Abscisse canvas à centrer (si pas de node_id)."},
        "y": {"type": "number", "description": "Ordonnée canvas à centrer (si pas de node_id)."},
        "zoom": {"type": "number", "minimum": 0.1, "maximum": 4, "description": "Zoom demandé (0,1 à 4)."},
        "scope": _PROP_SCOPE,
    }),
    "ecriture",
)
def _outil_focus_view(arguments):
    node_id = _arg_entier(arguments, "node_id", requis=False, mini=0)
    x = _arg_nombre(arguments, "x", requis=False)
    y = _arg_nombre(arguments, "y", requis=False)
    zoom = _arg_nombre(arguments, "zoom", requis=False, mini=0.1, maxi=4)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    if node_id is None and (x is None or y is None):
        raise ArgumentsInvalides("fournissez node_id, ou x ET y")
    charge = {"scope": scope}
    if node_id is not None:
        charge["node_id"] = node_id
    if x is not None and y is not None:
        charge["position"] = [x, y]
    if zoom is not None:
        charge["zoom"] = zoom
    return _diffuser("focus-view", charge)


@outil_mcp(
    "select_node",
    "Demande aux clients ComfyUI connectés de SÉLECTIONNER un nœud (node_id "
    "absent = désélectionner). ⚠️ Diffusé par WebSocket : aucun fichier n'est "
    "modifié ; sans client à l'écoute, aucun effet.",
    _schema({
        "node_id": {"type": ["integer", "null"], "minimum": 0,
                    "description": "Nœud à sélectionner ; null/absent = désélectionner."},
        "scope": _PROP_SCOPE,
    }),
    "ecriture",
)
def _outil_select_node(arguments):
    node_id = _arg_entier(arguments, "node_id", requis=False, mini=0)
    scope = _arg_texte(arguments, "scope", requis=False, defaut="root", max_longueur=200)
    charge = {"scope": scope, "node_id": node_id, "deselect": node_id is None}
    return _diffuser("select-node", charge)


@outil_mcp(
    "open_subgraph",
    "Demande aux clients ComfyUI connectés d'OUVRIR un subgraph (par "
    "identifiant ou par nom). ⚠️ Diffusé par WebSocket : aucun fichier n'est "
    "modifié ; sans client à l'écoute, aucun effet.",
    _schema({
        "subgraph_id": {"type": "string", "description": "Identifiant du subgraph."},
        "subgraph_name": {"type": "string", "description": "Nom du subgraph (si l'id est inconnu)."},
    }),
    "ecriture",
)
def _outil_open_subgraph(arguments):
    identifiant = _arg_texte(arguments, "subgraph_id", requis=False, max_longueur=128)
    nom = _arg_texte(arguments, "subgraph_name", requis=False, max_longueur=MAX_TITRE)
    if not identifiant and not nom:
        raise ArgumentsInvalides("fournissez subgraph_id ou subgraph_name")
    charge = {}
    if identifiant:
        charge["subgraph_id"] = identifiant
    if nom:
        charge["subgraph_name"] = nom
    return _diffuser("open-subgraph", charge)


@outil_mcp(
    "close_subgraph",
    "Demande aux clients ComfyUI connectés de REFERMER le subgraph ouvert. "
    "⚠️ Diffusé par WebSocket : aucun fichier n'est modifié ; sans client à "
    "l'écoute, aucun effet.",
    _schema({}),
    "ecriture",
)
def _outil_close_subgraph(arguments):
    return _diffuser("close-subgraph", {})


# ── Aides internes ─────────────────────────────────────────────────────


def _verifier_workflow_ecrit(workflow):
    """Refuse un objet qui n'est manifestement pas un workflow UI."""
    if not isinstance(workflow, dict):
        raise mcp_comfy.ErreurFichier("le workflow doit être un objet JSON (racine {…})")
    noeuds = workflow.get("nodes")
    if not isinstance(noeuds, list):
        raise mcp_comfy.ErreurFichier(
            "workflow sans liste « nodes » : refusé (format UI du frontend attendu)"
        )
    if not noeuds:
        raise mcp_comfy.ErreurFichier("workflow sans aucun nœud : refusé")


def _type_lisible(spec):
    """Type déclaré d'une entrée ``INPUT_TYPES`` (COMBO ⇒ « COMBO »)."""
    if not isinstance(spec, (list, tuple)) or not spec:
        return "?"
    type_declare = spec[0]
    if isinstance(type_declare, (list, tuple)):
        return "COMBO"
    return str(type_declare) if isinstance(type_declare, str) else "?"


def _defaut_lisible(spec):
    """Valeur par défaut déclarée par une entrée ``INPUT_TYPES`` (ou None)."""
    if not isinstance(spec, (list, tuple)) or len(spec) < 2:
        return None
    options = spec[1]
    if not isinstance(options, dict):
        return None
    if "default" in options:
        return options.get("default")
    if isinstance(spec[0], (list, tuple)) and spec[0]:
        return spec[0][0]
    return None


def _chemin_base_donnees():
    """Chemin de la base de connaissance s'il EXISTE (jamais créé à la lecture)."""
    try:
        import holaf_database  # type: ignore

        chemin = getattr(holaf_database, "DB_PATH", None)
        return chemin if isinstance(chemin, str) and os.path.isfile(chemin) else None
    except Exception:  # pragma: no cover - défense
        return None


def _lookup_modeles():
    """Résolveur de modèles : base réelle, ou « inconnu » si elle est absente.

    ⚠️ Sans base, on renvoie un résolveur VIDE plutôt que de laisser
    ``stack_validator`` ouvrir (et donc CRÉER) un fichier SQLite : la validation
    reste utile (elle signale simplement les modèles comme non vérifiés).
    """
    if _chemin_base_donnees():
        return None
    return lambda nom, categories: None


def catalogue_outils():
    """Noms des outils enregistrés par ce module (diagnostic et tests)."""
    return sorted(NOMS_OUTILS)


#: Noms déclarés par ce module (vérifié par les tests : aucun oubli silencieux).
NOMS_OUTILS = (
    "workflow_actif", "workflow_actif_json", "workflow_actif_save",
    "workflows_list", "workflow_read", "workflow_write", "workflow_create",
    "workflow_run", "workflow_summary",
    "nodes_list", "node_schema", "node_get", "node_widgets", "node_connections",
    "node_add", "node_remove", "node_connect", "node_disconnect",
    "node_set_widget", "node_set_title", "node_move", "node_set_mode",
    "groups_list", "group_create", "group_edit",
    "queue_status", "queue_cancel", "queue_clear", "interrupt", "run_result",
    "models_list", "model_knowledge", "validate_model_stack",
    "focus_view", "select_node", "open_subgraph", "close_subgraph",
)

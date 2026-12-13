# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""workflow_to_prompt.py — conversion WORKFLOW UI → PROMPT API (module PUR).

But : à partir du JSON **sauvegardé** par le frontend (le format lu/écrit via
``/api/userdata``, donc ``<ComfyUI>/user/default/workflows/*.json``), produire
le ``prompt`` **au format API** accepté par ``POST /prompt`` :

    {"<nodeId>": {"inputs": {...}, "class_type": "...", "_meta": {"title": "..."}}}

Ce module est PUR : **aucun import ComfyUI**, aucune dépendance au frontend
vivant, aucun appel réseau. Il ne fait que lire un dict Python.

Portage fidèle de ``graphToPrompt``
-----------------------------------
Source de référence : ``/projects/AI-Helper/comfyui-frontend-src``
``src/utils/executionUtil.ts:26-172`` (frontend ComfyUI 1.47.x), plus les
mécanismes de résolution qu'il utilise :

  • ``src/lib/litegraph/src/subgraph/ExecutableNodeDTO.ts`` —
    ``resolveInput`` (l.~130-250), ``resolveOutput`` (l.~250-330) et
    ``_getBypassSlotIndex`` (l.~340-390) : c'est là que vivent les règles
    ``mute`` / ``bypass`` / nœuds virtuels / subgraphs ;
  • ``src/lib/litegraph/src/types/globalEnums.ts:83`` — ``LGraphEventMode``
    (``ALWAYS=0``, ``ON_EVENT=1``, ``NEVER=2``, ``ON_TRIGGER=3``,
    ``BYPASS=4``) ;
  • ``src/extensions/core/rerouteNode.ts:21,39`` — ``Reroute`` est
    ``isVirtualNode = true`` : il n'entre JAMAIS dans le prompt, mais sa
    sortie résout vers ce qui l'alimente ;
  • ``src/extensions/core/noteNode.ts:37,77`` — ``Note`` / ``MarkdownNote``
    sont virtuels : jamais exécutés ;
  • ``src/extensions/core/widgetInputs.ts:31,39`` + ``widgetValuePropagation``
    — ``PrimitiveNode`` est virtuel : sa valeur de widget est INJECTÉE dans
    l'entrée cible (jamais un nœud du prompt) ;
  • ``src/scripts/widgets.ts:82-175`` — widget ``control_after_generate``
    (et ``control_filter_list``) : valeurs SÉRIALISÉES dans
    ``widgets_values`` mais ``options.serialize = false`` ⇒ JAMAIS d'entrée
    API ;
  • ``src/utils/litegraphUtil.ts:266-285`` (``compressWidgetInputSlots``) —
    slots d'entrée « widget » déconnectés retirés avant sérialisation ;
  • ``src/utils/litegraphUtil.ts:190-212`` (``migrateWidgetsValues``) —
    ``widgets_values`` est POSITIONNEL et contient une valeur par widget
    persisté, y compris les widgets de contrôle.

Les treize règles portées (numéros de la spécification utilisateur)
-------------------------------------------------------------------
  1. ``NEVER`` (mute) et ``BYPASS`` : exclure du prompt — mais le ``BYPASS``
     laisse passer ses entrées (résolution par type, cf.
     ``_getBypassSlotIndex``).
  2. Widgets → ``inputs[widget.name]``, sauf ``options.serialize === false``.
  3. Entrée connectée → ``inputs[name] = [origin_id, origin_slot]`` (id en
     **chaîne**, slot en **entier**).
  4. Entrée connectée à un ``PrimitiveNode`` → prendre la VALEUR (pas de
     couple de connexion).
  5. Valeur de type tableau → ``{"__value__": [...]}`` (sinon confondue avec
     une connexion), et ``{"__type__": "CURVE", "__value__": [...]}`` pour un
     widget de type ``curve``.
  6. ``Reroute`` : virtuel, traversé, absent du prompt.
  7. ``Note`` / ``MarkdownNote`` : virtuels, jamais exécutés.
  8. ``PrimitiveNode`` : virtuel, valeur injectée dans l'entrée cible.
  9. ``control_after_generate`` (et ``control_filter_list``) : consommé dans
     ``widgets_values`` mais JAMAIS émis comme entrée API.
 10. Slots « widget » déconnectés compressés (indices d'entrée compacts).
 11. Subgraphs : ids COMPOSITES ``<hôte>:<nœud>`` + aplatissement.
 12. Nœud inconnu (type non installé) : ``class_type`` = le ``type`` du
     workflow (le ``comfyClass`` du frontend).
 13. Entrées pointant vers un nœud absent du prompt : purgées.

Limite assumée : les NOMS des widgets
-------------------------------------
``widgets_values`` est un tableau POSITIONNEL (le frontend, lui, travaille sur
le graphe vivant où chaque widget porte son ``name``). Le JSON sauvegardé ne
contient donc pas les noms : il faut les fournir via ``node_defs`` (typiquement
``/object_info``, cf. ``definitions_depuis_object_info``) ou via
``node["widget_names"]`` (présent sur certains workflows). Sans noms, on
LÈVE ``DefinitionNoeudManquante`` — jamais un prompt partiel silencieux.
Conséquence pratique : ce module ne « devine » rien ; il refuse plutôt que de
produire un prompt faux.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

__all__ = [
    "ErreurConversionWorkflow",
    "GrapheInvalide",
    "DefinitionNoeudManquante",
    "IncoherenceWidgets",
    "SubgrapheInvalide",
    "NoeudVirtuelNonSupporte",
    "workflow_ui_vers_api",
    "definitions_depuis_object_info",
    "MODE_TOUJOURS",
    "MODE_JAMAIS",
    "MODE_CONTOURNE",
]


# ══════════════════════════════════════════════════════════════════════════
# Exceptions — nommées et lisibles (jamais un dict vide silencieux)
# ══════════════════════════════════════════════════════════════════════════

class ErreurConversionWorkflow(Exception):
    """Base de toutes les erreurs de conversion UI → API."""


class GrapheInvalide(ErreurConversionWorkflow):
    """Le graphe est structurellement incohérent (lien pendant, slot absent…)."""


class DefinitionNoeudManquante(ErreurConversionWorkflow):
    """Des valeurs de widgets existent mais aucun nom de widget n'est connu.

    Le JSON UI ne contient pas les noms : fournir ``node_defs`` (issue de
    ``/object_info``) ou ``node["widget_names"]``.
    """


class IncoherenceWidgets(ErreurConversionWorkflow):
    """``widgets_values`` mal formé ou incapable d'alimenter la définition."""


class SubgrapheInvalide(ErreurConversionWorkflow):
    """Un subgraph ne peut pas être aplati de façon fiable."""


class NoeudVirtuelNonSupporte(ErreurConversionWorkflow):
    """Nœud virtuel frontal dont la sémantique n'est pas portée (Set/Get…)."""


# ══════════════════════════════════════════════════════════════════════════
# Constantes (miroir du frontend)
# ══════════════════════════════════════════════════════════════════════════

#: ``LGraphEventMode`` (``types/globalEnums.ts:83``).
MODE_TOUJOURS = 0
MODE_JAMAIS = 2      # NEVER  — nœud muté : exclu du prompt et sans sortie
MODE_CONTOURNE = 4   # BYPASS — exclu du prompt mais ses entrées passent

#: Nœuds virtuels purement frontend (jamais dans le prompt).
VIRTUELS_TRAVERSES = frozenset({"Reroute"})
VIRTUELS_IGNORES = frozenset({"Note", "MarkdownNote"})
VIRTUELS_VALEUR = frozenset({"PrimitiveNode"})
VIRTUELS_REFUSES = frozenset({"SetNode", "GetNode"})

#: Types d'entrée matérialisés par un widget (``scripts/widgets.ts`` :
#: ``ComfyWidgets``). Tout autre type est un SLOT de lien (IMAGE, MODEL…).
TYPES_WIDGET = frozenset({"INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "MARKDOWN"})

#: Widgets de contrôle (``scripts/widgets.ts:120-175``).
NOM_CONTROLE = "control_after_generate"
NOM_FILTRE_CONTROLE = "control_filter_list"

#: Seeds : le frontend ajoute TOUJOURS un widget de contrôle, même sans option
#: déclarée (``useIntWidget.ts:70-89``).
NOMS_SEEDS = frozenset({"seed", "noise_seed"})

#: Slots virtuels des subgraphs (``lib/litegraph/src/constants.ts``).
ID_NOEUD_ENTREE_DEFAUT = -10
ID_NOEUD_SORTIE_DEFAUT = -20

#: Garde anti-récursion sur les subgraphs imbriqués.
PROFONDEUR_MAX_SUBGRAPHS = 32

#: Sentinelle « valeur inconnue » (≠ ``None``, qui est une valeur légitime).
_INCONNUE = object()


def _cle(valeur: Any) -> str:
    """Clé d'identification d'un nœud / lien (le prompt API est indexé par str)."""
    return str(valeur)


def _type_noeud(node: Dict[str, Any]) -> str:
    """``type`` d'un nœud sérialisé (chaîne vide si absent)."""
    brut = node.get("type")
    return brut if isinstance(brut, str) else ("" if brut is None else str(brut))


# ══════════════════════════════════════════════════════════════════════════
# Liens — les trois variantes de ``links``
# ══════════════════════════════════════════════════════════════════════════

def _normaliser_lien(brut: Any, id_repli: Any = None) -> Optional[Dict[str, Any]]:
    """Normalise un lien vers ``{id, origin_id, origin_slot, target_id, …}``.

    Trois formes rencontrées dans les workflows réels :

    - tableau ``[id, origin_id, origin_slot, target_id, target_slot, type]``
      (``serialize()`` v0.4) ;
    - objet ``{id, origin_id, origin_slot, target_id, target_slot, type}``
      (``asSerialisable()``, schéma courant) ;
    - objet indexé par id (ancien format, y compris dans les subgraphs).

    Références : ``aih/repair_workflow.py`` (même tolérance en lecture) et
    ``lib/litegraph/src/LLink.ts`` (``SerialisedLLinkArray`` vs
    ``SerialisableLLink``).
    """
    if isinstance(brut, dict):
        lid = brut.get("id", id_repli)
        if lid is None:
            return None
        return {
            "id": lid,
            "origin_id": brut.get("origin_id"),
            "origin_slot": brut.get("origin_slot"),
            "target_id": brut.get("target_id"),
            "target_slot": brut.get("target_slot"),
            "type": brut.get("type"),
        }
    if isinstance(brut, (list, tuple)) and len(brut) >= 5:
        return {
            "id": brut[0],
            "origin_id": brut[1],
            "origin_slot": brut[2],
            "target_id": brut[3],
            "target_slot": brut[4],
            "type": brut[5] if len(brut) > 5 else None,
        }
    return None


def _iter_liens(graphe: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Liens normalisés d'un graphe, quel que soit le format de ``links``."""
    brut = graphe.get("links")
    sortie: List[Dict[str, Any]] = []
    if isinstance(brut, list):
        for item in brut:
            lien = _normaliser_lien(item)
            if lien is not None:
                sortie.append(lien)
    elif isinstance(brut, dict):
        for cle_lien, item in brut.items():
            lien = _normaliser_lien(item, id_repli=cle_lien)
            if lien is not None:
                sortie.append(lien)
    return sortie


def _entrees_compressees(node: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Slots d'entrée d'un nœud, slots « widget » déconnectés retirés.

    Portage de ``compressWidgetInputSlots`` (``utils/litegraphUtil.ts:266``) :
    ``matchesLegacyApi(input) = !(input.widget && input.link === null &&
    !input.label)``. Les indices restants sont ceux que la frontend utilise
    (donc ceux du calcul de contournement, cf. ``_index_contournement``).
    """
    brut = node.get("inputs")
    if not isinstance(brut, list):
        return []
    sortie: List[Dict[str, Any]] = []
    for entree in brut:
        if not isinstance(entree, dict):
            continue
        if entree.get("widget") and entree.get("link") is None and not entree.get("label"):
            continue
        sortie.append(entree)
    return sortie


def _nom_widget_entree(entree: Dict[str, Any]) -> Optional[str]:
    """Nom du widget qu'un slot d'entrée représente (``input.widget.name``)."""
    widget = entree.get("widget")
    if isinstance(widget, dict):
        nom = widget.get("name")
        return nom if isinstance(nom, str) and nom else None
    if isinstance(widget, str) and widget:
        return widget
    return None


def _connexion_valide(type_a: Any, type_b: Any) -> bool:
    """Portage de ``LiteGraph.isValidConnection`` (``LiteGraphGlobal.ts:681``)."""
    if type_a in ("", "*", None) or type_b in ("", "*", None):
        return True
    a, b = str(type_a), str(type_b)
    if a == b:
        return True
    a_bas, b_bas = a.lower(), b.lower()
    if a_bas == b_bas:
        return True
    if "," not in a_bas and "," not in b_bas:
        return False
    for sous_a in a_bas.split(","):
        for sous_b in b_bas.split(","):
            if _connexion_valide(sous_a, sous_b):
                return True
    return False


def _emballer_widget(valeur: Any, type_widget: Optional[str]) -> Any:
    """Emballe une valeur de widget (règle 5, ``executionUtil.ts:108-117``).

    Un tableau nu serait interprété comme une CONNEXION par le backend : on
    l'enveloppe dans ``{"__value__": …}`` ; un widget ``curve`` porte en plus
    ``{"__type__": "CURVE"}`` pour être déballé correctement.
    """
    if isinstance(valeur, list):
        if (type_widget or "").lower() == "curve":
            return {"__type__": "CURVE", "__value__": valeur}
        return {"__value__": valeur}
    return valeur


def _emballer_valeur_widget(valeur: Any) -> Any:
    """Emballe une valeur résolue depuis un slot « widget » (``:123-127``).

    Nuance FIDÈLE : ce chemin n'émet PAS ``__type__: CURVE`` — le frontend ne
    le fait que dans la boucle des widgets (``executionUtil.ts:112``).
    """
    if isinstance(valeur, list):
        return {"__value__": valeur}
    return valeur


# ══════════════════════════════════════════════════════════════════════════
# Résultats de résolution (miroir de ``ResolvedInput``)
# ══════════════════════════════════════════════════════════════════════════

class _ValeurWidget:
    """Entrée résolue vers une VALEUR de widget (pas une connexion)."""

    __slots__ = ("valeur",)

    def __init__(self, valeur: Any) -> None:
        self.valeur = valeur


class _Origine:
    """Entrée résolue vers la sortie d'un nœud exécutable."""

    __slots__ = ("origine_id", "origine_slot")

    def __init__(self, origine_id: str, origine_slot: int) -> None:
        self.origine_id = origine_id
        self.origine_slot = origine_slot


# ══════════════════════════════════════════════════════════════════════════
# Contexte de graphe (racine ou définition de subgraph)
# ══════════════════════════════════════════════════════════════════════════

class _Contexte:
    """Un graphe (racine ou subgraph) vu du point de vue de la conversion."""

    __slots__ = (
        "prefixe", "parent", "noeud_instance", "noeuds", "liens",
        "entrees", "noeud_entree", "noeud_sortie", "profondeur",
    )

    def __init__(
        self,
        graphe: Dict[str, Any],
        prefixe: str = "",
        parent: Optional["_Contexte"] = None,
        noeud_instance: Optional[Dict[str, Any]] = None,
        profondeur: int = 0,
    ) -> None:
        self.prefixe = prefixe
        self.parent = parent
        self.noeud_instance = noeud_instance
        self.profondeur = profondeur
        self.noeuds: Dict[str, Dict[str, Any]] = {}
        brut = graphe.get("nodes")
        for node in brut if isinstance(brut, list) else []:
            if isinstance(node, dict) and node.get("id") is not None:
                self.noeuds[_cle(node["id"])] = node
        self.liens: Dict[str, Dict[str, Any]] = {}
        for lien in _iter_liens(graphe):
            self.liens[_cle(lien["id"])] = lien
        self.entrees = {cid: _entrees_compressees(n) for cid, n in self.noeuds.items()}
        entree = graphe.get("inputNode")
        sortie = graphe.get("outputNode")
        self.noeud_entree = _cle(
            entree.get("id", ID_NOEUD_ENTREE_DEFAUT) if isinstance(entree, dict)
            else ID_NOEUD_ENTREE_DEFAUT
        )
        self.noeud_sortie = _cle(
            sortie.get("id", ID_NOEUD_SORTIE_DEFAUT) if isinstance(sortie, dict)
            else ID_NOEUD_SORTIE_DEFAUT
        )

    def id_composite(self, node: Dict[str, Any]) -> str:
        """Id d'exécution : ``<hôte>:<nœud>`` (``ExecutableNodeDTO.ts:128``)."""
        return f"{self.prefixe}{_cle(node.get('id'))}"


# ══════════════════════════════════════════════════════════════════════════
# Descripteurs de widgets
# ══════════════════════════════════════════════════════════════════════════

def _descripteurs_depuis_input_types(input_types: Any) -> List[Dict[str, Any]]:
    """Widgets ordonnés d'un ``INPUT_TYPES`` (``/object_info`` → ``input``).

    Reproduit l'ordre de création réel des widgets par le frontend :

    - ``required`` puis ``optional``, dans l'ordre des clés ;
    - ``forceInput: True`` ⇒ slot de lien, PAS un widget ;
    - type liste ⇒ COMBO ;
    - un widget de contrôle est INSÉRÉ juste après son widget cible
      (``control_after_generate``, nommable via
      ``options.control_after_generate`` quand c'est une chaîne) ;
    - un COMBO à contrôle ajoute en plus ``control_filter_list``
      (``useComboWidget.ts:92``) ; un INT/FLOAT n'en ajoute pas
      (``addValueControlWidget`` passe ``addFilterList: false``) ;
    - un INT nommé ``seed``/``noise_seed`` a TOUJOURS un contrôle
      (``useIntWidget.ts:70-74``).
    """
    descripteurs: List[Dict[str, Any]] = []
    if not isinstance(input_types, dict):
        return descripteurs
    for groupe in ("required", "optional"):
        specs = input_types.get(groupe)
        if not isinstance(specs, dict):
            continue
        for nom, spec in specs.items():
            if not isinstance(nom, str) or not nom:
                continue
            if not isinstance(spec, (list, tuple)) or not spec:
                continue
            options = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
            if options.get("forceInput"):
                continue
            type_brut = spec[0]
            if isinstance(type_brut, (list, tuple)):
                type_widget = "COMBO"
            elif isinstance(type_brut, str):
                type_widget = type_brut.upper()
            else:
                continue
            if type_widget not in TYPES_WIDGET:
                continue
            descripteurs.append({
                "nom": nom,
                "type": type_widget,
                "serialize": options.get("serialize") is not False,
                "controle": False,
            })
            controle = options.get("control_after_generate")
            nom_controle = NOM_CONTROLE
            if isinstance(controle, str):
                nom_controle = controle
                controle = True
            elif controle is None and type_widget == "INT" and nom in NOMS_SEEDS:
                controle = True
            if not controle:
                continue
            descripteurs.append({
                "nom": nom_controle,
                "type": "COMBO",
                "serialize": False,
                "controle": True,
            })
            if type_widget == "COMBO":
                descripteurs.append({
                    "nom": NOM_FILTRE_CONTROLE,
                    "type": "STRING",
                    "serialize": False,
                    "controle": True,
                })
    return descripteurs


def _normaliser_descripteurs(brut: Any) -> Optional[List[Dict[str, Any]]]:
    """Normalise une définition de widgets fournie par l'appelant.

    Formes acceptées pour ``node_defs[type]`` :

    - ``{"input": {"required": …, "optional": …}, "display_name": …}`` :
      entrée ``/object_info`` (forme privilégiée) ;
    - ``{"required": …, "optional": …}`` : ``INPUT_TYPES`` nu ;
    - ``{"widgets": ["seed", "steps"]}`` ou
      ``{"widgets": [{"name": "seed", "serialize": false}]}`` ou
      ``["seed", "steps"]`` : liste explicite (tests, nodes maison).
    """
    if brut is None:
        return None
    if isinstance(brut, list):
        brut = {"widgets": brut}
    if not isinstance(brut, dict):
        return None
    if isinstance(brut.get("input"), dict):
        return _descripteurs_depuis_input_types(brut["input"])
    if "required" in brut or "optional" in brut:
        return _descripteurs_depuis_input_types(brut)
    widgets = brut.get("widgets")
    if not isinstance(widgets, list):
        return None
    descripteurs: List[Dict[str, Any]] = []
    for item in widgets:
        if isinstance(item, str):
            descripteurs.append({
                "nom": item, "type": None, "serialize": True, "controle": False,
            })
            continue
        if not isinstance(item, dict):
            continue
        nom = item.get("name") or item.get("nom")
        if not isinstance(nom, str) or not nom:
            continue
        descripteurs.append({
            "nom": nom,
            "type": item.get("type"),
            "serialize": item.get("serialize") is not False,
            "controle": bool(item.get("control") or item.get("controle")),
        })
    return descripteurs


def _titre_definition(brut: Any) -> Optional[str]:
    """Titre d'affichage d'un type de nœud (``constructor.title`` du frontend)."""
    if not isinstance(brut, dict):
        return None
    for cle_titre in ("display_name", "title", "name"):
        valeur = brut.get(cle_titre)
        if isinstance(valeur, str) and valeur:
            return valeur
    return None


# ══════════════════════════════════════════════════════════════════════════
# Convertisseur
# ══════════════════════════════════════════════════════════════════════════

class _Convertisseur:
    """Machine de conversion (une instance par appel public)."""

    def __init__(self, workflow: Dict[str, Any], node_defs: Optional[Dict[str, Any]]) -> None:
        self.node_defs = node_defs if isinstance(node_defs, dict) else {}
        self.workflow = workflow
        self.definitions = _indexer_definitions(workflow)
        self._champs: Dict[int, List[Dict[str, Any]]] = {}
        self._descripteurs: Dict[str, Optional[List[Dict[str, Any]]]] = {}
        self._contextes: Dict[str, _Contexte] = {}
        self.prompt: Dict[str, Dict[str, Any]] = {}

    # ── Widgets ───────────────────────────────────────────────────────────

    def _descripteurs_du_type(self, type_noeud: str) -> Optional[List[Dict[str, Any]]]:
        if type_noeud in self._descripteurs:
            return self._descripteurs[type_noeud]
        descripteurs = _normaliser_descripteurs(self.node_defs.get(type_noeud))
        self._descripteurs[type_noeud] = descripteurs
        return descripteurs

    def _champs_widgets(self, node: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Champs de widgets d'un nœud dans l'ORDRE de ``widgets_values``.

        Chaque champ : ``{nom, type, serialize, controle, valeur}``.
        ``serialize=False`` ou ``controle=True`` ⇒ consommé mais JAMAIS émis.
        """
        cache = self._champs.get(id(node))
        if cache is not None:
            return cache
        brut = node.get("widgets_values")
        champs: List[Dict[str, Any]] = []
        if brut is not None and not isinstance(brut, (list, dict)):
            raise IncoherenceWidgets(
                f"nœud {node.get('id')} : 'widgets_values' doit être une liste ou "
                f"un dict, reçu {type(brut).__name__}."
            )
        if isinstance(brut, dict):
            # Certains nodes maison sérialisent un DICT nommé : les noms sont
            # alors explicites, aucune définition n'est nécessaire.
            for nom, valeur in brut.items():
                if not isinstance(nom, str) or not nom:
                    continue
                champs.append({
                    "nom": nom, "type": None, "serialize": True,
                    "controle": False, "manquant": False, "valeur": valeur,
                })
            self._champs[id(node)] = champs
            return champs

        valeurs = list(brut) if isinstance(brut, list) else []
        type_noeud = _type_noeud(node)
        descripteurs = self._descripteurs_du_type(type_noeud)
        if descripteurs is None:
            noms_explicites = node.get("widget_names")
            if isinstance(noms_explicites, list):
                descripteurs = [
                    {"nom": n, "type": None, "serialize": True, "controle": False}
                    for n in noms_explicites if isinstance(n, str) and n
                ]
        if descripteurs is None:
            # Nœuds virtuels (Primitive/Reroute/Note) : jamais émis dans le
            # prompt, leurs valeurs ne servent qu'à être INJECTÉES — inutile
            # d'exiger une définition, un nom positionnel suffit.
            if type_noeud in VIRTUELS_VALEUR or type_noeud in VIRTUELS_TRAVERSES \
                    or type_noeud in VIRTUELS_IGNORES:
                descripteurs = [
                    {"nom": f"valeur_{i}", "type": None, "serialize": True,
                     "controle": False}
                    for i in range(len(valeurs))
                ]
        if descripteurs is None:
            if not valeurs:
                self._champs[id(node)] = champs
                return champs
            raise DefinitionNoeudManquante(
                f"nœud {node.get('id')} ({type_noeud or 'type inconnu'}) : "
                f"{len(valeurs)} valeur(s) de widgets à nommer, aucune définition "
                "fournie. Passer node_defs (issue de /object_info) à "
                "workflow_ui_vers_api(), ou un champ 'widget_names'."
            )
        # ``widgets_values`` est POSITIONNEL et contient une case par widget
        # persisté, y compris les widgets de contrôle (``migrateWidgetsValues``,
        # ``utils/litegraphUtil.ts:190``). Les workflows antérieurs à la
        # frontend 1.16 n'ont PAS la case du widget de contrôle : on le détecte
        # par la longueur, comme le fait le frontend au chargement.
        nb_controles = sum(1 for d in descripteurs if d["controle"])
        consomme_controles = True
        if len(valeurs) < len(descripteurs):
            if len(valeurs) == len(descripteurs) - nb_controles:
                consomme_controles = False
            elif len(valeurs) < len(descripteurs) - nb_controles:
                raise IncoherenceWidgets(
                    f"nœud {node.get('id')} ({type_noeud}) : {len(valeurs)} "
                    f"valeur(s) pour {len(descripteurs)} widget(s) déclaré(s) "
                    "par la définition — appariement impossible."
                )
        index = 0
        for descripteur in descripteurs:
            controle = bool(descripteur.get("controle"))
            if controle and not consomme_controles:
                valeur, manquant = None, True
            else:
                valeur = valeurs[index] if index < len(valeurs) else None
                manquant = index >= len(valeurs)
                index += 1
            champs.append({
                "nom": descripteur["nom"],
                "type": descripteur.get("type"),
                "serialize": descripteur.get("serialize", True),
                "controle": controle,
                "manquant": manquant,
                "valeur": valeur,
            })
        self._champs[id(node)] = champs
        return champs

    def _valeur_widget(self, node: Dict[str, Any], nom: str) -> Any:
        """Valeur d'un widget nommé (``_INCONNUE`` si le nœud ne l'expose pas)."""
        for champ in self._champs_widgets(node):
            if champ["nom"] == nom:
                return _INCONNUE if champ.get("manquant") else champ["valeur"]
        return _INCONNUE

    def _valeur_primitive(self, node: Dict[str, Any]) -> Any:
        """Valeur portée par un ``PrimitiveNode`` (son premier widget)."""
        for champ in self._champs_widgets(node):
            if not champ["controle"]:
                return champ["valeur"]
        raise SubgrapheInvalide(
            f"PrimitiveNode {node.get('id')} sans valeur de widget exploitable."
        )

    def _valeur_proxy(self, contexte: _Contexte, slot: int) -> Any:
        """Valeur d'un widget PROMU alimentant l'entrée ``slot`` d'une instance.

        Meilleur effort : le frontend garde cette valeur dans un store non
        sérialisé ; on retombe donc sur la valeur sérialisée du widget interne
        désigné par ``properties.proxyWidgets`` (même nom que l'entrée du
        subgraph). ``_INCONNUE`` si l'appariement échoue — l'entrée est alors
        omise plutôt que remplie d'une valeur inventée.
        """
        instance = contexte.noeud_instance or {}
        definition = self.definitions.get(_type_noeud(instance)) or {}
        entrees = definition.get("inputs")
        nom = None
        if isinstance(entrees, list) and slot < len(entrees) and isinstance(entrees[slot], dict):
            nom = entrees[slot].get("name")
        proprietes = instance.get("properties")
        proxis = proprietes.get("proxyWidgets") if isinstance(proprietes, dict) else None
        if not isinstance(proxis, list) or not nom:
            return _INCONNUE
        for entree in proxis:
            if not isinstance(entree, (list, tuple)) or len(entree) < 2:
                continue
            id_interne, nom_widget = _cle(entree[0]), entree[1]
            if nom_widget != nom:
                continue
            node_interne = contexte.noeuds.get(id_interne)
            if node_interne is None:
                continue
            valeur = self._valeur_widget(node_interne, nom_widget)
            if valeur is not _INCONNUE:
                return valeur
        return _INCONNUE

    # ── Résolution ────────────────────────────────────────────────────────

    def _resoudre_entree(
        self,
        contexte: _Contexte,
        node: Dict[str, Any],
        slot: int,
        type_demande: Any = None,
    ) -> Any:
        """Portage de ``ExecutableNodeDTO.resolveInput`` (l.~130-250)."""
        entrees = contexte.entrees.get(_cle(node.get("id")), [])
        if slot < 0 or slot >= len(entrees):
            raise GrapheInvalide(
                f"slot d'entrée {slot} inexistant sur le nœud "
                f"{contexte.id_composite(node)} ({len(entrees)} entrée(s))."
            )
        entree = entrees[slot]
        nom_widget = _nom_widget_entree(entree)
        lien_id = entree.get("link")

        # Rien de connecté : soit un widget (valeur), soit rien du tout.
        if lien_id is None:
            if nom_widget is None:
                return None
            valeur = self._valeur_widget(node, nom_widget)
            if valeur is _INCONNUE:
                return None
            return _ValeurWidget(valeur)

        lien = contexte.liens.get(_cle(lien_id))
        if lien is None:
            raise GrapheInvalide(
                f"lien {lien_id} introuvable dans le graphe du nœud "
                f"{contexte.id_composite(node)} (entrée « {entree.get('name')} »)."
            )

        origine_id = _cle(lien.get("origin_id"))
        if contexte.parent is not None and origine_id == contexte.noeud_entree:
            resolu = self._franchir_entree(contexte, lien, type_demande)
        else:
            origine = contexte.noeuds.get(origine_id)
            if origine is None:
                raise GrapheInvalide(
                    f"l'entrée « {entree.get('name')} » du nœud "
                    f"{contexte.id_composite(node)} pointe vers le nœud absent "
                    f"{origine_id}."
                )
            resolu = self._resoudre_sortie(
                contexte, origine, lien.get("origin_slot"),
                type_demande if type_demande not in (None, "") else entree.get("type"),
            )

        # Un nœud virtuel porteur de valeur (PrimitiveNode) n'alimente que des
        # slots « widget » (applyFirstWidgetValueToGraph ignore le reste).
        if isinstance(resolu, _ValeurWidget) and nom_widget is None:
            return None
        return resolu

    def _franchir_entree(
        self,
        contexte: _Contexte,
        lien: Dict[str, Any],
        type_demande: Any = None,
    ) -> Any:
        """Résout un lien venant du nœud d'entrée du subgraph vers l'hôte."""
        parent = contexte.parent
        instance = contexte.noeud_instance
        if parent is None or instance is None:
            raise SubgrapheInvalide(
                "lien depuis le nœud d'entrée d'un subgraph sans instance hôte."
            )
        try:
            slot_instance = int(lien.get("origin_slot"))
        except (TypeError, ValueError):
            raise SubgrapheInvalide(
                f"slot d'entrée de subgraph invalide ({lien.get('origin_slot')!r})."
            ) from None
        entrees_instance = parent.entrees.get(_cle(instance.get("id")), [])
        if slot_instance < 0 or slot_instance >= len(entrees_instance):
            raise SubgrapheInvalide(
                f"le subgraph {contexte.id_composite(instance)} n'a pas d'entrée "
                f"{slot_instance} (lien interne {lien.get('id')})."
            )
        entree_instance = entrees_instance[slot_instance]
        if entree_instance.get("link") is None:
            valeur = self._valeur_proxy(contexte, slot_instance)
            return None if valeur is _INCONNUE else _ValeurWidget(valeur)
        return self._resoudre_entree(parent, instance, slot_instance, type_demande)

    def _resoudre_sortie(
        self,
        contexte: _Contexte,
        node: Dict[str, Any],
        slot: Any,
        type_demande: Any = None,
    ) -> Any:
        """Portage de ``ExecutableNodeDTO.resolveOutput`` (l.~250-330)."""
        try:
            slot_int = int(slot)
        except (TypeError, ValueError):
            raise GrapheInvalide(
                f"slot de sortie invalide ({slot!r}) sur le nœud "
                f"{contexte.id_composite(node)}."
            ) from None

        mode = node.get("mode", MODE_TOUJOURS)
        # Un nœud muté ne produit AUCUNE sortie.
        if mode == MODE_JAMAIS:
            return None
        # Un nœud contourné laisse passer l'entrée de même type.
        if mode == MODE_CONTOURNE:
            index = self._index_contournement(contexte, node, slot_int, type_demande)
            if index < 0:
                return None
            return self._resoudre_entree(contexte, node, index, type_demande)

        type_noeud = _type_noeud(node)
        if type_noeud in self.definitions:
            return self._sortie_subgraph(contexte, node, slot_int, type_demande)
        if type_noeud in VIRTUELS_VALEUR:
            return _ValeurWidget(self._valeur_primitive(node))
        if type_noeud in VIRTUELS_TRAVERSES:
            # Reroute : la sortie EST ce qui l'alimente.
            return self._resoudre_entree(contexte, node, 0, type_demande)
        if type_noeud in VIRTUELS_IGNORES:
            return None
        if type_noeud in VIRTUELS_REFUSES:
            raise NoeudVirtuelNonSupporte(
                f"nœud virtuel « {type_noeud} » "
                f"({contexte.id_composite(node)}) non porté : la résolution "
                "Set/Get du frontend n'est pas reproduite ici."
            )
        return _Origine(contexte.id_composite(node), slot_int)

    def _index_contournement(
        self,
        contexte: _Contexte,
        node: Dict[str, Any],
        slot: int,
        type_demande: Any,
    ) -> int:
        """Portage de ``_getBypassSlotIndex`` (``ExecutableNodeDTO.ts:340``)."""
        entrees = contexte.entrees.get(_cle(node.get("id")), [])
        sorties = node.get("outputs")
        type_sortie = None
        if isinstance(sorties, list) and slot < len(sorties) and isinstance(sorties[slot], dict):
            type_sortie = sorties[slot].get("type")

        # Type générique : même indice, sinon la première entrée.
        if type_demande in ("*", ""):
            return slot if slot < len(entrees) else 0

        opposee = entrees[slot] if slot < len(entrees) else None
        if (
            opposee is not None
            and _connexion_valide(opposee.get("type"), type_sortie)
            and _connexion_valide(opposee.get("type"), type_demande)
        ):
            return slot

        for index, entree in enumerate(entrees):
            if entree.get("type") == type_demande:
                return index
        for index, entree in enumerate(entrees):
            if _connexion_valide(entree.get("type"), type_sortie) and _connexion_valide(
                entree.get("type"), type_demande
            ):
                return index
        return -1

    # ── Subgraphs ─────────────────────────────────────────────────────────

    def _contexte(
        self,
        graphe: Dict[str, Any],
        prefixe: str = "",
        parent: Optional[_Contexte] = None,
        noeud_instance: Optional[Dict[str, Any]] = None,
    ) -> _Contexte:
        if parent is not None and parent.profondeur >= PROFONDEUR_MAX_SUBGRAPHS:
            raise SubgrapheInvalide(
                f"subgraphs imbriqués au-delà de {PROFONDEUR_MAX_SUBGRAPHS} niveaux "
                f"({prefixe}) : cycle probable."
            )
        return _Contexte(
            graphe,
            prefixe=prefixe,
            parent=parent,
            noeud_instance=noeud_instance,
            profondeur=0 if parent is None else parent.profondeur + 1,
        )

    def _sortie_subgraph(
        self,
        contexte: _Contexte,
        instance: Dict[str, Any],
        slot: int,
        type_demande: Any = None,
    ) -> Any:
        """Résout une sortie d'instance en plongeant dans la définition."""
        id_instance = contexte.id_composite(instance)
        if id_instance in self._contextes:
            interieur = self._contextes[id_instance]
        else:
            definition = self.definitions[_type_noeud(instance)]
            interieur = self._contexte(
                definition,
                prefixe=f"{id_instance}:",
                parent=contexte,
                noeud_instance=instance,
            )
            self._contextes[id_instance] = interieur
        lien = None
        for candidat in interieur.liens.values():
            if _cle(candidat.get("target_id")) != interieur.noeud_sortie:
                continue
            try:
                slot_cible = int(candidat.get("target_slot"))
            except (TypeError, ValueError):
                continue
            if slot_cible == slot:
                lien = candidat
                break
        if lien is None:
            return None
        origine = interieur.noeuds.get(_cle(lien.get("origin_id")))
        if origine is None:
            raise SubgrapheInvalide(
                f"la sortie {slot} du subgraph {id_instance} vient du nœud absent "
                f"{lien.get('origin_id')}."
            )
        return self._resoudre_sortie(interieur, origine, lien.get("origin_slot"), type_demande)

    # ── Émission ──────────────────────────────────────────────────────────

    def _noeud_api(self, contexte: _Contexte, node: Dict[str, Any]) -> Dict[str, Any]:
        """Construit ``{inputs, class_type, _meta}`` d'un nœud exécutable."""
        inputs: Dict[str, Any] = {}
        # (2)(5)(9)(10) — widgets, valeurs tableau, contrôle exclu.
        for champ in self._champs_widgets(node):
            if champ["controle"] or not champ["serialize"] or champ.get("manquant"):
                continue
            inputs[champ["nom"]] = _emballer_widget(champ["valeur"], champ["type"])
        # (3)(4)(6)(8) — connexions résolues.
        for slot, entree in enumerate(contexte.entrees.get(_cle(node.get("id")), [])):
            nom = entree.get("name")
            if not isinstance(nom, str) or not nom:
                continue
            resolu = self._resoudre_entree(contexte, node, slot, entree.get("type"))
            if resolu is None:
                continue
            if isinstance(resolu, _ValeurWidget):
                inputs[nom] = _emballer_valeur_widget(resolu.valeur)
            else:
                inputs[nom] = [resolu.origine_id, int(resolu.origine_slot)]

        type_noeud = _type_noeud(node)
        # (12) type inconnu : class_type = type du workflow (comfyClass).
        class_type = type_noeud
        titre = node.get("title")
        if not isinstance(titre, str) or not titre:
            titre = (
                _titre_definition(self.node_defs.get(type_noeud))
                or _titre_definition(self.definitions.get(type_noeud))
                or type_noeud
            )
        return {
            "inputs": inputs,
            "class_type": class_type,
            "_meta": {"title": titre},
        }

    def _emettre(self, racine: _Contexte) -> None:
        """Émet les nœuds exécutables de tous les graphes (subgraphs aplatis)."""
        file: List[_Contexte] = [racine]
        while file:
            contexte = file.pop(0)
            for node in contexte.noeuds.values():
                type_noeud = _type_noeud(node)
                mode = node.get("mode", MODE_TOUJOURS)
                if type_noeud in self.definitions:
                    # Instance de subgraph : jamais émise, ses nœuds internes
                    # le sont (ids composites). Un instance contournée ne
                    # s'exécute pas ; sa traversée est gérée par la résolution.
                    if mode in (MODE_JAMAIS, MODE_CONTOURNE):
                        continue
                    file.append(self._sortie_vers_interieur(contexte, node))
                    continue
                if type_noeud in VIRTUELS_TRAVERSES or type_noeud in VIRTUELS_IGNORES \
                        or type_noeud in VIRTUELS_VALEUR:
                    continue
                # (1) mute / bypass : hors prompt.
                if mode in (MODE_JAMAIS, MODE_CONTOURNE):
                    continue
                self.prompt[contexte.id_composite(node)] = self._noeud_api(contexte, node)

    def _sortie_vers_interieur(
        self, contexte: _Contexte, instance: Dict[str, Any]
    ) -> _Contexte:
        """Contexte interne d'une instance de subgraph (créé ou en cache)."""
        id_instance = contexte.id_composite(instance)
        if id_instance in self._contextes:
            return self._contextes[id_instance]
        definition = self.definitions[_type_noeud(instance)]
        interieur = self._contexte(
            definition,
            prefixe=f"{id_instance}:",
            parent=contexte,
            noeud_instance=instance,
        )
        self._contextes[id_instance] = interieur
        return interieur

    def convertir(self) -> Dict[str, Any]:
        """Convertit puis purge les entrées orphelines (règle 13)."""
        self._emettre(self._contexte(self.workflow))
        for entree in self.prompt.values():
            inputs = entree.get("inputs")
            if not isinstance(inputs, dict):
                continue
            for nom, valeur in list(inputs.items()):
                if isinstance(valeur, list) and len(valeur) == 2 and valeur[0] not in self.prompt:
                    del inputs[nom]
        return self.prompt


# ══════════════════════════════════════════════════════════════════════════
# API publique
# ══════════════════════════════════════════════════════════════════════════

def _indexer_definitions(workflow: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    """Indexe TOUTES les définitions de subgraphs (récursif, par ``id``)."""
    sortie: Dict[str, Dict[str, Any]] = {}
    vus: set = set()

    def _visiter(graphe: Any, profondeur: int = 0) -> None:
        if not isinstance(graphe, dict) or profondeur > PROFONDEUR_MAX_SUBGRAPHS:
            return
        definitions = graphe.get("definitions")
        if not isinstance(definitions, dict):
            return
        subgraphs = definitions.get("subgraphs")
        if not isinstance(subgraphs, list):
            return
        for sous in subgraphs:
            if not isinstance(sous, dict):
                continue
            identifiant = sous.get("id")
            if identifiant is None:
                continue
            cle_sous = _cle(identifiant)
            if cle_sous in vus:
                continue
            vus.add(cle_sous)
            sortie[cle_sous] = sous
            _visiter(sous, profondeur + 1)

    _visiter(workflow)
    return sortie


def definitions_depuis_object_info(object_info: Dict[str, Any]) -> Dict[str, Any]:
    """Réduit un ``/object_info`` à un ``node_defs`` utilisable ici.

    À appeler côté route/node (le module reste pur : il ne fait aucun appel) :
    ``workflow_ui_vers_api(workflow, definitions_depuis_object_info(info))``.
    """
    sortie: Dict[str, Any] = {}
    if not isinstance(object_info, dict):
        return sortie
    for type_noeud, entree in object_info.items():
        if not isinstance(type_noeud, str) or not isinstance(entree, dict):
            continue
        reduit: Dict[str, Any] = {"input": entree.get("input") or {}}
        titre = _titre_definition(entree)
        if titre:
            reduit["display_name"] = titre
        sortie[type_noeud] = reduit
    return sortie


def workflow_ui_vers_api(
    workflow: Dict[str, Any],
    node_defs: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Convertit un workflow **UI** en ``prompt`` **API**.

    :param workflow: dict du ``.json`` sauvegardé par le frontend (format UI,
        ``links`` en tableau de tableaux / tableau d'objets / objet indexé).
    :param node_defs: définitions de nœuds fournissant les NOMS et options des
        widgets (``/object_info`` via :func:`definitions_depuis_object_info`,
        ou forme réduite ``{"Type": {"widgets": [...]}}``). Indispensable dès
        qu'un nœud porte des ``widgets_values``.
    :returns: ``{"<nodeId>": {"inputs": {...}, "class_type": str,
        "_meta": {"title": str}}}``.
    :raises GrapheInvalide: graphe incohérent (lien pendant, slot absent).
    :raises DefinitionNoeudManquante: widgets à nommer sans définition.
    :raises IncoherenceWidgets: valeurs et définition incompatibles.
    :raises SubgrapheInvalide: subgraph non aplati de façon fiable.
    :raises NoeudVirtuelNonSupporte: nœud virtuel non porté (Set/Get).
    """
    if not isinstance(workflow, dict):
        raise GrapheInvalide("workflow attendu sous forme de dict JSON.")
    noeuds = workflow.get("nodes")
    if not isinstance(noeuds, list) or not noeuds:
        raise GrapheInvalide(
            "workflow sans liste 'nodes' exploitable : aucun prompt ne peut en "
            "être déduit (workflow vide ou format API déjà converti ?)."
        )
    # Aucune mutation du workflow de l'appelant : la conversion ne construit
    # que des vues internes (entrées compressées, contextes de graphe).
    convertisseur = _Convertisseur(workflow, node_defs)
    prompt = convertisseur.convertir()
    if not prompt:
        raise GrapheInvalide(
            "workflow converti en prompt VIDE : uniquement des nœuds virtuels "
            "(Reroute/Note/Primitive) ou mués/contournés — rien d'exécutable."
        )
    return prompt

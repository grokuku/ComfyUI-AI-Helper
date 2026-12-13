# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_graph.py — Mutations PURES du JSON de workflow (lot ③ de la passerelle).

Aucune entrée/sortie ici : ce module reçoit un workflow DÉJÀ décodé (dict) et le
modifie en mémoire. La lecture/écriture des fichiers vit dans
``aih/mcp_comfy.py`` — la séparation permet de tester les mutations sans disque.

⚠️ Réutilisation volontaire de ``aih/repair_workflow.py`` (même source de vérité
que l'outil « Réparer un workflow ») : itération des graphes et des subgraphs
(``iter_graphs``), des liens dans leurs DEUX formats (``iter_links`` /
``_norm_link``), noms de widgets d'après ``INPUT_TYPES``
(``widget_names_from_input_types``) et validation structurelle
(``validate_workflow``). Rien n'est réécrit à côté.

Formats respectés (format UI du frontend ComfyUI) :

- ``links`` : tableau de tableaux ``[id, origin_id, origin_slot, target_id,
  target_slot, type]`` (ou ancien objet indexé — les deux sont gérés) ;
- nœud : ``{id, type, pos, inputs, outputs, widgets_values, mode, title?}`` ;
- groupe : ``{title, bounding: [x, y, w, h], color?, font_size?}``.

Toute mutation LÈVE :class:`ErreurGraphe` si la cible n'existe pas — jamais de
création silencieuse, jamais d'identifiant inventé.
"""

try:  # import à plat (tests) / relatif (package aih)
    from aih import repair_workflow as _rw
except ImportError:  # pragma: no cover - package aih
    from .. import repair_workflow as _rw

#: Modes LiteGraph acceptés, par nom (``0`` = toujours, ``2`` = muet,
#: ``4`` = contourné). Les autres modes (déclencheurs) ne sont pas exposés :
#: ils n'ont pas de sens pour une passerelle sans canvas.
MODES = {"always": 0, "mute": 2, "bypass": 4}

#: Nombre maximal de types de nœuds détaillés dans un résumé.
MAX_TYPES_RESUME = 30


class ErreurGraphe(Exception):
    """Mutation refusée : nœud, lien, groupe ou graphe introuvable/invalide."""


# ── Localisation d'un graphe et d'un nœud ──────────────────────────────


def graphe_de(workflow, scope="root"):
    """Graphe visé (``root`` ou label de subgraph rendu par ``iter_graphs``)."""
    if not isinstance(workflow, dict):
        raise ErreurGraphe("workflow invalide (objet JSON attendu)")
    label = (scope or "root").strip() if isinstance(scope, str) else "root"
    graphes = _rw.index_graphs(workflow)
    graphe = graphes.get(label)
    if graphe is None:
        disponibles = sorted(graphes)
        raise ErreurGraphe(
            "graphe introuvable: '%s' (disponibles: %s)" % (label, ", ".join(disponibles))
        )
    return label, graphe


def noeuds_de(graphe):
    """Liste des nœuds d'un graphe (jamais ``None``)."""
    noeuds = graphe.get("nodes") if isinstance(graphe, dict) else None
    return [n for n in noeuds if isinstance(n, dict)] if isinstance(noeuds, list) else []


def trouver_noeud(graphe, node_id):
    """Nœud d'identifiant ``node_id`` — :class:`ErreurGraphe` s'il est absent."""
    cible = _id_cle(node_id)
    if cible is None:
        raise ErreurGraphe("identifiant de nœud invalide: %r" % (node_id,))
    for noeud in noeuds_de(graphe):
        if _id_cle(noeud.get("id")) == cible:
            return noeud
    raises = sorted(_id_cle(n.get("id")) for n in noeuds_de(graphe))
    apercu = ", ".join(str(x) for x in raises[:20])
    raise ErreurGraphe(
        "nœud introuvable: %s (ids présents: %s)" % (node_id, apercu or "aucun")
    )


def _id_cle(valeur):
    """Identifiant comparable (entier, ou chaîne numérique, ou UUID de subgraph)."""
    if isinstance(valeur, bool):
        return None
    if isinstance(valeur, int):
        return valeur
    if isinstance(valeur, float) and valeur.is_integer():
        return int(valeur)
    if isinstance(valeur, str) and valeur.strip():
        texte = valeur.strip()
        try:
            return int(texte)
        except ValueError:
            return texte
    return None


# ── Identifiants neufs ──────────────────────────────────────────────────


def prochain_id_noeud(workflow):
    """Plus grand identifiant numérique du workflow + 1 (subgraphs compris)."""
    plus_grand = 0
    for _label, graphe in _rw.iter_graphs(workflow):
        for noeud in noeuds_de(graphe):
            valeur = _id_cle(noeud.get("id"))
            if isinstance(valeur, int) and valeur > plus_grand:
                plus_grand = valeur
    return max(1, plus_grand + 1)


def prochain_id_lien(graphe):
    """Plus grand identifiant de lien du graphe + 1."""
    plus_grand = 0
    for lien in _rw.iter_links(graphe):
        valeur = _id_cle(lien.get("id"))
        if isinstance(valeur, int) and valeur > plus_grand:
            plus_grand = valeur
    return max(1, plus_grand + 1)


def _liens_bruts(graphe):
    """Conteneur brut des liens, normalisé en liste de listes/objets.

    Le format d'origine est CONSERVÉ : un ``links`` objet indexé reste un objet
    indexé (le frontend ComfyUI lit les deux, on ne le surprend pas).
    """
    brut = graphe.get("links")
    if isinstance(brut, dict):
        return "dict", brut
    if not isinstance(brut, list):
        graphe["links"] = []
    return "list", graphe["links"]


def _ajouter_lien(graphe, lien_id, origin_id, origin_slot, target_id, target_slot, type_lien):
    forme, conteneur = _liens_bruts(graphe)
    tableau = [lien_id, origin_id, origin_slot, target_id, target_slot, type_lien]
    if forme == "dict":
        conteneur[str(lien_id)] = tableau
    else:
        conteneur.append(tableau)
    return tableau


def _retirer_lien(graphe, lien_id):
    forme, conteneur = _liens_bruts(graphe)
    cible = _id_cle(lien_id)
    if forme == "dict":
        for cle in list(conteneur):
            if _id_cle(cle) == cible:
                conteneur.pop(cle, None)
                return True
        return False
    for index, element in enumerate(list(conteneur)):
        lien = _rw._norm_link(element)
        if lien is not None and _id_cle(lien.get("id")) == cible:
            conteneur.pop(index)
            return True
    return False


# ── Slots et widgets ───────────────────────────────────────────────────


def _slots(noeud, direction):
    slots = noeud.get(direction)
    return slots if isinstance(slots, list) else None


def _type_sortie(noeud, slot):
    slots = _slots(noeud, "outputs")
    if not slots or slot < 0 or slot >= len(slots):
        return "*"
    type_slot = slots[slot].get("type") if isinstance(slots[slot], dict) else None
    return str(type_slot) if isinstance(type_slot, str) and type_slot else "*"


def noms_widgets(noeud, class_defs=None):
    """Noms des widgets d'un nœud, ou ``None`` quand ils sont indéterminables.

    Ordre des sources : ``widget_names`` portés par le nœud (rare), puis
    ``class_defs`` (``{type: {"widgets": [...]}}`` de ``repair_workflow``).
    """
    noms = _rw._node_widget_names(noeud)
    if noms:
        return noms
    type_noeud = noeud.get("type")
    if isinstance(class_defs, dict) and isinstance(type_noeud, str):
        definition = class_defs.get(type_noeud)
        if isinstance(definition, dict) and isinstance(definition.get("widgets"), list):
            return [str(x) for x in definition["widgets"]]
    return None


def valeurs_widgets(noeud):
    """Valeurs de widgets du nœud (liste ou dict — jamais ``None``)."""
    valeurs = noeud.get("widgets_values")
    if isinstance(valeurs, (list, dict)):
        return valeurs
    return []


def _ecrire_valeur_widget(noeud, position, valeur):
    valeurs = valeurs_widgets(noeud)
    if isinstance(valeurs, dict):
        valeurs[position] = valeur
        noeud["widgets_values"] = valeurs
        return
    liste = list(valeurs)
    while len(liste) <= position:
        liste.append(None)
    liste[position] = valeur
    noeud["widgets_values"] = liste


def _valeurs_par_defaut(input_types):
    """Valeurs initiales des widgets d'après ``INPUT_TYPES`` (ordre ComfyUI)."""
    valeurs = []
    if not isinstance(input_types, dict):
        return valeurs
    for groupe in ("required", "optional"):
        spec_groupe = input_types.get(groupe)
        if not isinstance(spec_groupe, dict):
            continue
        for _nom, spec in spec_groupe.items():
            if not _rw._is_widget_input(spec):
                continue
            options = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
            type_widget = spec[0]
            if isinstance(type_widget, (list, tuple)):  # COMBO
                valeurs.append(type_widget[0] if type_widget else None)
            elif "default" in options:
                valeurs.append(options.get("default"))
            else:
                valeurs.append(None)
    return valeurs


def _slots_depuis_definition(definition):
    """``(entrées, sorties)`` initiales d'après une définition ``object_info``."""
    entrees, sorties = [], []
    input_types = definition.get("input") if isinstance(definition, dict) else None
    if isinstance(input_types, dict):
        for groupe in ("required", "optional"):
            spec_groupe = input_types.get(groupe)
            if not isinstance(spec_groupe, dict):
                continue
            for nom, spec in spec_groupe.items():
                if _rw._is_widget_input(spec):
                    continue
                type_slot = spec[0] if isinstance(spec, (list, tuple)) and spec else "*"
                type_slot = type_slot if isinstance(type_slot, str) and type_slot else "*"
                entrees.append({"name": str(nom), "type": type_slot, "link": None})
    types_sortie = definition.get("output") if isinstance(definition, dict) else None
    noms_sortie = definition.get("output_name") if isinstance(definition, dict) else None
    if isinstance(types_sortie, (list, tuple)):
        for index, type_slot in enumerate(types_sortie):
            nom = None
            if isinstance(noms_sortie, (list, tuple)) and index < len(noms_sortie):
                nom = noms_sortie[index]
            sorties.append({
                "name": str(nom) if isinstance(nom, str) and nom else str(type_slot),
                "type": str(type_slot) if isinstance(type_slot, str) and type_slot else "*",
                "links": [],
                "slot_index": index,
            })
    return entrees, sorties


# ── Mutations : nœuds ──────────────────────────────────────────────────


def ajouter_noeud(workflow, type_noeud, x=0, y=0, titre=None, mode=0,
                  widgets_values=None, scope="root", definition=None):
    """Ajoute un nœud au graphe visé et renvoie ``(noeud, avertissements)``.

    ``definition`` (issue de ``object_info``) permet de créer les slots
    d'entrée/sortie et les valeurs de widgets par défaut : sans elle, le nœud
    est créé minimal et le frontend ComfyUI le complétera — c'est signalé dans
    les avertissements (jamais passé sous silence).
    """
    if not isinstance(type_noeud, str) or not type_noeud.strip():
        raise ErreurGraphe("type de nœud requis")
    label, graphe = graphe_de(workflow, scope)
    mode_valide = _mode_normalise(mode)
    avertissements = []
    entrees, sorties = [], []
    valeurs = []
    if isinstance(definition, dict):
        entrees, sorties = _slots_depuis_definition(definition)
        valeurs = _valeurs_par_defaut(definition.get("input"))
    else:
        avertissements.append(
            "type '%s' absent du registre : slots et widgets seront complétés par "
            "le client ComfyUI" % type_noeud.strip()
        )
    si_fournies = isinstance(widgets_values, list)
    if si_fournies:
        valeurs = list(widgets_values)
    noeud = {
        "id": prochain_id_noeud(workflow),
        "type": type_noeud.strip(),
        "pos": [float(x), float(y)],
        "size": [210, 100],
        "flags": {},
        "order": len(noeuds_de(graphe)),
        "mode": mode_valide,
        "inputs": entrees,
        "outputs": sorties,
        "properties": {"Node name for S&R": type_noeud.strip()},
        "widgets_values": valeurs,
    }
    if isinstance(titre, str) and titre.strip():
        noeud["title"] = titre.strip()[:200]
    if not isinstance(graphe.get("nodes"), list):
        graphe["nodes"] = []
        avertissements.append("graphe sans liste 'nodes' : liste créée")
    graphe["nodes"].append(noeud)
    if not isinstance(graphe.get("links"), (list, dict)):
        graphe["links"] = []
    return noeud, {"scope": label, "warnings": avertissements}


def supprimer_noeud(workflow, node_id, scope="root"):
    """Supprime un nœud ET tous les liens qui le touchent (définitif)."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    cible = _id_cle(noeud.get("id"))
    liens_supprimes = []
    for lien in list(_rw.iter_links(graphe)):
        if {_id_cle(lien.get("origin_id")), _id_cle(lien.get("target_id"))} & {cible}:
            if _retirer_lien(graphe, lien.get("id")):
                liens_supprimes.append(_id_cle(lien.get("id")))
    # Nettoyage des références de slot restantes (défense : JSON parfois bancal).
    for autre in noeuds_de(graphe):
        for direction in ("inputs",):
            for slot in _slots(autre, direction) or []:
                if isinstance(slot, dict) and _id_cle(slot.get("link")) in liens_supprimes:
                    slot["link"] = None
        for slot in _slots(autre, "outputs") or []:
            if isinstance(slot, dict) and isinstance(slot.get("links"), list):
                slot["links"] = [
                    ident for ident in slot["links"]
                    if _id_cle(ident) not in liens_supprimes
                ]
    graphe["nodes"] = [n for n in graphe.get("nodes") or [] if n is not noeud]
    return {
        "scope": label,
        "removed_node": cible,
        "removed_links": liens_supprimes,
        "remaining_nodes": len(noeuds_de(graphe)),
    }


def connecter(workflow, origin_id, origin_slot, target_id, target_slot, scope="root"):
    """Relie une SORTIE d'un nœud à une ENTRÉE d'un autre (remplace l'existant)."""
    label, graphe = graphe_de(workflow, scope)
    origine = trouver_noeud(graphe, origin_id)
    cible = trouver_noeud(graphe, target_id)
    slot_sortie = _entier(origin_slot, "origin_slot")
    slot_entree = _entier(target_slot, "target_slot")
    sorties = _slots(origine, "outputs")
    if sorties is not None and not (0 <= slot_sortie < len(sorties)):
        raise ErreurGraphe(
            "slot de sortie inexistant: %d (nœud %s a %d sortie(s))"
            % (slot_sortie, origin_id, len(sorties))
        )
    entrees = _slots(cible, "inputs")
    if entrees is not None and not (0 <= slot_entree < len(entrees)):
        raise ErreurGraphe(
            "slot d'entrée inexistant: %d (nœud %s a %d entrée(s))"
            % (slot_entree, target_id, len(entrees))
        )
    liens_remplaces = []
    for lien in list(_rw.iter_links(graphe)):
        if (_id_cle(lien.get("target_id")) == _id_cle(cible.get("id"))
                and _id_cle(lien.get("target_slot")) == slot_entree):
            if _retirer_lien(graphe, lien.get("id")):
                liens_remplaces.append(_id_cle(lien.get("id")))
    identifiant = prochain_id_lien(graphe)
    type_lien = _type_sortie(origine, slot_sortie)
    tableau = _ajouter_lien(
        graphe, identifiant, _id_cle(origine.get("id")), slot_sortie,
        _id_cle(cible.get("id")), slot_entree, type_lien,
    )
    if isinstance(entrees, list) and isinstance(entrees[slot_entree], dict):
        entrees[slot_entree]["link"] = identifiant
    if isinstance(sorties, list) and isinstance(sorties[slot_sortie], dict):
        liens_slot = sorties[slot_sortie].get("links")
        if isinstance(liens_slot, list):
            liens_slot.append(identifiant)
        else:
            sorties[slot_sortie]["links"] = [identifiant]
    return {
        "scope": label,
        "link": tableau,
        "link_id": identifiant,
        "type": type_lien,
        "replaced_links": liens_remplaces,
    }


def deconnecter(workflow, link_id=None, target_id=None, target_slot=None, scope="root"):
    """Retire un lien (par ``link_id``, ou par couple ``target_id``/``target_slot``)."""
    label, graphe = graphe_de(workflow, scope)
    if link_id is None and target_id is None:
        raise ErreurGraphe("link_id ou target_id requis")
    liens = list(_rw.iter_links(graphe))
    vise = None
    if link_id is not None:
        cible = _id_cle(link_id)
        vise = next((l for l in liens if _id_cle(l.get("id")) == cible), None)
        if vise is None:
            raise ErreurGraphe("lien introuvable: %s" % link_id)
    else:
        noeud = trouver_noeud(graphe, target_id)
        slot = _entier(target_slot, "target_slot")
        vise = next(
            (l for l in liens
             if _id_cle(l.get("target_id")) == _id_cle(noeud.get("id"))
             and _id_cle(l.get("target_slot")) == slot),
            None,
        )
        if vise is None:
            raise ErreurGraphe(
                "aucun lien sur l'entrée %d du nœud %s" % (slot, target_id)
            )
    identifiant = _id_cle(vise.get("id"))
    if not _retirer_lien(graphe, identifiant):
        raise ErreurGraphe("lien introuvable: %s" % identifiant)
    for noeud in noeuds_de(graphe):
        for slot in _slots(noeud, "inputs") or []:
            if isinstance(slot, dict) and _id_cle(slot.get("link")) == identifiant:
                slot["link"] = None
        for slot in _slots(noeud, "outputs") or []:
            if isinstance(slot, dict) and isinstance(slot.get("links"), list):
                slot["links"] = [
                    autre for autre in slot["links"] if _id_cle(autre) != identifiant
                ]
    return {"scope": label, "removed_link": identifiant}


def definir_widget(workflow, node_id, widget, valeur, scope="root", class_defs=None):
    """Fixe la valeur d'un widget (par NOM, ou par index quand le nom est inconnu)."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    noms = noms_widgets(noeud, class_defs)
    ancienne = None
    if isinstance(widget, str) and not widget.strip().isdigit():
        nom = widget.strip()
        if not noms:
            raise ErreurGraphe(
                "noms de widgets indisponibles pour le type '%s' : fournissez "
                "l'index du widget (entier) à la place du nom" % noeud.get("type")
            )
        if nom not in noms:
            raise ErreurGraphe(
                "widget inconnu: '%s' (disponibles: %s)" % (nom, ", ".join(noms))
            )
        position = noms.index(nom)
    else:
        position = _entier(widget, "widget")
        if noms and not (0 <= position < len(noms)):
            raise ErreurGraphe(
                "index de widget hors bornes: %d (0..%d)" % (position, len(noms) - 1)
            )
        nom = noms[position] if noms and position < len(noms) else str(position)
    valeurs = valeurs_widgets(noeud)
    if isinstance(valeurs, list) and position < len(valeurs):
        ancienne = valeurs[position]
    _ecrire_valeur_widget(noeud, position, valeur)
    return {
        "scope": label,
        "node_id": _id_cle(noeud.get("id")),
        "widget": nom,
        "index": position,
        "previous": ancienne,
        "value": valeur,
    }


def definir_titre(workflow, node_id, titre, scope="root"):
    """Fixe (ou retire, avec ``None``) le titre affiché d'un nœud."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    ancien = noeud.get("title")
    if titre is None or (isinstance(titre, str) and not titre.strip()):
        noeud.pop("title", None)
    else:
        if not isinstance(titre, str):
            raise ErreurGraphe("titre doit être une chaîne")
        noeud["title"] = titre.strip()[:200]
    return {
        "scope": label,
        "node_id": _id_cle(noeud.get("id")),
        "previous": ancien,
        "title": noeud.get("title"),
    }


def deplacer_noeud(workflow, node_id, x, y, scope="root"):
    """Place un nœud aux coordonnées demandées (canvas du client)."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    ancienne = noeud.get("pos")
    noeud["pos"] = [float(_nombre(x, "x")), float(_nombre(y, "y"))]
    return {
        "scope": label,
        "node_id": _id_cle(noeud.get("id")),
        "previous": ancienne,
        "pos": noeud["pos"],
    }


def definir_mode(workflow, node_id, mode, scope="root"):
    """Change le mode d'exécution d'un nœud (``always`` / ``mute`` / ``bypass``)."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    ancien = noeud.get("mode")
    noeud["mode"] = _mode_normalise(mode)
    return {
        "scope": label,
        "node_id": _id_cle(noeud.get("id")),
        "previous": ancien,
        "mode": noeud["mode"],
    }


# ── Mutations : groupes ────────────────────────────────────────────────


def lister_groupes(workflow, scope="root"):
    """Groupes du graphe visé (forme brute du JSON, indexés)."""
    label, graphe = graphe_de(workflow, scope)
    groupes = graphe.get("groups")
    sortie = []
    for index, groupe in enumerate(groupes if isinstance(groupes, list) else []):
        if not isinstance(groupe, dict):
            continue
        sortie.append({
            "index": index,
            "title": groupe.get("title"),
            "bounding": groupe.get("bounding"),
            "color": groupe.get("color"),
        })
    return {"scope": label, "groups": sortie, "count": len(sortie)}


def creer_groupe(workflow, titre, x, y, largeur, hauteur, couleur=None, scope="root"):
    """Crée un groupe (cadre visuel du canvas ; ne contient aucun nœud)."""
    if not isinstance(titre, str) or not titre.strip():
        raise ErreurGraphe("titre de groupe requis")
    label, graphe = graphe_de(workflow, scope)
    groupe = {
        "title": titre.strip()[:200],
        "bounding": [
            float(_nombre(x, "x")),
            float(_nombre(y, "y")),
            float(max(10.0, _nombre(largeur, "width"))),
            float(max(10.0, _nombre(hauteur, "height"))),
        ],
        "font_size": 24,
        "flags": {},
    }
    if isinstance(couleur, str) and couleur.strip():
        groupe["color"] = couleur.strip()
    if not isinstance(graphe.get("groups"), list):
        graphe["groups"] = []
    graphe["groups"].append(groupe)
    return {"scope": label, "index": len(graphe["groups"]) - 1, "group": groupe}


def editer_groupe(workflow, index, titre=None, x=None, y=None, largeur=None,
                  hauteur=None, couleur=None, scope="root"):
    """Modifie un groupe existant (seuls les champs fournis changent)."""
    label, graphe = graphe_de(workflow, scope)
    position = _entier(index, "index")
    groupes = graphe.get("groups") if isinstance(graphe.get("groups"), list) else []
    if not (0 <= position < len(groupes)) or not isinstance(groupes[position], dict):
        raise ErreurGraphe(
            "groupe introuvable: index %d (le graphe en compte %d)"
            % (position, len(groupes))
        )
    groupe = groupes[position]
    ancien = {
        "title": groupe.get("title"),
        "bounding": list(groupe.get("bounding") or []),
        "color": groupe.get("color"),
    }
    if titre is not None:
        if not isinstance(titre, str) or not titre.strip():
            raise ErreurGraphe("titre de groupe invalide")
        groupe["title"] = titre.strip()[:200]
    bornes = groupe.get("bounding")
    if not isinstance(bornes, list) or len(bornes) != 4:
        bornes = [0.0, 0.0, 100.0, 100.0]
    if x is not None:
        bornes[0] = float(_nombre(x, "x"))
    if y is not None:
        bornes[1] = float(_nombre(y, "y"))
    if largeur is not None:
        bornes[2] = float(max(10.0, _nombre(largeur, "width")))
    if hauteur is not None:
        bornes[3] = float(max(10.0, _nombre(hauteur, "height")))
    groupe["bounding"] = bornes
    if couleur is not None:
        if isinstance(couleur, str) and couleur.strip():
            groupe["color"] = couleur.strip()
        else:
            groupe.pop("color", None)
    return {"scope": label, "index": position, "previous": ancien, "group": groupe}


# ── Lecture : nœuds, connexions, résumé ────────────────────────────────


def lire_noeud(workflow, node_id, scope="root"):
    """Nœud COMPLET (JSON du fichier) pour un identifiant donné."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    return {"scope": label, "node": noeud}


def connexions_noeud(workflow, node_id, scope="root", class_defs=None):
    """Entrées et sorties d'un nœud, liens résolus (source et cibles)."""
    label, graphe = graphe_de(workflow, scope)
    noeud = trouver_noeud(graphe, node_id)
    par_id = {_id_cle(n.get("id")): n for n in noeuds_de(graphe)}
    liens = {_id_cle(l.get("id")): l for l in _rw.iter_links(graphe)}
    noms = noms_widgets(noeud, class_defs)
    entrees = []
    for index, slot in enumerate(_slots(noeud, "inputs") or []):
        if not isinstance(slot, dict):
            continue
        lien = liens.get(_id_cle(slot.get("link")))
        entree = {
            "slot": index,
            "name": slot.get("name"),
            "type": slot.get("type"),
            "link": _id_cle(slot.get("link")),
            "connected": lien is not None,
        }
        if lien is not None:
            source = par_id.get(_id_cle(lien.get("origin_id")))
            entree["from"] = {
                "node_id": _id_cle(lien.get("origin_id")),
                "slot": _id_cle(lien.get("origin_slot")),
                "type": lien.get("type"),
                "title": (source or {}).get("title") or (source or {}).get("type"),
            }
        entrees.append(entree)
    sorties = []
    for index, slot in enumerate(_slots(noeud, "outputs") or []):
        if not isinstance(slot, dict):
            continue
        cibles = []
        for ident in slot.get("links") or []:
            lien = liens.get(_id_cle(ident))
            if lien is None:
                continue
            cible = par_id.get(_id_cle(lien.get("target_id")))
            cibles.append({
                "node_id": _id_cle(lien.get("target_id")),
                "slot": _id_cle(lien.get("target_slot")),
                "link": _id_cle(ident),
                "title": (cible or {}).get("title") or (cible or {}).get("type"),
            })
        sorties.append({
            "slot": index,
            "name": slot.get("name"),
            "type": slot.get("type"),
            "targets": cibles,
            "connected": bool(cibles),
        })
    valeurs = valeurs_widgets(noeud)
    widgets = {}
    if noms:
        for position, nom in enumerate(noms):
            if isinstance(valeurs, list) and position < len(valeurs):
                widgets[nom] = valeurs[position]
    return {
        "scope": label,
        "node_id": _id_cle(noeud.get("id")),
        "type": noeud.get("type"),
        "title": noeud.get("title"),
        "mode": noeud.get("mode"),
        "pos": noeud.get("pos"),
        "inputs": entrees,
        "outputs": sorties,
        "widget_names": noms,
        "widgets": widgets,
        "raw_widgets_values": valeurs,
    }


def resume(workflow):
    """Vue synthétique d'un workflow (scopes, compteurs, types, validité)."""
    if not isinstance(workflow, dict):
        raise ErreurGraphe("workflow invalide (objet JSON attendu)")
    scopes = []
    types = {}
    total_noeuds = 0
    total_liens = 0
    total_groupes = 0
    for label, graphe in _rw.iter_graphs(workflow):
        noeuds = noeuds_de(graphe)
        liens = list(_rw.iter_links(graphe))
        groupes = graphe.get("groups") if isinstance(graphe.get("groups"), list) else []
        total_noeuds += len(noeuds)
        total_liens += len(liens)
        total_groupes += len(groupes)
        for noeud in noeuds:
            type_noeud = noeud.get("type")
            cle = type_noeud if isinstance(type_noeud, str) else "?"
            types[cle] = types.get(cle, 0) + 1
        scopes.append({
            "scope": label,
            "nodes": len(noeuds),
            "links": len(liens),
            "groups": len(groupes),
            "subgraphs": len(_rw._subgraph_defs(graphe)),
        })
    erreurs = _rw.validate_workflow(workflow)
    types_tries = sorted(types.items(), key=lambda item: (-item[1], item[0]))
    return {
        "scopes": scopes,
        "totals": {
            "nodes": total_noeuds,
            "links": total_liens,
            "groups": total_groupes,
            "node_types": len(types),
        },
        "node_types": [{"type": nom, "count": n}
                       for nom, n in types_tries[:MAX_TYPES_RESUME]],
        "node_types_truncated": max(0, len(types_tries) - MAX_TYPES_RESUME),
        "validation_errors": len(erreurs),
        "validation": erreurs[:20],
    }


# ── Validation d'arguments ─────────────────────────────────────────────


def _entier(valeur, nom):
    """Entier >= 0 attendu (refus explicite sinon)."""
    if isinstance(valeur, bool):
        raise ErreurGraphe("%s doit être un entier" % nom)
    if isinstance(valeur, int):
        resultat = valeur
    elif isinstance(valeur, float) and valeur.is_integer():
        resultat = int(valeur)
    elif isinstance(valeur, str) and valeur.strip().lstrip("-").isdigit():
        resultat = int(valeur.strip())
    else:
        raise ErreurGraphe("%s doit être un entier" % nom)
    if resultat < 0:
        raise ErreurGraphe("%s doit être positif ou nul" % nom)
    return resultat


def _nombre(valeur, nom):
    """Nombre fini attendu."""
    if isinstance(valeur, bool) or not isinstance(valeur, (int, float)):
        raise ErreurGraphe("%s doit être un nombre" % nom)
    if valeur != valeur or valeur in (float("inf"), float("-inf")):
        raise ErreurGraphe("%s doit être un nombre fini" % nom)
    return valeur


def _mode_normalise(mode):
    """Mode LiteGraph : ``0``/``2``/``4`` ou ``always``/``mute``/``bypass``."""
    if isinstance(mode, str) and mode.strip().lower() in MODES:
        return MODES[mode.strip().lower()]
    if isinstance(mode, bool):
        raise ErreurGraphe("mode invalide: %r" % (mode,))
    valeur = _entier(mode, "mode")
    if valeur not in MODES.values():
        raise ErreurGraphe(
            "mode invalide: %d (attendu 0 = toujours, 2 = muet, 4 = contourné)" % valeur
        )
    return valeur

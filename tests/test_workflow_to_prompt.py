# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# CONVERTISSEUR UI → API (``aih/workflow_to_prompt.py``).
#
# Ce fichier verrouille le portage de ``graphToPrompt``
# (``comfyui-frontend-src/src/utils/executionUtil.ts:26-172``) règle par
# règle, plus les mécanismes de résolution du frontend qu'il utilise
# (``ExecutableNodeDTO`` : mute / bypass / nœuds virtuels / subgraphs).
#
# CONTRÔLES NÉGATIFS : chaque test porte sur un invariant qui CASSE si la
# règle disparaît (widget de contrôle émis, mute conservé, bypass non
# traversé, tableau non emballé…). Le module est PUR : aucun appel ComfyUI.
#
# Où sont les fixtures ? Le pack ne contient AUCUN workflow .json UI (ni
# paire UI+prompt). Les graphes sont donc construits à la main (4-6 nœuds),
# SAUF l'oracle bidirectionnel ci-dessous, adossé à une fixture API RÉELLE du
# frontend (``browser_tests/assets/nodes/api_workflow_with_missing_nodes.json``).

import copy
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

from aih import workflow_to_prompt as wtp  # noqa: E402


# ─────────────────────────────────────────────────────────────────────────
# Fixtures : petits graphes au format UI
# ─────────────────────────────────────────────────────────────────────────

def noeud(nid, type_noeud, widgets=None, inputs=None, outputs=None,
          mode=0, title=None, **extra):
    """Nœud sérialisé au format UI (mêmes clés que ``app.graph.serialize()``)."""
    node = {
        "id": nid,
        "type": type_noeud,
        "mode": mode,
        "inputs": list(inputs or []),
        "outputs": list(outputs or []),
        "properties": {},
    }
    if widgets is not None:
        node["widgets_values"] = list(widgets)
    if title is not None:
        node["title"] = title
    node.update(extra)
    return node


def entree(nom, type_="*", link=None, widget=None):
    slot = {"name": nom, "type": type_, "link": link}
    if widget is not None:
        slot["widget"] = {"name": widget}
    return slot


def sortie(nom, type_="*", links=None):
    return {"name": nom, "type": type_, "links": list(links or [])}


def lien(lid, origin_id, origin_slot, target_id, target_slot, type_="*"):
    """Forme « tableau de tableaux » (v0.4)."""
    return [lid, origin_id, origin_slot, target_id, target_slot, type_]


def graphe(nodes, links=None, **extra):
    wf = {
        "last_node_id": max((n["id"] for n in nodes if isinstance(n["id"], int)), default=0),
        "last_link_id": 0,
        "nodes": nodes,
        "links": list(links or []),
        "groups": [],
        "config": {},
        "extra": {},
        "version": 0.4,
    }
    wf.update(extra)
    return wf


#: Définitions de nœuds (forme ``/object_info`` réduite à ``input``).
DEFS = {
    "CheckpointLoaderSimple": {
        "display_name": "Load Checkpoint",
        "input": {"required": {"ckpt_name": [["model.safetensors"], {}]}},
    },
    "CLIPTextEncode": {
        "display_name": "CLIP Text Encode",
        "input": {
            "required": {
                "text": ["STRING", {"multiline": True}],
                "clip": ["CLIP"],
            }
        },
    },
    "EmptyLatentImage": {
        "display_name": "Empty Latent Image",
        "input": {
            "required": {
                "width": ["INT", {"default": 512}],
                "height": ["INT", {"default": 512}],
                "batch_size": ["INT", {"default": 1}],
            }
        },
    },
    "KSampler": {
        "display_name": "KSampler",
        "input": {
            "required": {
                "model": ["MODEL"],
                "seed": ["INT", {"default": 0, "control_after_generate": True}],
                "steps": ["INT", {"default": 20}],
                "cfg": ["FLOAT", {"default": 8.0}],
                "sampler_name": [["euler", "dpmpp_2m"], {}],
                "scheduler": [["normal", "karras"], {}],
                "positive": ["CONDITIONING"],
                "negative": ["CONDITIONING"],
                "latent_image": ["LATENT"],
                "denoise": ["FLOAT", {"default": 1.0}],
            }
        },
    },
    "SaveImage": {
        "display_name": "Save Image",
        "input": {
            "required": {
                "images": ["IMAGE"],
                "filename_prefix": ["STRING", {"default": "ComfyUI"}],
            }
        },
    },
}


def graphe_ksampler_liens():
    """Graphe « simple » complet : loader → encodeurs → sampler → save."""
    nodes = [
        noeud(1, "CheckpointLoaderSimple", widgets=["model.safetensors"],
              outputs=[sortie("MODEL", "MODEL", [1]), sortie("CLIP", "CLIP", [2]),
                       sortie("VAE", "VAE", [3])]),
        noeud(2, "CLIPTextEncode", widgets=["a photo"],
              inputs=[entree("clip", "CLIP", 2)],
              outputs=[sortie("CONDITIONING", "CONDITIONING", [4])]),
        noeud(3, "CLIPTextEncode", widgets=["ugly"],
              inputs=[entree("clip", "CLIP", 5)],
              outputs=[sortie("CONDITIONING", "CONDITIONING", [6])]),
        noeud(4, "EmptyLatentImage", widgets=[512, 512, 1],
              outputs=[sortie("LATENT", "LATENT", [7])]),
        noeud(5, "KSampler", widgets=[42, "randomize", 20, 8, "euler", "normal", 1],
              inputs=[entree("model", "MODEL", 1), entree("positive", "CONDITIONING", 4),
                      entree("negative", "CONDITIONING", 6), entree("latent_image", "LATENT", 7)],
              outputs=[sortie("LATENT", "LATENT", [8])]),
        noeud(6, "SaveImage", widgets=["ComfyUI"],
              inputs=[entree("images", "IMAGE", 9)]),
    ]
    links = [
        lien(1, 1, 0, 5, 0, "MODEL"),
        lien(2, 1, 1, 2, 0, "CLIP"),
        lien(3, 1, 2, 6, 0, "VAE"),
        lien(4, 2, 0, 5, 1, "CONDITIONING"),
        lien(5, 1, 1, 3, 0, "CLIP"),
        lien(6, 3, 0, 5, 2, "CONDITIONING"),
        lien(7, 4, 0, 5, 3, "LATENT"),
        lien(9, 5, 0, 6, 0, "IMAGE"),
    ]
    return graphe(nodes, links)


# ─────────────────────────────────────────────────────────────────────────
# Règle 2/3 — widgets → inputs, entrée connectée → [origine, slot]
# ─────────────────────────────────────────────────────────────────────────

def test_graphe_simple_widgets_et_connexions():
    prompt = wtp.workflow_ui_vers_api(graphe_ksampler_liens(), DEFS)

    assert set(prompt) == {"1", "2", "3", "4", "5", "6"}
    assert prompt["1"] == {
        "inputs": {"ckpt_name": "model.safetensors"},
        "class_type": "CheckpointLoaderSimple",
        "_meta": {"title": "Load Checkpoint"},
    }
    assert prompt["4"]["inputs"] == {"width": 512, "height": 512, "batch_size": 1}
    # Entrée connectée : id en CHAÎNE, slot en ENTIER.
    assert prompt["5"]["inputs"]["model"] == ["1", 0]
    assert prompt["5"]["inputs"]["positive"] == ["2", 0]
    assert prompt["5"]["inputs"]["latent_image"] == ["4", 0]
    assert prompt["6"]["inputs"] == {"filename_prefix": "ComfyUI", "images": ["5", 0]}


def test_widget_serialize_false_jamais_emis():
    """Règle 2 : ``options.serialize === false`` ⇒ hors du prompt (mais consommé)."""
    defs = {
        "TestNode": {"widgets": [
            {"name": "garde", "serialize": True},
            {"name": "apercu", "serialize": False},
        ]},
    }
    wf = graphe([noeud(1, "TestNode", widgets=["visible", "cache"])])
    prompt = wtp.workflow_ui_vers_api(wf, defs)
    assert prompt["1"]["inputs"] == {"garde": "visible"}


def test_valeur_tableau_emballee_et_curve():
    """Règle 5 : tableau ⇒ ``{__value__}`` ; widget curve ⇒ ``{__type__: CURVE}``."""
    defs = {
        "TestNode": {"widgets": ["liste", {"name": "courbe", "type": "curve"}]},
    }
    wf = graphe([noeud(1, "TestNode", widgets=[[1, 2, 3], [[0, 0], [1, 1]]])])
    prompt = wtp.workflow_ui_vers_api(wf, defs)
    assert prompt["1"]["inputs"]["liste"] == {"__value__": [1, 2, 3]}
    assert prompt["1"]["inputs"]["courbe"] == {
        "__type__": "CURVE", "__value__": [[0, 0], [1, 1]],
    }


# ─────────────────────────────────────────────────────────────────────────
# Règles 6/7/8 — Reroute, Note, Primitive
# ─────────────────────────────────────────────────────────────────────────

def test_reroute_traverse_et_absent_du_prompt():
    wf = graphe(
        nodes=[
            noeud(1, "CheckpointLoaderSimple", widgets=["m.safetensors"],
                  outputs=[sortie("MODEL", "MODEL", [1])]),
            noeud(2, "Reroute", inputs=[entree("", "*", 1)],
                  outputs=[sortie("", "MODEL", [2])]),
            noeud(3, "KSampler", widgets=[1, "fixed", 20, 8, "euler", "normal", 1],
                  inputs=[entree("model", "MODEL", 2)]),
        ],
        links=[lien(1, 1, 0, 2, 0, "MODEL"), lien(2, 2, 0, 3, 0, "MODEL")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert "2" not in prompt  # Reroute : virtuel, jamais un nœud du prompt
    assert prompt["3"]["inputs"]["model"] == ["1", 0]


def test_note_ignoree():
    """Règle 7 : ``Note`` / ``MarkdownNote`` virtuels — aucun effet, aucune erreur."""
    wf = graphe([
        noeud(1, "Note", widgets=["un commentaire"]),
        noeud(2, "MarkdownNote", widgets=["# titre"]),
        noeud(3, "EmptyLatentImage", widgets=[512, 512, 1]),
    ])
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert set(prompt) == {"3"}


def test_primitive_injecte_sa_valeur():
    """Règle 4/8 : ``PrimitiveNode`` virtuel, sa valeur est INJECTÉE."""
    wf = graphe(
        nodes=[
            noeud(1, "PrimitiveNode", widgets=[768],
                  outputs=[sortie("INT", "INT", [1])]),
            noeud(2, "EmptyLatentImage", widgets=[512, 512, 1],
                  inputs=[entree("width", "INT", 1, widget="width")]),
        ],
        links=[lien(1, 1, 0, 2, 0, "INT")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert "1" not in prompt
    assert prompt["2"]["inputs"] == {"width": 768, "height": 512, "batch_size": 1}


def test_primitive_tableau_enveloppe():
    """Une valeur tableau injectée depuis un Primitive est aussi enveloppée."""
    defs = {"TestNode": {"widgets": ["lot"]}}
    wf = graphe(
        nodes=[
            noeud(1, "PrimitiveNode", widgets=[["a", "b"]],
                  outputs=[sortie("", "*", [1])]),
            noeud(2, "TestNode", widgets=["defaut"],
                  inputs=[entree("lot", "*", 1, widget="lot")]),
        ],
        links=[lien(1, 1, 0, 2, 0, "*")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, defs)
    assert prompt["2"]["inputs"]["lot"] == {"__value__": ["a", "b"]}


# ─────────────────────────────────────────────────────────────────────────
# Règle 9 — control_after_generate (et control_filter_list)
# ─────────────────────────────────────────────────────────────────────────

def test_control_after_generate_exclu_du_prompt():
    wf = graphe([noeud(1, "KSampler", widgets=[7, "randomize", 20, 8, "euler", "normal", 1])])
    inputs = wtp.workflow_ui_vers_api(wf, DEFS)["1"]["inputs"]
    assert "control_after_generate" not in inputs
    assert inputs["seed"] == 7
    assert inputs["steps"] == 20  # PAS décalé par la case du widget de contrôle
    assert inputs["denoise"] == 1


def test_control_after_generate_nomme_pour_un_combo_et_filtre():
    """COMBO à contrôle : ``control_filter_list`` aussi consommé, jamais émis."""
    defs = {
        "TestNode": {"input": {"required": {
            "ckpt": [["a.safetensors", "b.safetensors"], {"control_after_generate": True}],
            "forcee": ["STRING", {"forceInput": True}],
        }}},
    }
    wf = graphe(
        nodes=[noeud(1, "TestNode", widgets=["b.safetensors", "fixed", ""],
                     inputs=[entree("forcee", "STRING", None)])],
    )
    inputs = wtp.workflow_ui_vers_api(wf, defs)["1"]["inputs"]
    assert inputs == {"ckpt": "b.safetensors"}


def test_widget_de_controle_declare_explicitement_jamais_emis():
    """Forme explicite : ``control: True`` suffit, même avec ``serialize`` vrai."""
    defs = {"TestNode": {"widgets": [
        {"name": "seed"},
        {"name": "control_after_generate", "control": True},
        {"name": "steps", "serialize": True},
    ]}}
    wf = graphe([noeud(1, "TestNode", widgets=[11, "randomize", 20])])
    inputs = wtp.workflow_ui_vers_api(wf, defs)["1"]["inputs"]
    assert inputs == {"seed": 11, "steps": 20}


def test_seed_a_toujours_un_controle_meme_sans_option():
    """``useIntWidget`` : un INT ``seed``/``noise_seed`` a TOUJOURS un contrôle."""
    defs = {"TestNode": {"input": {"required": {
        "noise_seed": ["INT", {"default": 0}],
        "valeur": ["INT", {"default": 0}],
    }}}}
    wf = graphe([noeud(1, "TestNode", widgets=[1234, "increment", 9])])
    inputs = wtp.workflow_ui_vers_api(wf, defs)["1"]["inputs"]
    assert inputs == {"noise_seed": 1234, "valeur": 9}


def test_widgets_values_ancien_format_sans_case_de_controle():
    """Workflow antérieur à la frontend 1.16 : la case du contrôle manque."""
    defs = {"TestNode": {"input": {"required": {
        "seed": ["INT", {"default": 0, "control_after_generate": True}],
        "steps": ["INT", {"default": 20}],
    }}}}
    wf = graphe([noeud(1, "TestNode", widgets=[5, 33])])
    inputs = wtp.workflow_ui_vers_api(wf, defs)["1"]["inputs"]
    assert inputs == {"seed": 5, "steps": 33}


# ─────────────────────────────────────────────────────────────────────────
# Règle 1 — mute (NEVER) et bypass (BYPASS)
# ─────────────────────────────────────────────────────────────────────────

def test_noeud_mute_exclu_et_sans_sortie():
    wf = graphe(
        nodes=[
            noeud(1, "EmptyLatentImage", widgets=[512, 512, 1], mode=2,
                  outputs=[sortie("LATENT", "LATENT", [1])]),
            noeud(2, "KSampler", widgets=[1, "fixed", 20, 8, "euler", "normal", 1],
                  inputs=[entree("latent_image", "LATENT", 1)]),
        ],
        links=[lien(1, 1, 0, 2, 0, "LATENT")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert "1" not in prompt
    assert "latent_image" not in prompt["2"]["inputs"]


def test_bypass_exclu_mais_ses_entrees_passent():
    """Règle 1 : un nœud BYPASS n'est pas émis, mais sa sortie résout en amont."""
    wf = graphe(
        nodes=[
            noeud(1, "CheckpointLoaderSimple", widgets=["m.safetensors"],
                  outputs=[sortie("MODEL", "MODEL", [1])]),
            noeud(2, "BypassIntermediaire", mode=4,
                  inputs=[entree("model", "MODEL", 1)],
                  outputs=[sortie("MODEL", "MODEL", [2])]),
            noeud(3, "KSampler", widgets=[1, "fixed", 20, 8, "euler", "normal", 1],
                  inputs=[entree("model", "MODEL", 2)]),
        ],
        links=[lien(1, 1, 0, 2, 0, "MODEL"), lien(2, 2, 0, 3, 0, "MODEL")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert "2" not in prompt
    assert prompt["3"]["inputs"]["model"] == ["1", 0]


def test_bypass_chaine_a_travers_deux_noeuds():
    """Deux BYPASS empilés : la résolution remonte jusqu'à la vraie source."""
    wf = graphe(
        nodes=[
            noeud(1, "CheckpointLoaderSimple", widgets=["m.safetensors"],
                  outputs=[sortie("MODEL", "MODEL", [1])]),
            noeud(2, "B1", mode=4, inputs=[entree("model", "MODEL", 1)],
                  outputs=[sortie("MODEL", "MODEL", [2])]),
            noeud(3, "B2", mode=4, inputs=[entree("model", "MODEL", 2)],
                  outputs=[sortie("MODEL", "MODEL", [3])]),
            noeud(4, "KSampler", widgets=[1, "fixed", 20, 8, "euler", "normal", 1],
                  inputs=[entree("model", "MODEL", 3)]),
        ],
        links=[lien(1, 1, 0, 2, 0, "MODEL"), lien(2, 2, 0, 3, 0, "MODEL"),
               lien(3, 3, 0, 4, 0, "MODEL")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert set(prompt) == {"1", "4"}
    assert prompt["4"]["inputs"]["model"] == ["1", 0]


def test_bypass_sans_entree_compatible_est_omis():
    """``_getBypassSlotIndex`` renvoie -1 : aucune entrée ne peut passer."""
    wf = graphe(
        nodes=[
            noeud(1, "CheckpointLoaderSimple", widgets=["m.safetensors"],
                  outputs=[sortie("MODEL", "MODEL", [1])]),
            noeud(2, "B", mode=4, inputs=[entree("clip", "CLIP", None)],
                  outputs=[sortie("MODEL", "MODEL", [2])]),
            noeud(3, "KSampler", widgets=[1, "fixed", 20, 8, "euler", "normal", 1],
                  inputs=[entree("model", "MODEL", 2)]),
        ],
        links=[lien(1, 1, 0, 2, 0, "MODEL"), lien(2, 2, 0, 3, 0, "MODEL")],
    )
    prompt = wtp.workflow_ui_vers_api(wf, DEFS)
    assert "model" not in prompt["3"]["inputs"]


# ─────────────────────────────────────────────────────────────────────────
# Règle 12 — nœud inconnu (missing node) + ORACLE bidirectionnel
# ─────────────────────────────────────────────────────────────────────────

#: Fixture API RÉELLE du frontend :
#: ``comfyui-frontend-src/browser_tests/assets/nodes/api_workflow_with_missing_nodes.json``
ORACLE_API = {
    "1": {
        "class_type": "KSampler",
        "inputs": {
            "seed": 42,
            "steps": 20,
            "cfg": 8.0,
            "sampler_name": "euler",
            "scheduler": "normal",
            "denoise": 1.0,
        },
        "_meta": {"title": "KSampler"},
    },
    "2": {
        "class_type": "NonExistentCustomNode_XYZ_12345",
        "inputs": {"input1": "test"},
        "_meta": {"title": "Missing Node"},
    },
    "3": {
        "class_type": "EmptyLatentImage",
        "inputs": {"width": 512, "height": 512, "batch_size": 1},
        "_meta": {"title": "Empty Latent Image"},
    },
}


def test_oracle_bidirectionnel_workflow_ui_vers_prompt_api():
    """Le prompt produit doit ÉGALER la fixture API réelle du frontend.

    Oracle : le seul couple disponible dans l'écosystème est ici reconstitué —
    le graphe UI est écrit à la main pour correspondre à la fixture API
    existante (le pack ne contient aucune paire UI+prompt). Il verrouille les
    règles 2, 9, 12 et le ``_meta.title`` du frontend
    (``configure()`` : ``title || constructor.title``).
    """
    wf = graphe([
        # Le type « missing » n'est pas installé : ses noms de widgets viennent
        # du seul canal disponible hors /object_info (node["widget_names"]).
        noeud(2, "NonExistentCustomNode_XYZ_12345", widgets=["test"],
              title="Missing Node", widget_names=["input1"]),
        noeud(1, "KSampler", widgets=[42, "fixed", 20, 8.0, "euler", "normal", 1.0]),
        noeud(3, "EmptyLatentImage", widgets=[512, 512, 1]),
    ])
    assert wtp.workflow_ui_vers_api(wf, DEFS) == ORACLE_API


def test_noeud_inconnu_sans_definition_leve_une_erreur_lisible():
    """Un type inconnu AVEC des valeurs de widgets ne doit pas être deviné."""
    wf = graphe([noeud(1, "TypeAbsentDuServeur", widgets=["x", "y"])])
    with pytest.raises(wtp.DefinitionNoeudManquante) as exc:
        wtp.workflow_ui_vers_api(wf)
    message = str(exc.value)
    assert "TypeAbsentDuServeur" in message and "node_defs" in message


# ─────────────────────────────────────────────────────────────────────────
# Variantes de ``links``
# ─────────────────────────────────────────────────────────────────────────

def test_variantes_de_links_donnent_le_meme_prompt():
    comme_tableaux = graphe_ksampler_liens()

    comme_objets = copy.deepcopy(comme_tableaux)
    comme_objets["links"] = [
        {"id": l[0], "origin_id": l[1], "origin_slot": l[2],
         "target_id": l[3], "target_slot": l[4], "type": l[5]}
        for l in comme_tableaux["links"]
    ]

    comme_dict = copy.deepcopy(comme_tableaux)
    # → objet indexé dont chaque valeur est un TABLEAU (ancien format).
    comme_dict["links"] = {
        str(l[0]): [l[0], l[1], l[2], l[3], l[4], l[5]]
        for l in comme_tableaux["links"]
    }

    reference = wtp.workflow_ui_vers_api(comme_tableaux, DEFS)
    assert wtp.workflow_ui_vers_api(comme_objets, DEFS) == reference
    assert wtp.workflow_ui_vers_api(comme_dict, DEFS) == reference


def test_liens_dict_avec_objets_valeurs():
    """``links`` = dict indexé dont les valeurs sont des OBJETS."""
    base = graphe_ksampler_liens()
    variante = copy.deepcopy(base)
    variante["links"] = {
        str(l[0]): {"origin_id": l[1], "origin_slot": l[2],
                    "target_id": l[3], "target_slot": l[4], "type": l[5]}
        for l in base["links"]
    }
    assert wtp.workflow_ui_vers_api(variante, DEFS) == wtp.workflow_ui_vers_api(base, DEFS)


# ─────────────────────────────────────────────────────────────────────────
# Graphe invalide ⇒ exception nommée et lisible
# ─────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("workflow", [None, {}, {"nodes": []}, {"nodes": "x"}])
def test_graphe_invalide_leve_graphe_invalide(workflow):
    with pytest.raises(wtp.GrapheInvalide):
        wtp.workflow_ui_vers_api(workflow, DEFS)


def test_lien_vers_noeud_absent_leve_une_erreur_lisible():
    wf = graphe(
        nodes=[noeud(2, "EmptyLatentImage", widgets=[512, 512, 1],
                     inputs=[entree("width", "INT", 1)])],
        links=[lien(1, 99, 0, 2, 0, "INT")],
    )
    with pytest.raises(wtp.GrapheInvalide) as exc:
        wtp.workflow_ui_vers_api(wf, DEFS)
    assert "99" in str(exc.value)


def test_lien_inexistant_leve_une_erreur_lisible():
    wf = graphe(
        nodes=[noeud(2, "EmptyLatentImage", widgets=[512, 512, 1],
                     inputs=[entree("width", "INT", 1)])],
        links=[],
    )
    with pytest.raises(wtp.GrapheInvalide) as exc:
        wtp.workflow_ui_vers_api(wf, DEFS)
    assert "introuvable" in str(exc.value)


def test_workflow_sans_noeud_executable_leve_une_erreur():
    """Jamais un dict vide silencieux : on lève une erreur explicite."""
    wf = graphe([noeud(1, "Note", widgets=["rien"], mode=0)])
    with pytest.raises(wtp.GrapheInvalide) as exc:
        wtp.workflow_ui_vers_api(wf, DEFS)
    assert "VIDE" in str(exc.value)


def test_widgets_values_incoherents_levent_une_erreur():
    defs = {"TestNode": {"widgets": ["a", "b", "c"]}}
    wf = graphe([noeud(1, "TestNode", widgets=["seule"])])
    with pytest.raises(wtp.IncoherenceWidgets):
        wtp.workflow_ui_vers_api(wf, defs)


def test_set_get_virtuels_refuses():
    wf = graphe([
        noeud(1, "SetNode", inputs=[entree("", "*", None)]),
        noeud(2, "EmptyLatentImage", widgets=[512, 512, 1],
              inputs=[entree("width", "INT", None)]),
    ])
    wf["nodes"][1]["inputs"][0]["link"] = 1
    wf["links"] = [lien(1, 1, 0, 2, 0, "*")]
    with pytest.raises(wtp.NoeudVirtuelNonSupporte):
        wtp.workflow_ui_vers_api(wf, DEFS)


# ─────────────────────────────────────────────────────────────────────────
# Règle 11 — subgraphs : ids composites + aplatissement
# ─────────────────────────────────────────────────────────────────────────

ID_SG = "aa999999-8888-4777-a666-555555555555"


def graphe_avec_subgraph():
    """Une instance de subgraph dont la sortie alimente SaveImage."""
    definition = {
        "id": ID_SG,
        "name": "Mon subgraph",
        "inputNode": {"id": -10},
        "outputNode": {"id": -20},
        "inputs": [],
        "outputs": [{"name": "IMAGE", "type": "IMAGE"}],
        "nodes": [
            noeud(5, "TestInvert", inputs=[], outputs=[sortie("IMAGE", "IMAGE", [1])]),
        ],
        "links": [{"id": 1, "origin_id": 5, "origin_slot": 0,
                   "target_id": -20, "target_slot": 0, "type": "IMAGE"}],
    }
    wf = graphe(
        nodes=[
            noeud(1, ID_SG, widgets=[],
                  outputs=[sortie("IMAGE", "IMAGE", [7])]),
            noeud(2, "SaveImage", widgets=["ComfyUI"],
                  inputs=[entree("images", "IMAGE", 7)]),
        ],
        links=[lien(7, 1, 0, 2, 0, "IMAGE")],
        definitions={"subgraphs": [definition]},
    )
    return wf


def test_subgraph_aplati_en_ids_composites():
    defs = dict(DEFS)
    defs["TestInvert"] = {"widgets": []}
    prompt = wtp.workflow_ui_vers_api(graphe_avec_subgraph(), defs)
    assert set(prompt) == {"1:5", "2"}
    assert prompt["1:5"]["class_type"] == "TestInvert"
    # La sortie de l'instance résout vers le nœud INTERNE (id composite).
    assert prompt["2"]["inputs"]["images"] == ["1:5", 0]


def test_subgraph_entree_frontiere_resolue_vers_l_hote():
    """Une entrée interne alimentée par l'hôte remonte l'instance puis le lien."""
    definition = {
        "id": ID_SG,
        "name": "SG",
        "inputNode": {"id": -10},
        "outputNode": {"id": -20},
        "inputs": [{"name": "MODEL", "type": "MODEL"}],
        "outputs": [],
        "nodes": [
            noeud(5, "TestLoad", widgets=[],  # consomme l'entrée frontière slot 0
                  inputs=[entree("model", "MODEL", 1)],
                  outputs=[sortie("MODEL", "MODEL", [2])]),
            noeud(6, "TestUse", widgets=[], inputs=[entree("model", "MODEL", 2)],
                  outputs=[]),
        ],
        "links": [
            {"id": 1, "origin_id": -10, "origin_slot": 0,
             "target_id": 5, "target_slot": 0, "type": "MODEL"},
            {"id": 2, "origin_id": 5, "origin_slot": 0,
             "target_id": 6, "target_slot": 0, "type": "MODEL"},
        ],
    }
    wf = graphe(
        nodes=[
            noeud(1, "CheckpointLoaderSimple", widgets=["m.safetensors"],
                  outputs=[sortie("MODEL", "MODEL", [3])]),
            noeud(2, ID_SG, widgets=[], inputs=[entree("MODEL", "MODEL", 3)],
                  outputs=[]),
        ],
        links=[lien(3, 1, 0, 2, 0, "MODEL")],
        definitions={"subgraphs": [definition]},
    )
    defs = dict(DEFS)
    defs["TestLoad"] = {"widgets": []}
    defs["TestUse"] = {"widgets": []}
    prompt = wtp.workflow_ui_vers_api(wf, defs)
    assert set(prompt) == {"1", "2:5", "2:6"}
    assert prompt["2:5"]["inputs"]["model"] == ["1", 0]
    assert prompt["2:6"]["inputs"]["model"] == ["2:5", 0]


def test_subgraph_invalide_leve_une_erreur_lisible():
    wf = graphe_avec_subgraph()
    # La sortie du subgraph vient d'un nœud qui n'existe pas (id 42).
    wf["definitions"]["subgraphs"][0]["links"][0]["origin_id"] = 42
    defs = dict(DEFS)
    defs["TestInvert"] = {"widgets": []}
    with pytest.raises(wtp.SubgrapheInvalide) as exc:
        wtp.workflow_ui_vers_api(wf, defs)
    assert "42" in str(exc.value)


# ─────────────────────────────────────────────────────────────────────────
# Règle 13 — purge des entrées orphelines
# ─────────────────────────────────────────────────────────────────────────

def test_purge_des_entrees_pointant_vers_un_noeud_absent_du_prompt():
    """Test en boîte blanche : une connexion vers un nœud non émis est purgée.

    La résolution ne produit jamais un tel id (elle renvoie ``None``), la purge
    est donc DÉFENSIVE — comme dans le frontend (``executionUtil.ts:149-158``),
    où elle couvre les DTO écartés par l'aplatissement des subgraphs.
    """
    convertisseur = wtp._Convertisseur(graphe_ksampler_liens(), DEFS)
    original = convertisseur._noeud_api

    def avec_fantome(contexte, node):
        noeud_api = original(contexte, node)
        noeud_api["inputs"]["fantome"] = ["999", 0]
        return noeud_api

    convertisseur._noeud_api = avec_fantome
    prompt = convertisseur.convertir()
    assert "fantome" not in prompt["5"]["inputs"]
    assert prompt["5"]["inputs"]["model"] == ["1", 0]


# ─────────────────────────────────────────────────────────────────────────
# Divers : pas de mutation, helpers publics
# ─────────────────────────────────────────────────────────────────────────

def test_workflow_non_mute():
    wf = graphe_ksampler_liens()
    avant = copy.deepcopy(wf)
    wtp.workflow_ui_vers_api(wf, DEFS)
    assert wf == avant


def test_definitions_depuis_object_info():
    object_info = {
        "KSampler": {
            "name": "KSampler",
            "display_name": "KSampler",
            "input": {"required": {"seed": ["INT", {"control_after_generate": True}],
                                   "model": ["MODEL"]}},
        },
        "PasUnDict": 42,
    }
    defs = wtp.definitions_depuis_object_info(object_info)
    assert set(defs) == {"KSampler"}
    assert defs["KSampler"]["display_name"] == "KSampler"
    wf = graphe([noeud(1, "KSampler", widgets=[3, "fixed"])])
    assert wtp.workflow_ui_vers_api(wf, defs)["1"]["inputs"] == {"seed": 3}


def test_widgets_values_sous_forme_de_dict():
    """Certains nodes maison sérialisent un dict nommé : noms explicites."""
    wf = graphe([noeud(1, "NodeMaison", widgets_values={"force": 0.7, "mode": "rapide"})])
    prompt = wtp.workflow_ui_vers_api(wf)
    assert prompt["1"]["inputs"] == {"force": 0.7, "mode": "rapide"}

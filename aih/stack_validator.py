# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""stack_validator.py — validateur de PILE de modèles (Phase C).

Le vrai correctif produit : Blobby se trompait de VAE / de text encoder. Ce
module compare ce que le graphe RÉELLEMENT câblé demande avec ce que la base de
connaissance sait des fichiers sélectionnés.

Ce qui n'est PAS fait ici (volontairement) : rejouer le contrôle
``value_not_in_list`` de ComfyUI (un fichier absent de la liste des combos est
déjà signalé par ComfyUI, mieux que nous). Un modèle absent de la base de
connaissance n'est donc PAS une erreur : il est rendu à part dans
``unverified`` (« pas encore analysé »), ce qui est une information différente.

Règles, par ordre de priorité :

  1. ``CheckpointLoaderSimple`` + ``VAELoader`` — canaux latents / famille ;
  2. ``CheckpointLoaderSimple`` + ``CLIPLoader``/``DualCLIPLoader`` — famille TE ;
  3. ``UNETLoader`` + ``VAELoader`` — canaux latents compatibles ;
  4. ``VAELoader`` sur un ``vae_approx`` ⇒ AVERTISSEMENT (rendu dégradé) ;
  5. checkpoint à VAE EMBARQUÉE (``first_stage_model.``) + VAE externe ⇒ INFO
     (l'externe écrase l'embarquée — ce n'est pas une erreur).

Garde-fou anti-faux-positif : si l'une des deux familles est ``unknown``, AUCUNE
conclusion n'est tirée — ``severity='info'``, ``code='unknown_family'``. Et si
le graphe fournit ses liens, seuls les nœuds du MÊME composant connexe sont
comparés (deux branches indépendantes du même workflow ne se contredisent
pas).
"""

try:  # import relatif (package aih)
    from . import model_knowledge as mk
except ImportError:  # chargé à plat (tests par chemin)
    import model_knowledge as mk

#: Entrées de modèle par type de nœud : (nom de l'entrée, catégories attendues).
MODEL_INPUTS = {
    "CheckpointLoaderSimple": (("ckpt_name", ("checkpoints",)),),
    "UNETLoader": (("unet_name", ("diffusion_models", "unet")),),
    "VAELoader": (("vae_name", ("vae", "vae_approx")),),
    "CLIPLoader": (("clip_name", ("text_encoders", "clip")),),
    "DualCLIPLoader": (
        ("clip_name1", ("text_encoders", "clip")),
        ("clip_name2", ("text_encoders", "clip")),
    ),
}

#: Repli quand le nœud n'expose pas de widgets nommés (``widgets_values``).
WIDGET_INDEX = {
    "CheckpointLoaderSimple": {"ckpt_name": 0},
    "UNETLoader": {"unet_name": 0},
    "VAELoader": {"vae_name": 0},
    "CLIPLoader": {"clip_name": 0},
    "DualCLIPLoader": {"clip_name1": 0, "clip_name2": 1},
}

SEVERITY_RANK = {"error": 0, "warning": 1, "info": 2}

#: Plafond d'issues rendues (borne le coût en tokens de l'outil Blobby).
MAX_ISSUES = 50


# ─── Normalisation du graphe ───────────────────────────────────────────────

def _widgets_of(node):
    """Valeurs de widgets d'un nœud, quelles que soient les formes rencontrées."""
    for key in ("widgets", "inputs"):
        value = node.get(key)
        if isinstance(value, dict) and value:
            out = {}
            for name, raw in value.items():
                if isinstance(raw, dict):
                    out[name] = raw.get("value")
                else:
                    out[name] = raw
            return out
    values = node.get("widgets_values")
    if isinstance(values, list):
        indexes = WIDGET_INDEX.get(str(node.get("type") or ""), {})
        return {
            name: (values[index] if index < len(values) else None)
            for name, index in indexes.items()
        }
    return {}


def _normalize_nodes(graph):
    """Liste de nœuds normalisés ``{id, type, widgets}`` depuis un graphe."""
    if isinstance(graph, dict):
        nodes = graph.get("nodes")
    else:
        nodes = getattr(graph, "nodes", None)
    if not isinstance(nodes, list):
        return []
    out = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        node_type = str(node.get("type") or "").strip()
        if not node_type:
            continue
        out.append({
            "id": node.get("id"),
            "type": node_type,
            "widgets": _widgets_of(node),
        })
    return out


def _normalize_links(graph):
    """Liens ``[(from_id, to_id)]`` si le graphe les expose, sinon ``[]``."""
    if not isinstance(graph, dict):
        return []
    raw = graph.get("links")
    pairs = []
    if isinstance(raw, dict):
        raw = list(raw.values())
    if not isinstance(raw, list):
        return []
    for link in raw:
        if isinstance(link, dict):
            origin = link.get("origin_id", link.get("from"))
            target = link.get("target_id", link.get("to"))
        elif isinstance(link, (list, tuple)) and len(link) >= 4:
            origin, target = link[0], link[2]
        else:
            continue
        if origin is None or target is None:
            continue
        pairs.append((origin, target))
    return pairs


def _components(node_ids, links):
    """Composant connexe de chaque nœud (union-find minimal)."""
    parent = {nid: nid for nid in node_ids}

    def find(nid):
        root = nid
        while parent.get(root, root) != root:
            root = parent[root]
        while parent.get(nid, nid) != root:  # path halving
            parent[nid], nid = root, parent[nid]
        return root

    for origin, target in links:
        if origin not in parent or target not in parent:
            continue
        root_a, root_b = find(origin), find(target)
        if root_a != root_b:
            parent[root_b] = root_a
    return {nid: find(nid) for nid in node_ids}


def _same_component(map_a, id_a, map_b, id_b):
    if not map_a or not map_b:
        return True
    return map_a.get(id_a, ("solo", id_a)) == map_b.get(id_b, ("solo", id_b))


# ─── Résolution des modèles ─────────────────────────────────────────────────

def _family_of(row):
    family = (row or {}).get("base_family")
    return family if family not in (None, "", "unknown") else None


def _role_of(row):
    return (row or {}).get("stack_role") or ""


def _channels_of(row):
    try:
        channels = (row or {}).get("latent_channels")
        return int(channels) if channels else None
    except (TypeError, ValueError):
        return None


# ─── Issues ────────────────────────────────────────────────────────────────

def _issue(severity, code, node_id, message, expected, actual):
    return {
        "severity": severity,
        "code": code,
        "node_id": node_id,
        "message": message,
        "expected": expected,
        "actual": actual,
    }


def _unknown_issue(node_id, label, model_name, expected, detail=None):
    return _issue(
        "info", "unknown_family", node_id,
        "%s : famille inconnue, aucune conclusion (%s)." % (label, model_name),
        expected,
        detail or ("inconnue (%s)" % model_name),
    )


def check_vae_against_model(model_node, model_row, vae_node, vae_row):
    """Compare un producteur latent (checkpoint/UNET) à une VAE externe."""
    model_family = _family_of(model_row)
    vae_family = _family_of(vae_row)
    vae_channels = _channels_of(vae_row)
    expected_channels = mk.FAMILY_LATENT_CHANNELS.get(model_family) if model_family else None
    vae_name = str(vae_node["widgets"].get("vae_name") or vae_node.get("type"))

    if model_family is None or (vae_family is None and vae_channels is None):
        return _unknown_issue(
            model_node["id"], "VAE", vae_name,
            "famille du modèle et de la VAE",
            detail="%s → %s" % (
                (model_row or {}).get("base_family") or "inconnue",
                (vae_row or {}).get("base_family") or "inconnue",
            ),
        )

    if expected_channels and vae_channels and expected_channels != vae_channels:
        return _issue(
            "error", "latent_channels_mismatch", vae_node["id"],
            "VAE incompatible avec le modèle : %d canaux latents attendus, "
            "%d fournis." % (expected_channels, vae_channels),
            "%d canaux (%s)" % (expected_channels, model_family),
            "%d canaux (%s)" % (vae_channels, vae_name),
        )

    if vae_family is not None and vae_family != model_family:
        group_model = mk.vae_compat_group(model_family)
        group_vae = mk.vae_compat_group(vae_family)
        if group_model == group_vae and group_model is not None:
            return None
        if group_model is None or group_vae is None:
            # Famille connue mais espace latent non modélisé : on ne tranche pas.
            return _unknown_issue(
                model_node["id"], "VAE", vae_name,
                "espace latent non modélisé pour %s" % model_family,
            )
        return _issue(
            "warning", "vae_family_mismatch", vae_node["id"],
            "VAE d'une autre famille que le modèle : le rendu sera faux.",
            "VAE de la famille %s" % model_family,
            "%s (%s)" % (vae_family, vae_name),
        )

    if vae_channels == 4 and vae_family is None and model_family in ("sd15", "sdxl"):
        # 4 canaux ne distingue PAS SD1.5 de SDXL : on le dit, sans conclure.
        return _issue(
            "info", "latent_channels_ambiguous", vae_node["id"],
            "4 canaux latents : SD1.5 et SDXL sont indiscernables, vérifie le nom.",
            "VAE %s" % model_family,
            "4 canaux (%s)" % vae_name,
        )

    return None


def check_te_against_model(model_node, model_row, te_node, te_row, te_input):
    """Compare un text encoder chargé à la famille du modèle."""
    model_family = _family_of(model_row)
    te_family = _family_of(te_row)
    te_name = str(te_node["widgets"].get(te_input) or te_node.get("type"))
    if model_family is None or te_family is None:
        return _unknown_issue(
            model_node["id"], "text encoder", te_name,
            "famille du modèle et du text encoder",
        )
    profile = mk.FAMILY_PROFILE.get(model_family) or {}
    expected = profile.get("te")
    if not expected:
        # Famille connue mais aucune règle TE mesurée : aucune assertion.
        return None
    allowed = {part.strip() for part in expected.split("+") if part.strip()}
    if te_family in allowed:
        return None
    return _issue(
        "warning", "te_family_mismatch", te_node["id"],
        "Text encoder d'une autre famille que le modèle : la génération échouera.",
        "%s (%s)" % (expected, model_family),
        "%s (%s)" % (te_family, te_name),
    )


# ─── Entrée publique ────────────────────────────────────────────────────────

def validate_stack(graph, lookup=None, max_issues=MAX_ISSUES):
    """Valide la PILE de modèles d'un graphe.

    Args:
        graph: graphe sérialisé (``{nodes: [...], links?: [...]}``) ou objet
            avec un attribut ``nodes``. Chaque nœud peut porter ses valeurs en
            ``widgets`` (dict), ``inputs`` (dict) ou ``widgets_values`` (liste).
        lookup: ``callable(name, categories) -> row | None``. Défaut : lecture de
            la table ``models`` (une connexion SQLite par appel, fermée).
        max_issues: plafond d'issues rendues.

    Returns:
        dict: ``{ok, issues, truncated, unverified, checked}`` — ``ok`` est faux
        seulement s'il existe au moins une ``error``.
    """
    nodes = _normalize_nodes(graph)
    if not nodes:
        return {"ok": True, "issues": [], "truncated": 0, "unverified": [],
                "checked": 0}
    links = _normalize_links(graph)
    components = _components([n["id"] for n in nodes], links) if links else {}
    owner = _Lookup(lookup) if lookup is not None else _default_lookup()
    try:
        return _validate(nodes, components, owner, max_issues)
    finally:
        if isinstance(owner, _DatabaseLookup):
            owner.close()


def _validate(nodes, components, owner, max_issues):
    """Cœur de :func:`validate_stack` (résolveur déjà construit)."""
    model_nodes = []
    vae_nodes = []
    te_nodes = []
    unverified = []
    for node in nodes:
        spec = MODEL_INPUTS.get(node["type"])
        if not spec:
            continue
        for input_name, categories in spec:
            name = node["widgets"].get(input_name)
            if not name:
                continue
            row = owner.resolve(str(name), categories)
            if row is None:
                unverified.append({
                    "node_id": node["id"], "node_type": node["type"],
                    "input": input_name, "name": str(name),
                })
                continue
            entry = {"node": node, "row": row, "input": input_name}
            if node["type"] in ("CheckpointLoaderSimple", "UNETLoader"):
                model_nodes.append(entry)
            elif node["type"] == "VAELoader":
                vae_nodes.append(entry)
            else:
                te_nodes.append(entry)

    issues = []
    checked = 0
    # Une VAE de PRÉVISUALISATION n'est jamais comparée comme une VAE de rendu :
    # elle ne « remplace » rien et ses canaux ne veulent pas dire la même chose.
    render_vaes = [v for v in vae_nodes if _role_of(v["row"]) != mk.ROLE_VAE_APPROX]

    # Règle 4 : une VAE de PRÉVISUALISATION n'est jamais une VAE de rendu.
    for vae in vae_nodes:
        if _role_of(vae["row"]) != mk.ROLE_VAE_APPROX:
            continue
        name = str(vae["node"]["widgets"].get("vae_name"))
        issues.append(_issue(
            "warning", "vae_approx_selected", vae["node"]["id"],
            "VAE de prévisualisation sélectionnée : rendu dégradé garanti.",
            "VAE de rendu (100 Mo ou plus, hors taesd)",
            "prévisualisation (%s)" % name,
        ))

    # Règle 5 : VAE embarquée dans le checkpoint + VAE externe.
    for model in model_nodes:
        if not (model["row"] or {}).get("stack_role"):
            continue
        if not _has_embedded_vae(model["row"]):
            continue
        for vae in render_vaes:
            if not _same_component(components, model["node"]["id"],
                                   components, vae["node"]["id"]):
                continue
            issues.append(_issue(
                "info", "external_vae_overrides", vae["node"]["id"],
                "Le checkpoint embarque déjà une VAE : la VAE externe l'écrasera.",
                "VAE embarquée du checkpoint",
                "VAE externe (%s)" % vae["node"]["widgets"].get("vae_name"),
            ))

    # Règles 1 et 3 : canaux latents/famille entre producteur latent et VAE.
    for model in model_nodes:
        for vae in render_vaes:
            checked += 1
            if not _same_component(components, model["node"]["id"],
                                   components, vae["node"]["id"]):
                continue
            issue = check_vae_against_model(
                model["node"], model["row"], vae["node"], vae["row"]
            )
            if issue is not None:
                issues.append(issue)

    # Règle 2 : text encoder vs modèle.
    for model in model_nodes:
        for te in te_nodes:
            checked += 1
            if not _same_component(components, model["node"]["id"],
                                   components, te["node"]["id"]):
                continue
            issue = check_te_against_model(
                model["node"], model["row"], te["node"], te["row"], te["input"]
            )
            if issue is not None:
                issues.append(issue)

    issues = _dedupe(issues)
    issues.sort(key=lambda i: (
        SEVERITY_RANK.get(i["severity"], 9),
        str(i.get("node_id")),
        i.get("code", ""),
    ))
    truncated = 0
    if max_issues is not None and len(issues) > max_issues:
        truncated = len(issues) - max_issues
        issues = issues[:max_issues]
    ok = not any(issue["severity"] == "error" for issue in issues)
    return {
        "ok": ok,
        "issues": issues,
        "truncated": truncated,
        "unverified": unverified,
        "checked": checked,
    }


def _has_embedded_vae(row):
    """Vrai si la ligne de connaissance signale une VAE EMBARQUÉE.

    L'information vient d'un marqueur de tenseur (``first_stage_model.``) : elle
    est portée par la colonne dédiée ``has_embedded_vae`` (voir
    ``model_knowledge.MODEL_KNOWLEDGE_COLUMNS``).
    """
    return bool((row or {}).get("has_embedded_vae"))


def _dedupe(issues):
    seen = set()
    out = []
    for issue in issues:
        key = (issue["severity"], issue["code"], issue["node_id"],
               issue["message"])
        if key in seen:
            continue
        seen.add(key)
        out.append(issue)
    return out


# ─── Résolution par défaut (base de connaissance) ───────────────────────────

class _Lookup:
    """Petit cache autour d'un ``lookup`` injecté (tests, appelants)."""

    def __init__(self, function):
        self._function = function
        self._cache = {}

    def resolve(self, name, categories):
        key = (name, tuple(categories))
        if key in self._cache:
            return self._cache[key]
        try:
            row = self._function(name, categories)
        except Exception:
            row = None
        self._cache[key] = row
        return row


class _DatabaseLookup(_Lookup):
    """Résolution par la table ``models`` (connexion ouverte par appel)."""

    def __init__(self):
        self._connection = None
        _Lookup.__init__(self, self._query)

    def _query(self, name, categories):
        # Le widget ne porte PAS la catégorie : la correspondance par nom fait
        # foi, ``categories`` ne sert qu'à documenter l'attente de l'appelant.
        if self._connection is None:
            import sqlite3
            import holaf_database
            self._connection = sqlite3.connect(holaf_database.DB_PATH, timeout=30)
        return mk.lookup_model_row(self._connection, name)

    def close(self):
        if self._connection is not None:
            try:
                self._connection.close()
            except Exception:
                pass
            self._connection = None


def _default_lookup():
    return _DatabaseLookup()

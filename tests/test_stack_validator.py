"""Validateur de PILE de modèles (``aih/stack_validator.py``) — Phase C.

Verrouille les cinq règles, la GARDE anti-faux-positif (famille inconnue ⇒
``info`` / ``unknown_family``, jamais une erreur), l'absence de doublon avec le
contrôle ``value_not_in_list`` de ComfyUI, et le message court en français avec
``expected`` / ``actual``.

Aucun modèle réel n'est nécessaire : le ``lookup`` est injecté (table en
mémoire construite à partir des décisions de ``aih/model_knowledge.py``).
"""

import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = PACKAGE_DIR / "tests"
for _path in (str(PACKAGE_DIR), str(TESTS_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from aih import model_knowledge as mk  # noqa: E402
from aih import stack_validator as sv  # noqa: E402

#: Base de connaissance minimale d'un utilisateur réel (décisions mesurées).
ROWS = {
    "sd_xl_base_1.0.safetensors": {
        "name": "sd_xl_base_1.0.safetensors", "type": "checkpoints",
        "stack_role": "checkpoint", "base_family": "sdxl", "latent_channels": 4,
        "has_embedded_vae": True,
    },
    "flux1-dev.safetensors": {
        "name": "flux1-dev.safetensors", "type": "diffusion_models",
        "stack_role": "diffusion_model", "base_family": "flux",
        "latent_channels": 16, "has_embedded_vae": False,
    },
    "ae.safetensors": {
        "name": "ae.safetensors", "type": "vae", "stack_role": "vae",
        "base_family": "flux", "latent_channels": 16,
    },
    "sdxl_vae.safetensors": {
        "name": "sdxl_vae.safetensors", "type": "vae", "stack_role": "vae",
        "base_family": "sdxl", "latent_channels": 4,
    },
    "inconnu-vae.safetensors": {
        "name": "inconnu-vae.safetensors", "type": "vae", "stack_role": "vae",
        "base_family": "unknown", "latent_channels": None,
    },
    "ambigu4.safetensors": {
        "name": "ambigu4.safetensors", "type": "vae", "stack_role": "vae",
        "base_family": None, "latent_channels": 4,
    },
    "taesd_decoder.safetensors": {
        "name": "taesd_decoder.safetensors", "type": "vae",
        "stack_role": "vae_approx", "base_family": "unknown", "latent_channels": 4,
    },
    "t5xxl_fp16.safetensors": {
        "name": "t5xxl_fp16.safetensors", "type": "text_encoders",
        "stack_role": "text_encoder", "base_family": "t5",
    },
    "clip_l.safetensors": {
        "name": "clip_l.safetensors", "type": "text_encoders",
        "stack_role": "text_encoder", "base_family": "clip_l",
    },
    "clip_g.safetensors": {
        "name": "clip_g.safetensors", "type": "text_encoders",
        "stack_role": "text_encoder", "base_family": "clip_g",
    },
    "famille-inconnue.safetensors": {
        "name": "famille-inconnue.safetensors", "type": "checkpoints",
        "stack_role": "checkpoint", "base_family": "unknown", "latent_channels": None,
    },
}


def lookup(name, _categories=None):
    return ROWS.get(name)


def _codes(result):
    return [issue["code"] for issue in result["issues"]]


def _graph(*nodes, links=None):
    graph = {"nodes": list(nodes)}
    if links is not None:
        graph["links"] = links
    return graph


def _ckpt(node_id, name):
    return {"id": node_id, "type": "CheckpointLoaderSimple", "widgets": {"ckpt_name": name}}


def _vae(node_id, name):
    return {"id": node_id, "type": "VAELoader", "widgets": {"vae_name": name}}


def _unet(node_id, name):
    return {"id": node_id, "type": "UNETLoader", "widgets": {"unet_name": name}}


def _te(node_id, name, kind="CLIPLoader"):
    key = "clip_name" if kind == "CLIPLoader" else "clip_name1"
    return {"id": node_id, "type": kind, "widgets": {key: name}}


# ── Règle 1 : checkpoint contre VAE externe ────────────────────────────────


def test_sdxl_checkpoint_with_flux_vae_is_an_error():
    """La faute de Blobby : checkpoint SDXL + VAE 16 canaux ⇒ ERREUR."""
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "ae.safetensors")), lookup=lookup)
    assert result["ok"] is False
    issue = result["issues"][0]
    assert issue["code"] == "latent_channels_mismatch"
    assert issue["severity"] == "error"
    assert issue["node_id"] == 2
    assert issue["expected"] == "4 canaux (sdxl)"
    assert issue["actual"] == "16 canaux (ae.safetensors)"
    assert "VAE incompatible" in issue["message"]


def test_flux_model_with_sdxl_vae_is_an_error():
    """Flux + ``sdxl_vae`` : autre exemple imposé, même refus."""
    result = sv.validate_stack(_graph(_ckpt(1, "flux1-dev.safetensors"),
                                      _vae(2, "sdxl_vae.safetensors")), lookup=lookup)
    assert result["ok"] is False
    assert _codes(result) == ["latent_channels_mismatch"]
    issue = result["issues"][0]
    assert issue["expected"] == "16 canaux (flux)"
    assert issue["actual"] == "4 canaux (sdxl_vae.safetensors)"


def test_same_channels_different_family_is_flagged():
    """4 canaux des DEUX côtés (SD1.5 vs SDXL) : la FAMILLE doit trancher.

    M3 : un validateur qui ne regarde que les canaux latents laisse passer une
    VAE SDXL sur un checkpoint SD1.5 — rendu faux, aucune alerte.
    """
    rows = dict(ROWS)
    rows["sd15-pruned.safetensors"] = {
        "name": "sd15-pruned.safetensors", "type": "checkpoints",
        "stack_role": "checkpoint", "base_family": "sd15", "latent_channels": 4,
        "has_embedded_vae": False,
    }
    result = sv.validate_stack(
        _graph(_ckpt(1, "sd15-pruned.safetensors"), _vae(2, "sdxl_vae.safetensors")),
        lookup=lambda name, cats=None: rows.get(name),
    )
    assert result["ok"] is True          # un AVERTISSEMENT, pas une erreur
    issue = result["issues"][0]
    assert issue["code"] == "vae_family_mismatch"
    assert issue["severity"] == "warning"
    assert issue["expected"] == "VAE de la famille sd15"
    assert issue["actual"] == "sdxl (sdxl_vae.safetensors)"


def test_matching_vae_is_silent():
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "sdxl_vae.safetensors")), lookup=lookup)
    assert result["ok"] is True
    # La VAE embarquée du checkpoint + VAE externe ⇒ INFO (pas une erreur).
    assert _codes(result) == ["external_vae_overrides"]
    assert result["issues"][0]["severity"] == "info"


# ── Règle 2 : text encoder contre modèle ────────────────────────────────────


def test_te_mismatch_is_a_warning_with_expected_and_actual():
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _te(2, "t5xxl_fp16.safetensors")), lookup=lookup)
    codes = _codes(result)
    assert codes == ["te_family_mismatch"]
    issue = result["issues"][0]
    assert issue["severity"] == "warning"
    assert issue["expected"] == "clip_l+clip_g (sdxl)"
    assert issue["actual"] == "t5 (t5xxl_fp16.safetensors)"


def test_dual_clip_loader_matching_both_names():
    graph = _graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                   {"id": 2, "type": "DualCLIPLoader",
                    "widgets": {"clip_name1": "clip_l.safetensors",
                                "clip_name2": "clip_g.safetensors"}})
    assert _codes(sv.validate_stack(graph, lookup=lookup)) == ["external_vae_overrides"][:0]
    # Les deux familles sont dans le profil sdxl : aucune alerte TE.
    graph2 = _graph({"id": 2, "type": "DualCLIPLoader",
                     "widgets": {"clip_name1": "clip_l.safetensors",
                                 "clip_name2": "clip_g.safetensors"}},
                    _ckpt(1, "sd_xl_base_1.0.safetensors"))
    codes = _codes(sv.validate_stack(graph2, lookup=lookup))
    assert "te_family_mismatch" not in codes


# ── Règle 3 : UNETLoader contre VAE (canaux latents) ──────────────────────


def test_unet_against_vae_channels():
    ok_result = sv.validate_stack(_graph(_unet(1, "flux1-dev.safetensors"),
                                          _vae(2, "ae.safetensors")), lookup=lookup)
    assert ok_result["issues"] == [] and ok_result["ok"] is True
    bad_result = sv.validate_stack(_graph(_unet(1, "flux1-dev.safetensors"),
                                           _vae(2, "sdxl_vae.safetensors")), lookup=lookup)
    assert bad_result["ok"] is False
    assert _codes(bad_result) == ["latent_channels_mismatch"]


# ── Règle 4 : VAE de prévisualisation ─────────────────────────────────────


def test_vae_approx_selected_is_a_warning_and_never_compared():
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "taesd_decoder.safetensors")), lookup=lookup)
    codes = _codes(result)
    assert "vae_approx_selected" in codes
    warning = [i for i in result["issues"] if i["code"] == "vae_approx_selected"][0]
    assert warning["severity"] == "warning"
    assert "prévisualisation" in warning["actual"]
    # Une VAE de prévisualisation n'est PAS comparée comme une VAE de rendu.
    assert "latent_channels_mismatch" not in codes
    assert result["ok"] is True  # un avertissement ne bloque pas


# ── Règle 5 : VAE embarquée + VAE externe ⇒ INFO ──────────────────────────


def test_embedded_vae_override_is_info_not_error():
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "sdxl_vae.safetensors")), lookup=lookup)
    issue = [i for i in result["issues"] if i["code"] == "external_vae_overrides"][0]
    assert issue["severity"] == "info"
    assert "embarque" in issue["message"]
    assert result["ok"] is True


# ── Garde anti-faux-positif : famille inconnue ⇒ jamais d'erreur ──────────


def test_unknown_family_never_concludes():
    """M10 : conclure sur une famille ``unknown`` produirait un faux positif."""
    result = sv.validate_stack(_graph(_ckpt(1, "famille-inconnue.safetensors"),
                                      _vae(2, "ae.safetensors")), lookup=lookup)
    assert result["ok"] is True, "aucune erreur ne doit être affirmée sans famille"
    assert _codes(result) == ["unknown_family"]
    issue = result["issues"][0]
    assert issue["severity"] == "info"
    assert issue["expected"] and issue["actual"]
    assert "aucune conclusion" in issue["message"]


def test_unknown_vae_side_also_never_concludes():
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "inconnu-vae.safetensors")), lookup=lookup)
    assert result["ok"] is True
    assert "unknown_family" in _codes(result)


def test_four_channels_alone_is_ambiguous_not_wrong():
    """4 canaux ne distingue pas SD1.5 de SDXL : on le DIT, sans conclure."""
    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "ambigu4.safetensors")), lookup=lookup)
    assert result["ok"] is True
    issue = [i for i in result["issues"] if i["code"] == "latent_channels_ambiguous"][0]
    assert issue["severity"] == "info"
    assert "4 canaux" in issue["message"]


def test_same_latent_group_is_not_a_mismatch():
    """PixArt (groupe sdxl) + VAE sdxl : compatible, aucune alerte de famille."""
    rows = dict(ROWS)
    rows["pixart-sigma.safetensors"] = {
        "name": "pixart-sigma.safetensors", "type": "diffusion_models",
        "stack_role": "diffusion_model", "base_family": "pixart", "latent_channels": 4,
    }
    result = sv.validate_stack(
        _graph(_unet(1, "pixart-sigma.safetensors"), _vae(2, "sdxl_vae.safetensors")),
        lookup=lambda name, cats=None: rows.get(name),
    )
    assert result["issues"] == []


# ── Pas de doublon avec ``value_not_in_list`` de ComfyUI ───────────────────


def test_unknown_model_is_unverified_not_an_issue():
    result = sv.validate_stack(_graph(_ckpt(1, "absent-du-disque.safetensors"),
                                      _vae(2, "ae.safetensors")), lookup=lookup)
    assert result["issues"] == [], "un fichier absent est déjà signalé par ComfyUI"
    assert result["ok"] is True
    assert result["unverified"][0]["name"] == "absent-du-disque.safetensors"
    assert result["unverified"][0]["node_type"] == "CheckpointLoaderSimple"


# ── Composants connexes : deux branches indépendantes ne se contredisent pas ─


def test_disconnected_branches_are_not_compared():
    """Un checkpoint SDXL et une VAE Flux câblés dans deux branches : silence."""
    nodes = [
        _ckpt(1, "sd_xl_base_1.0.safetensors"),
        _vae(2, "ae.safetensors"),
        {"id": 3, "type": "VAEDecode", "widgets": {}},
        {"id": 4, "type": "VAEDecode", "widgets": {}},
    ]
    links = [[1, 0, 3, 0, "VAE"], [2, 0, 4, 0, "VAE"]]
    result = sv.validate_stack(_graph(*nodes, links=links), lookup=lookup)
    assert _codes(result) == []
    # Le même graphe SANS liens (forme historique) compare les deux : le
    # composant connexe n'est qu'un raffinement, pas une condition.
    without_links = sv.validate_stack(_graph(*nodes), lookup=lookup)
    assert "latent_channels_mismatch" in _codes(without_links)


# ── Formes de nœuds acceptées ──────────────────────────────────────────────


def test_node_shapes_widgets_inputs_widgets_values():
    by_widgets = _graph(_ckpt(1, "sd_xl_base_1.0.safetensors"), _vae(2, "ae.safetensors"))
    by_inputs = _graph(
        {"id": 1, "type": "CheckpointLoaderSimple",
         "inputs": {"ckpt_name": "sd_xl_base_1.0.safetensors"}},
        {"id": 2, "type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
    )
    by_values = _graph(
        {"id": 1, "type": "CheckpointLoaderSimple",
         "widgets_values": ["sd_xl_base_1.0.safetensors"]},
        {"id": 2, "type": "VAELoader", "widgets_values": ["ae.safetensors"]},
    )
    for label, graph in (("widgets", by_widgets), ("inputs", by_inputs),
                         ("widgets_values", by_values)):
        codes = _codes(sv.validate_stack(graph, lookup=lookup))
        assert "latent_channels_mismatch" in codes, label
        assert codes.count("latent_channels_mismatch") == 1, label


def test_empty_or_invalid_graph_is_ok():
    assert sv.validate_stack(None, lookup=lookup) == {
        "ok": True, "issues": [], "truncated": 0, "unverified": [], "checked": 0,
    }
    assert sv.validate_stack({"nodes": []}, lookup=lookup)["ok"] is True
    assert sv.validate_stack({"nodes": "pas une liste"}, lookup=lookup)["ok"] is True
    # Nœuds sans rapport : aucune exception, aucune issue.
    assert sv.validate_stack(_graph({"id": 1, "type": "KSampler"}), lookup=lookup)["issues"] == []


def test_issues_are_deduplicated_sorted_and_capped():
    nodes = [_ckpt(1, "sd_xl_base_1.0.safetensors")]
    nodes += [_vae(2, "ae.safetensors"), _vae(3, "ae.safetensors")]
    result = sv.validate_stack(_graph(*nodes), lookup=lookup)
    severities = [i["severity"] for i in result["issues"]]
    assert severities == sorted(severities, key=lambda s: sv.SEVERITY_RANK[s])
    assert len(result["issues"]) == len({(i["severity"], i["code"], i["node_id"]) for i in result["issues"]})


def test_max_issues_caps_and_reports_truncation():
    # UNET Flux + 6 VAE SDXL ⇒ 6 incompatibilités de canaux (aucune VAE
    # embarquée ici : les infos de la règle 5 ne polluent pas le compte).
    nodes = [_unet(1, "flux1-dev.safetensors")]
    nodes += [_vae(index + 2, "sdxl_vae.safetensors") for index in range(6)]
    result = sv.validate_stack(_graph(*nodes), lookup=lookup, max_issues=2)
    assert len(result["issues"]) == 2
    assert result["truncated"] == 4


def test_message_always_carries_expected_and_actual():
    """M11 : un message sans ``expected``/``actual`` n'est pas actionnable."""
    nodes = [_ckpt(1, "sd_xl_base_1.0.safetensors"),
             _vae(2, "ae.safetensors"),
             _vae(3, "taesd_decoder.safetensors"),
             _te(4, "t5xxl_fp16.safetensors"),
             _vae(5, "inconnu-vae.safetensors")]
    result = sv.validate_stack(_graph(*nodes), lookup=lookup)
    assert result["issues"], "le jeu de test doit produire des issues"
    for issue in result["issues"]:
        assert issue["message"].strip(), issue
        assert issue["expected"], issue
        assert issue["actual"], issue
        assert issue["severity"] in ("error", "warning", "info")


def test_validation_never_raises_on_broken_lookup():
    def broken(_name, _categories=None):
        raise RuntimeError("base inaccessible")

    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors")), lookup=broken)
    assert result["ok"] is True
    assert result["unverified"]


def test_default_lookup_reads_models_table(tmp_path, monkeypatch):
    """Sans ``lookup`` injecté, la résolution lit la table ``models``."""
    import sqlite3

    import holaf_database
    from model_knowledge_fixtures import sqlite_models_table

    db_path = tmp_path / "holaf_utilities.sqlite"
    connection = sqlite3.connect(str(db_path))
    sqlite_models_table(connection)
    mk.ensure_model_knowledge_columns(connection)
    connection.execute(
        "INSERT INTO models (name, path_canon, type, stack_role, base_family, latent_channels) "
        "VALUES ('ae.safetensors', 'models/vae/ae.safetensors', 'vae', 'vae', 'flux', 16)"
    )
    connection.execute(
        "INSERT INTO models (name, path_canon, type, stack_role, base_family, latent_channels) "
        "VALUES ('sd_xl_base_1.0.safetensors', 'models/checkpoints/sd_xl_base_1.0.safetensors', "
        "'checkpoints', 'checkpoint', 'sdxl', 4)"
    )
    connection.commit()
    connection.close()
    monkeypatch.setattr(holaf_database, "DB_PATH", str(db_path))

    result = sv.validate_stack(_graph(_ckpt(1, "sd_xl_base_1.0.safetensors"),
                                      _vae(2, "ae.safetensors")))
    assert result["ok"] is False
    assert _codes(result) == ["latent_channels_mismatch"]
    assert result["unverified"] == []

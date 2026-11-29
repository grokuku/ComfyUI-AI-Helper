"""Base de connaissance des modèles (``aih/model_knowledge.py``) — Phase A.

Ce fichier verrouille, sur des fixtures SYNTHÉTIQUES (aucun modèle réel ici),
les décisions qui font que Blobby arrête de se tromper de VAE / text encoder :

  1. header safetensors lu à la main (8 octets ``<Q`` bornés + ``json``), JAMAIS
     un tenseur chargé, JAMAIS ``safetensors``/``torch`` importés ;
  2. détection des marqueurs de tenseurs en SOUS-CHAÎNE (le bug mesuré : les
     tenseurs d'un checkpoint sont PRÉFIXÉS, une détection en préfixe ne trouve
     rien) — y compris ``decoder.conv_in.weight`` sous préfixe
     ``first_stage_model.`` ;
  3. ``latent_channels`` → famille : 4 / 16 / 32 / 128, avec l'AMBIGUÏTÉ de 4
     canaux (SD1.5 vs SDXL) tranchée par la métadonnée ou le NOM, jamais par le
     nombre seul ;
  4. ``.gguf`` lu avec PLAFOND (le ``MemoryError`` mesuré), ``.ckpt``/``.pt``/
     ``.bin`` JAMAIS désérialisés (pickle = code exécutable) ⇒ repli par nom ;
  5. VAE de PRÉVISUALISATION (``taesd``/``taeltx``/``vae_approx`` ou < 100 Mo)
     rangée en rôle ``vae_approx`` — jamais proposée comme VAE ;
  6. persistance : colonnes de connaissance ajoutées par intersection, et
     INVARIANT « rien n'a changé ⇒ aucune écriture ».

Usage :
    PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import ast
import os
import sqlite3
import struct
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = PACKAGE_DIR / "tests"
for _path in (str(PACKAGE_DIR), str(TESTS_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from aih import model_knowledge as mk  # noqa: E402
from model_knowledge_fixtures import (  # noqa: E402
    gguf, pickle_bomb, raw_safetensors, safetensors, sqlite_models_table,
)

#: Taille « réaliste » d'une VAE de rendu (au-dessus du seuil de prévisualisation).
BIG = 400 * 1024 * 1024

#: Taille d'une VAE de prévisualisation (0,00–0,02 Go chez l'utilisateur).
TINY = 20 * 1024

FAKE_STAT_BIG = SimpleNamespace(st_size=BIG, st_mtime=1_700_000_000.0)


# ── 1. Header safetensors : lecture bornée, aucun tenseur ───────────────────


def test_header_read_without_loading_tensors(tmp_path):
    path = safetensors(tmp_path / "ae.safetensors",
                       {"decoder.conv_in.weight": [512, 16, 3, 3],
                        "encoder.conv_in.weight": [16, 512, 3, 3]},
                       metadata={"modelspec.architecture": "Flux.1-AE"},
                       size_bytes=BIG)
    header, header_bytes, error = mk.read_safetensors_header(path)
    assert error is None
    assert isinstance(header, dict) and "decoder.conv_in.weight" in header
    # Les données de tenseur ne sont JAMAIS lues : la taille du header est
    # l'offset du début des données, pas la taille du fichier.
    assert header_bytes == 8 + len(__import__("json").dumps(header).encode())
    assert header_bytes < BIG


def test_absurd_header_length_refused_before_reading(tmp_path):
    path = raw_safetensors(tmp_path / "absurd.safetensors", b"{}",
                           declared_length=10 ** 12)
    header, header_bytes, error = mk.read_safetensors_header(path)
    assert header is None
    assert error == "header_too_large"  # M12-voisin : refus AVANT toute lecture
    assert header_bytes == 8  # on n'a lu que les 8 octets de longueur


def test_corrupt_header_reports_code_without_crash(tmp_path):
    # Fichier TRONQUÉ : la longueur déclarée dépasse les octets présents.
    path = raw_safetensors(tmp_path / "corrupt.safetensors", b"", declared_length=100)
    header, _header_bytes, error = mk.read_safetensors_header(path)
    assert header is None and error == "short"

    # Octets illisibles en JSON : refus explicite, aucun crash.
    path_bad = raw_safetensors(tmp_path / "octets.safetensors", b"\xff" * 4)
    header_bad, _bytes_bad, error_bad = mk.read_safetensors_header(path_bad)
    assert header_bad is None and error_bad == "bad_json"

    path2 = raw_safetensors(tmp_path / "badjson.safetensors", b"{pas du json")
    header2, header_bytes2, error2 = mk.read_safetensors_header(path2)
    assert header2 is None and error2 == "bad_json" and header_bytes2 == 8 + 12

    result = mk.analyze_model_file(str(path2), "vae", stat_result=FAKE_STAT_BIG)
    assert result["meta_source"] == "unknown"
    assert result["meta_error"] == "bad_json"
    assert result["base_family"] == "unknown"


def test_header_cap_is_bounded_constant():
    # Le plafond est une CONSTANTE (200 Mo de JSON ne sont jamais chargés).
    assert mk.SAFETENSORS_MAX_HEADER_BYTES == 200_000_000
    assert mk.GGUF_MAX_BYTES == 16 * 1024 * 1024


# ── 2. Détection en SOUS-CHAÎNE (le bug de préfixe) ─────────────────────────


def test_tensor_index_is_substring_not_prefix():
    """M1 : une détection en PRÉFIXE ne trouve rien dans un checkpoint réel."""
    prefixed = [
        "model.diffusion_model.double_blocks.0.img_attn.qkv.weight",
        "model.diffusion_model.single_blocks.0.linear1.weight",
        "first_stage_model.decoder.conv_in.weight",
    ]
    index = mk.build_tensor_index({name: {} for name in prefixed})
    assert index.contains("double_blocks.")
    assert index.contains("single_blocks.")
    assert index.contains("first_stage_model.")
    assert index.contains("decoder.conv_in.weight")
    # Contrôle NÉGATIF : ce qui n'est pas dedans n'est pas inventé.
    assert not index.contains("joint_blocks.")
    assert not index.contains("encoder.block.")
    assert index.any_of(("encoder.block.", "joint_blocks.")) is False


def test_tensor_index_prefilter_does_not_break_segment_matching():
    """Le pré-filtre par segments reste une condition NÉCESSAIRE exacte."""
    names = ["a.xdouble_blocks.0.w", "a.double_blocks.0.w", "cond_stage_model.transformer.x"]
    index = mk.build_tensor_index({n: {} for n in names})
    # Le marqueur apparaît DANS un segment (xdouble_blocks) comme en début.
    assert index.contains("double_blocks.") is True
    assert index.contains("cond_stage_model.") is True
    assert index.contains("first_stage_model.") is False
    assert mk.build_tensor_index({}).contains("double_blocks.") is False


def test_flux_checkpoint_with_prefixed_tensors(tmp_path):
    """Un checkpoint Flux : marqueurs PRÉFIXÉS + VAE embarquée + canaux 16."""
    path = safetensors(tmp_path / "flux1-dev.safetensors", {
        "model.diffusion_model.double_blocks.0.img_attn.qkv.weight": [1, 3],
        "model.diffusion_model.single_blocks.0.linear1.weight": [1, 2],
        "first_stage_model.decoder.conv_in.weight": [512, 16, 3, 3],
    })
    result = mk.analyze_model_file(str(path), "checkpoints", stat_result=FAKE_STAT_BIG)
    assert result["base_family"] == "flux"
    assert result["latent_channels"] == 16      # M2 : conv_in PRÉFIXÉ trouvé
    assert result["has_embedded_vae"] is True   # M2 : first_stage_model. détecté
    assert result["has_embedded_te"] is False
    assert result["stack_role"] == "checkpoint"
    assert result["meta_source"] == "safetensors"


def test_prefix_only_detection_would_fail_control(tmp_path):
    """Contrôle : la même donnée SANS préfixe est aussi détectée (pas de chance)."""
    path = safetensors(tmp_path / "bare.safetensors", {
        "double_blocks.0.x": [1], "single_blocks.0.y": [1],
    }, size_bytes=BIG)
    assert mk.analyze_model_file(str(path), "diffusion_models",
                                 stat_result=FAKE_STAT_BIG)["base_family"] == "flux"


# ── 3. Familles : marqueurs, métadonnées, nom ───────────────────────────────


@pytest.mark.parametrize("tensors,name,model_type,expected", [
    ({"joint_blocks.0.x": [1]}, "sd3_medium.safetensors", "checkpoints", "sd3"),
    ({"text_model.encoder.layers.0.mlp.fc1.weight": [1]}, "clip_l.safetensors", "text_encoders", "clip_l"),
    ({"text_model.encoder.layers.0.mlp.fc1.weight": [1], "text_projection.weight": [1]},
     "clip_g.safetensors", "text_encoders", "clip_g"),
    ({"encoder.block.0.layer.0.SelfAttention.q.weight": [1]}, "t5xxl_fp16.safetensors",
     "text_encoders", "t5"),
    ({"encoder.block.0.layer.0.SelfAttention.q.weight": [1]}, "umt5_xxl_fp8.safetensors",
     "text_encoders", "umt5"),
    ({"model.layers.0.self_attn.q_proj.weight": [1], "model.embed_tokens.weight": [1]},
     "Qwen2.5-VL-7B.safetensors", "text_encoders", "qwen"),
])
def test_family_from_tensor_markers(tmp_path, tensors, name, model_type, expected):
    path = safetensors(tmp_path / name, tensors, size_bytes=BIG)
    result = mk.analyze_model_file(str(path), model_type, stat_result=FAKE_STAT_BIG)
    assert result["base_family"] == expected
    assert result["meta_source"] == "safetensors"


def test_metadata_is_bonus_tensors_win(tmp_path):
    """Chez l'utilisateur la métadonnée est souvent ``{'format': 'pt'}``."""
    path = safetensors(tmp_path / "mystere.safetensors",
                       {"joint_blocks.0.x": [1]},
                       metadata={"format": "pt", "modelspec.architecture": "StableDiffusionXL"},
                       size_bytes=BIG)
    result = mk.analyze_model_file(str(path), "checkpoints", stat_result=FAKE_STAT_BIG)
    assert result["base_family"] == "sd3"  # les TENSEURS priment sur la metadata
    assert result["metadata"]["modelspec.architecture"] == "StableDiffusionXL"


@pytest.mark.parametrize("filename,expected", [
    ("flux2-vae.safetensors", "flux2"),
    ("ultrafluxVAEImproved_v10.safetensors", "flux"),
    ("HiDreamVAE.safetensors", "hidream"),
    ("ltx-2.5-video-vae-bf16.safetensors", "ltxv"),
    ("XL/sdxl_vae.safetensors", "sdxl"),
    ("playgroundV2_VAE.safetensors", "playground"),
    ("PixArt/pixart_sigma_vae.safetensors", "pixart"),
    ("qwen_image_vae.safetensors", "qwen_image"),
    ("wan2.2_vae.safetensors", "wan"),
    ("hunyuan_video_vae.safetensors", "hunyuan"),
    ("mochi_vae.safetensors", "mochi"),
    ("Sana/sana_vae.safetensors", "sana"),
    ("MOSs-vae.safetensors", "mos"),
    ("auraflow_v1.safetensors", "aura"),
    ("ace_1.5_vae.safetensors", "ace"),
    ("gemma_2b.safetensors", "gemma"),
    ("taeltx2_3.safetensors", "ltxv"),
])
def test_name_fallback(tmp_path, filename, expected):
    """Repli par NOM : obligatoire pour les fichiers illisibles."""
    path = tmp_path / filename
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\x00" * 4)
    result = mk.analyze_model_file(str(path), "vae", stat_result=FAKE_STAT_BIG)
    assert result["base_family"] == expected
    assert result["meta_source"] in ("name", "unknown")


def test_required_families_are_all_reachable():
    """Le minimum demandé est couvert par la table de motifs."""
    required = ("sdxl", "sd15", "sd3", "flux", "flux2", "hidream", "ltxv", "wan",
                "hunyuan", "mochi", "sana", "mos", "aura", "ace", "pixart",
                "playground", "qwen", "gemma", "t5", "clip_l", "clip_g", "taesd")
    # « taesd » n'est pas une famille : c'est un RÔLE (vae_approx) — on vérifie
    # le rôle, pas la famille.
    families = {family for family, _keywords in mk.FILENAME_FAMILY_RULES}
    for family in required:
        if family == "taesd":
            assert mk.is_preview_vae("taesd_decoder.safetensors") is True
            continue
        assert family in families, f"famille '{family}' absente de FILENAME_FAMILY_RULES"


def test_legacy_family_keywords_are_all_mapped():
    """Les libellés de ``MODEL_FAMILY_KEYWORDS`` (scanner historique) → famille.

    Verrouille l'absence de DIVERGENCE entre la table de libellés d'affichage
    (``nodes/holaf_model_manager.py``) et les familles normalisées d'ici.
    """
    source_path = PACKAGE_DIR / "nodes" / "holaf_model_manager.py"
    tree = ast.parse(source_path.read_text(encoding="utf-8"))
    keyword_table = None
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "MODEL_FAMILY_KEYWORDS":
                    keyword_table = ast.literal_eval(node.value)
    assert keyword_table, "MODEL_FAMILY_KEYWORDS introuvable"
    labels = {entry[0] for entry in keyword_table}
    assert labels, "table de libellés vide"
    missing = sorted(label for label in labels if label not in mk.LEGACY_LABEL_FAMILY)
    assert missing == [], f"libellés historiques sans famille normalisée : {missing}"
    for label, family in mk.LEGACY_LABEL_FAMILY.items():
        assert isinstance(family, str) and family, f"famille vide pour {label}"


# ── 4. Canaux latents → famille (table de décision) ────────────────────────


def test_latent_channels_decision_table_is_documented():
    assert mk.FAMILY_LATENT_CHANNELS["sdxl"] == 4
    assert mk.FAMILY_LATENT_CHANNELS["sd15"] == 4
    assert mk.FAMILY_LATENT_CHANNELS["flux"] == 16
    assert mk.FAMILY_LATENT_CHANNELS["flux2"] == 32
    assert mk.FAMILY_LATENT_CHANNELS["ltxv"] == 128
    # 4 canaux est AMBIGU et l'est resté : SD1.5 ET SDXL y figurent.
    assert set(mk.LATENT_CHANNELS_FAMILIES[4]) >= {"sdxl", "sd15"}
    assert "flux" in mk.LATENT_CHANNELS_FAMILIES[16]
    assert mk.LATENT_CHANNELS_FAMILIES[128] == ("ltxv",)


@pytest.mark.parametrize("channels", [4, 16, 32, 128])
def test_latent_channels_extracted(tmp_path, channels):
    path = safetensors(tmp_path / "vae.safetensors",
                       {"decoder.conv_in.weight": [512, channels, 3, 3]}, size_bytes=BIG)
    result = mk.analyze_model_file(str(path), "vae", stat_result=FAKE_STAT_BIG)
    assert result["latent_channels"] == channels


def test_latent_channels_absent_returns_none(tmp_path):
    path = safetensors(tmp_path / "ltx-2.5-audio-vae.safetensors",
                       {"decoder.conv_out.weight": [1, 2]}, size_bytes=BIG)
    result = mk.analyze_model_file(str(path), "vae", stat_result=FAKE_STAT_BIG)
    assert result["latent_channels"] is None
    assert result["base_family"] == "ltxv"


# ── 5. VAE de prévisualisation : jamais proposée comme VAE ────────────────


@pytest.mark.parametrize("filename", [
    "taesd_decoder.safetensors", "taesdxl_decoder.safetensors",
    "taeltx2_3.safetensors", "vae_approx_fp16.safetensors",
])
def test_preview_vae_excluded_by_name(tmp_path, filename):
    """M4 : un taesd dans ``vae/`` (même GROS) n'est jamais une VAE de rendu."""
    path = safetensors(tmp_path / filename,
                       {"decoder.conv_in.weight": [64, 4, 3, 3]}, size_bytes=BIG)
    result = mk.analyze_model_file(str(path), "vae", stat_result=FAKE_STAT_BIG)
    assert result["stack_role"] == "vae_approx"
    assert mk.stack_role_for("vae", filename, BIG) == mk.ROLE_VAE_APPROX


def test_preview_vae_excluded_by_size(tmp_path):
    path = safetensors(tmp_path / "un-petit-vae.safetensors",
                       {"decoder.conv_in.weight": [512, 4, 3, 3]})
    assert os.path.getsize(path) < mk.VAE_APPROX_MAX_BYTES
    result = mk.analyze_model_file(str(path), "vae")
    assert result["stack_role"] == "vae_approx"
    # Une VAE de RENDU (au-dessus du seuil) garde son rôle.
    assert mk.stack_role_for("vae", "ae.safetensors", BIG) == "vae"


def test_preview_role_never_a_vae_but_keeps_channels(tmp_path):
    """Le rôle est ``vae_approx`` mais les canaux restent informatifs."""
    path = safetensors(tmp_path / "taesdxl_decoder.safetensors",
                       {"decoder.conv_in.weight": [64, 4, 3, 3]}, size_bytes=BIG)
    result = mk.analyze_model_file(str(path), "vae", stat_result=FAKE_STAT_BIG)
    assert result["stack_role"] == "vae_approx"
    vae_hint, _te_hint = mk.hints_for(result["stack_role"], result["base_family"],
                                      result["latent_channels"])
    assert "prévisualisation" in vae_hint


# ── 6. GGUF plafonné, ckpt jamais désérialisé ──────────────────────────────


def test_gguf_reads_architecture_within_cap(tmp_path):
    path = gguf(tmp_path / "modele.gguf", [
        ("general.architecture", "flux"),
        ("general.name", "Flux Dev Q4"),
    ], trailing=4096)
    result = mk.analyze_model_file(str(path), "diffusion_models")
    assert result["meta_source"] == "gguf"
    assert result["base_family"] == "flux"
    assert result["meta_error"] is None
    assert result["metadata"]["general.architecture"] == "flux"


def test_gguf_reads_are_capped(tmp_path, monkeypatch):
    """M6 : sans plafond, un GGUF de plusieurs Go fait un ``MemoryError``."""
    monkeypatch.setattr(mk, "GGUF_MAX_BYTES", 256)
    huge = "X" * 4096
    path = gguf(tmp_path / "gros.gguf", [
        ("general.name", "petit"),
        ("tokenizer.ggml.model", huge),
        ("general.architecture", "qwen2"),
    ], trailing=8192)
    kv, header_bytes, error = mk.read_gguf_metadata(path)
    # La lecture s'arrête AU PLAFOND : la clé située au-delà n'est jamais vue.
    assert error == "cap"
    assert header_bytes <= 24 + 256 + 1
    assert kv.get("general.name") == "petit"
    assert "general.architecture" not in kv
    result = mk.analyze_model_file(str(path), "text_encoders")
    assert result["meta_source"] == "gguf"          # lu (partiellement)
    assert result["meta_error"] == "cap"            # … et DIT borné
    assert result["base_family"] == "unknown"       # aucune invention


def test_gguf_array_stops_parsing_without_crash(tmp_path):
    path = gguf(tmp_path / "tokens.gguf", [
        ("general.architecture", "llama"),
        ("tokenizer.ggml.tokens", ("array", ["a", "b", "c"])),
    ])
    kv, _header_bytes, _error = mk.read_gguf_metadata(path)
    assert kv["general.architecture"] == "llama"


def test_ckpt_is_never_unpickled(tmp_path):
    """M5 : ``.ckpt``/``.pt``/``.bin`` ne sont JAMAIS désérialisés (pickle)."""
    marker = tmp_path / "pickle-a-tourne.txt"
    path = pickle_bomb(tmp_path / "vae-ft-mse-840000-ema-pruned.ckpt", str(marker))
    result = mk.analyze_model_file(str(path), "vae", stat_result=FAKE_STAT_BIG)
    assert not marker.exists(), "le pickle a été exécuté : faille critique"
    assert result["meta_source"] == "name"
    assert result["meta_error"] == "opaque_format"
    assert result["base_family"] == "sd15"  # VAE canonique SD1.5, par le nom
    assert result["header_bytes"] is None


@pytest.mark.parametrize("extension", [".ckpt", ".pt", ".pth", ".bin"])
def test_opaque_extensions_are_not_parsed(tmp_path, extension):
    path = tmp_path / ("mystere" + extension)
    path.write_bytes(b"\x80\x04\x95not-a-safetensors")
    result = mk.analyze_model_file(str(path), "vae")
    assert result["meta_error"] == "opaque_format"
    assert result["meta_source"] in ("unknown", "name")


# ── 7. Indicateurs rendus à Blobby ─────────────────────────────────────────


def test_hints_for_roles():
    assert mk.hints_for("diffusion_model", "flux", 16) == ("16 canaux (flux)", "clip_l+t5")
    assert mk.hints_for("vae", "sdxl", 4) == ("4 canaux · sdxl", None)
    assert mk.hints_for("text_encoder", "t5", None) == (None, "t5")
    assert mk.hints_for("lora", "sdxl", None) == (None, None)
    assert mk.hints_for("diffusion_model", "unknown", None) == (None, None)


# ── 8. Persistance : migration + INVARIANT « rien n'a changé ⇒ rien écrit » ──


def _memory_db():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    sqlite_models_table(conn)
    return conn


def test_columns_added_idempotently_and_metadata_json_preserved():
    conn = _memory_db()
    conn.execute(
        "INSERT INTO models (name, path_canon, type, size_bytes, local_mtime, metadata_json) "
        "VALUES ('a.safetensors', 'models/vae/a.safetensors', 'vae', 10, 100.0, '{\"format\":\"pt\"}')"
    )
    conn.commit()
    added = mk.ensure_model_knowledge_columns(conn)
    assert set(added) == {name for name, _t in mk.MODEL_KNOWLEDGE_COLUMNS}
    assert mk.ensure_model_knowledge_columns(conn) == []  # idempotent

    analysis = mk.analyze_model_file  # noqa: F841 - lisibilité
    outcome = mk.upsert_model_knowledge(conn, "models/vae/a.safetensors", "a.safetensors",
                                        "vae", {
                                            "stack_role": "vae", "base_family": "flux",
                                            "latent_channels": 16, "meta_source": "safetensors",
                                            "meta_error": None, "header_bytes": 100,
                                            "has_embedded_vae": False,
                                            "size_bytes": 10, "mtime": 100.0,
                                        })
    assert outcome == "updated"
    row = dict(conn.execute("SELECT * FROM models").fetchone())
    assert row["stack_role"] == "vae" and row["base_family"] == "flux"
    assert row["latent_channels"] == 16 and row["meta_source"] == "safetensors"
    # ``metadata_json`` (compat) n'est JAMAIS écrasé par la connaissance.
    assert row["metadata_json"] == '{"format":"pt"}'
    assert row["has_embedded_vae"] == 0


def test_insert_then_unchanged_invariant():
    """M7 : INSERT-only conservé ⇒ la taille/mtime ne serait jamais rafraîchie."""
    conn = _memory_db()
    analysis = {
        "stack_role": "vae", "base_family": "flux", "latent_channels": 16,
        "meta_source": "safetensors", "meta_error": None, "header_bytes": 8,
        "has_embedded_vae": False, "size_bytes": 100, "mtime": 1000.0,
    }
    assert mk.upsert_model_knowledge(conn, "p", "n.safetensors", "vae", analysis) == "inserted"
    # Rien n'a changé : AUCUNE écriture.
    assert mk.upsert_model_knowledge(conn, "p", "n.safetensors", "vae", analysis) == "unchanged"
    # Même taille, mtime différent (ré-export à l'identique) : on RÉÉCRIT.
    touched = dict(analysis, mtime=1001.0)
    assert mk.upsert_model_knowledge(conn, "p", "n.safetensors", "vae", touched) == "updated"
    stored = conn.execute("SELECT local_mtime FROM models WHERE path_canon='p'").fetchone()[0]
    assert abs(stored - 1001.0) < 1e-6


def test_is_row_stale_checks_both_size_and_mtime():
    """M8 : une invalidation qui ne regarde QUE la taille rate le ré-export."""
    row = {"size_bytes": 10, "local_mtime": 100.0}
    assert mk.is_row_stale(row, 10, 100.0) is False
    assert mk.is_row_stale(row, 11, 100.0) is True     # taille
    assert mk.is_row_stale(row, 10, 200.0) is True     # mtime, même taille
    assert mk.is_row_stale(None, 10, 100.0) is True    # ligne absente
    assert mk.is_row_stale({"size_bytes": None, "local_mtime": 100.0}, 10, 100.0) is True
    # Tolérance : un mtime à 1 µs près est considéré identique.
    assert mk.is_row_stale(row, 10, 100.0000001) is False


def test_fetch_model_knowledge_is_compact_and_truncated():
    conn = _memory_db()
    for index in range(5):
        mk.upsert_model_knowledge(conn, "p%d" % index, "n%d.safetensors" % index, "vae", {
            "stack_role": "vae", "base_family": "flux", "latent_channels": 16,
            "meta_source": "safetensors", "meta_error": None, "header_bytes": 8,
            "has_embedded_vae": False, "size_bytes": 1, "mtime": float(index),
        })
    full = mk.fetch_model_knowledge(conn, model_type="vae")
    assert full["total"] == 5 and full["omitted"] == 0
    assert set(full["items"][0]) == {
        "name", "type", "role", "family", "channels", "meta_source", "meta_error",
        "vae_hint", "te_hint",
    }
    assert "metadata_json" not in full["items"][0]
    limited = mk.fetch_model_knowledge(conn, model_type="vae", limit=2)
    assert len(limited["items"]) == 2 and limited["omitted"] == 3
    assert mk.fetch_model_knowledge(conn, model_type="checkpoints")["total"] == 0


def test_lookup_model_row_by_name_and_suffix():
    conn = _memory_db()
    mk.ensure_model_knowledge_columns(conn)
    conn.execute(
        "INSERT INTO models (name, path_canon, type, stack_role, base_family) "
        "VALUES ('sdxl_vae.safetensors', 'models/vae/XL/sdxl_vae.safetensors', 'vae', 'vae', 'sdxl')"
    )
    conn.commit()
    assert mk.lookup_model_row(conn, "sdxl_vae.safetensors")["base_family"] == "sdxl"
    assert mk.lookup_model_row(conn, "XL/sdxl_vae.safetensors")["base_family"] == "sdxl"
    assert mk.lookup_model_row(conn, "absent.safetensors") is None
    assert mk.lookup_model_row(conn, "") is None


def test_model_manager_row_predicate_matches_the_shared_rule():
    """``nodes/holaf_model_manager._model_row_is_stale`` (correctif INSERT-only).

    Le scanner historique insérait sans jamais rafraîchir : ``size_bytes`` et
    ``local_mtime`` restaient figés. On extrait le prédicat par AST (le module
    importe ``folder_paths``, indisponible hors ComfyUI) et on vérifie qu'il
    applique EXACTEMENT la même règle que ``is_row_stale`` : les deux critères
    comptent, et une ligne absente est périmée.
    """
    source_path = PACKAGE_DIR / "nodes" / "holaf_model_manager.py"
    source = source_path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    segment = None
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == "_model_row_is_stale":
            segment = ast.get_source_segment(source, node)
    assert segment, "_model_row_is_stale introuvable dans nodes/holaf_model_manager.py"
    namespace = {}
    exec(compile(segment, str(source_path), "exec"), namespace)  # noqa: S102 - code du dépôt
    predicate = namespace["_model_row_is_stale"]

    cases = [
        ({"size_bytes": 10, "local_mtime": 100.0}, 10, 100.0, False),
        ({"size_bytes": 10, "local_mtime": 100.0}, 11, 100.0, True),
        ({"size_bytes": 10, "local_mtime": 100.0}, 10, 200.0, True),
        ({"size_bytes": None, "local_mtime": 100.0}, 10, 100.0, True),
        (None, 10, 100.0, True),
    ]
    for row, size, mtime, expected in cases:
        assert predicate(row, size, mtime) is expected, (row, size, mtime)
        assert mk.is_row_stale(row, size, mtime) is expected, (row, size, mtime)


def test_scan_and_update_db_updates_instead_of_inserting():
    """Le scanner ne doit plus être INSERT-only (aucune écriture si rien n'a bougé)."""
    source = (PACKAGE_DIR / "nodes" / "holaf_model_manager.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    segment = None
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == "scan_and_update_db":
            segment = ast.get_source_segment(source, node)
    assert segment, "scan_and_update_db introuvable"
    assert "UPDATE models SET size_bytes" in segment, "la ligne existante doit être rafraîchie"
    assert "_model_row_is_stale(" in segment, "la mise à jour doit être CONDITIONNÉE"
    assert "local_mtime" in segment, "le mtime doit être stocké (invalidation)"
    # La purge des lignes ne doit pas emporter les catégories non énumérées par
    # ce scanner (vae_approx, text_encoders…) : le worker les alimente.
    assert "known_type_folder_names" in segment


def test_canonical_model_path_uses_base():
    base = os.path.join(os.sep, "config", "instances", "ComfyUI", "ComfyUI")
    absolute = os.path.join(base, "models", "vae", "XL", "sdxl_vae.safetensors")
    assert mk.canonical_model_path(absolute, base) == "models/vae/XL/sdxl_vae.safetensors"

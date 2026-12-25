"""PHASE P1 — le pack bascule sur le renderer UNIQUE (brique holaf-image-editor).

Ce que ce fichier verrouille (mutants visés : M3 « un des 2 sites d'appel garde
l'ancien renderer », et la preuve 0 LSB côté pack) :

  1. les DEUX sites d'appel (vignette ``logic._create_thumbnail_blocking`` et
     export ``prepare_export_route``) passent par ``edit_renderer`` et donc par
     ``image_edits.render`` — contrôle STATIQUE ET fonctionnel (monkeypatch) :
     remettre l'ancien appel ``apply_edits_to_image`` à l'un des deux endroits
     fait rougir ;
  2. l'export PNG d'un cas de parité (masque + feather + tonal + crop) sort au
     sha256 EXACT de la brique (0 LSB) ;
  3. la vignette d'un cas de parité applique le rendu à 0 LSB AVANT le resize
     (l'image rendue interceptée a le sha256 de la brique) ;
  4. la route one-shot ``reset_edit_thumbnails_route`` remet en file
     (status=0, priorité 1000) les seules lignes ``has_edit_file = 1`` ;
  5. non-régression : un ``.edt`` v2 (contrôles, masque, crop) traverse
     ``logic._migrate_edit_data`` SANS PERTE ;
  6. une image SANS édition sort inchangée de l'export.

Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import asyncio
import base64
import hashlib
import importlib
import json
import sqlite3
import sys
import types
from pathlib import Path

import pytest
from PIL import Image

TESTS_DIR = Path(__file__).resolve().parent
PACK_DIR = TESTS_DIR.parent
LOGIC_SRC = (PACK_DIR / "holaf_image_viewer_backend" / "logic.py").read_text(encoding="utf-8")
EXPORT_ROUTES_SRC = (
    PACK_DIR / "holaf_image_viewer_backend" / "routes" / "export_routes.py"
).read_text(encoding="utf-8")
PARITY_FIXTURE = TESTS_DIR / "fixtures" / "image-editor.parity.v1.json"

sys.path.insert(0, str(TESTS_DIR))
from test_export_audio_formats import _body, _payload, env, pack_modules  # noqa: E402,F401

pytestmark = pytest.mark.usefixtures("env")


def _edit_renderer(env):
    return importlib.import_module(
        f"{env.logic.__name__.rsplit('.', 1)[0]}.edit_renderer"
    )


def _parity_case(prefix="full."):
    fixture = json.loads(PARITY_FIXTURE.read_text(encoding="utf-8"))
    case = next(c for c in fixture["cases"] if c["name"].startswith(prefix))
    return case


def _write_case(env, case, name="case.png"):
    """Écrit l'image du cas + son .edt + ses masques PNG (convention du pack)."""
    w, h = case["w"], case["h"]
    rgba = base64.b64decode(case["pixels_b64"])
    img = Image.frombytes("RGBA", (w, h), rgba)
    img.save(env.out_dir / name, format="PNG")
    edit_dir = env.out_dir / "edit"
    edit_dir.mkdir(parents=True, exist_ok=True)
    base = Path(name).stem
    (edit_dir / f"{base}.edt").write_text(json.dumps(case["edits"]), encoding="utf-8")
    for key, spec in (case.get("masks") or {}).items():
        gray = base64.b64decode(spec["gray_b64"])
        m = Image.frombytes("L", (spec["w"], spec["h"]), gray)
        target = env.out_dir / key
        target.parent.mkdir(parents=True, exist_ok=True)
        m.save(target, format="PNG")
    return name


def _exported_file(env, response_json, suffix):
    files = env.exported_files(response_json)
    match = [f for f in files if f.endswith(suffix)]
    assert match, f"aucun fichier {suffix} exporté : {files}"
    return env.export_root / response_json["export_id"] / match[0]


# ═════════════════════════════════════════════════════════════════════
# 1. Les 2 sites d'appel utilisent le renderer unique
# ═════════════════════════════════════════════════════════════════════

def test_thumbnail_site_calls_edit_renderer_not_legacy():
    """MUTANT M3 (vignette) : remettre apply_edits_to_image ⇒ ROUGE."""
    start = LOGIC_SRC.index("def _create_thumbnail_blocking(")
    end = LOGIC_SRC.index("def _mark_thumbnail_generated_retry(", start)
    body = LOGIC_SRC[start:end]
    assert "edit_renderer.render_edits_pil(" in body, (
        "_create_thumbnail_blocking doit passer par edit_renderer.render_edits_pil"
    )
    assert "apply_edits_to_image(" not in body.replace("edit_renderer.render_edits_pil(", ""), (
        "l'ancien renderer apply_edits_to_image ne doit plus être appelé par la vignette"
    )


def test_export_site_calls_edit_renderer_not_legacy():
    """MUTANT M3 (export) : remettre logic.apply_edits_to_image ⇒ ROUGE."""
    assert "edit_renderer.render_edits_pil(" in EXPORT_ROUTES_SRC, (
        "export_routes doit passer par edit_renderer.render_edits_pil"
    )
    assert "logic.apply_edits_to_image(" not in EXPORT_ROUTES_SRC, (
        "l'ancien renderer apply_edits_to_image ne doit plus être appelé par l'export"
    )


def test_both_sites_actually_call_image_edits_render(env, monkeypatch):
    """Preuve FONCTIONNELLE : les 2 chemins invoquent bien image_edits.render."""
    ie = _edit_renderer(env).image_edits
    calls = {"n": 0}
    real = ie.render

    def counting(*a, **k):
        calls["n"] += 1
        return real(*a, **k)

    monkeypatch.setattr(ie, "render", counting)

    case = _parity_case("full.")
    name = _write_case(env, case)
    edit_data = case["edits"]

    # Chemin VIGNETTE
    thumb = env.tmp_path / "thumb.jpg"
    env.logic._create_thumbnail_blocking(
        str(env.out_dir / name), str(thumb), None, edit_data
    )
    assert thumb.is_file(), "la vignette doit être produite"
    assert calls["n"] == 1, f"la vignette doit appeler image_edits.render (appels={calls['n']})"

    # Chemin EXPORT
    response = env.run(_payload([name], "png"))
    assert response.status == 200, _body(response)
    assert calls["n"] == 2, f"l'export doit appeler image_edits.render (appels={calls['n']})"


# ═════════════════════════════════════════════════════════════════════
# 2. Parité 0 LSB côté pack (export PNG + entrée du resize de vignette)
# ═════════════════════════════════════════════════════════════════════

def test_export_png_of_parity_case_matches_brick_sha256(env):
    """L'export PNG d'un cas de parité = sortie de la brique, à 0 LSB."""
    case = _parity_case("full.")
    name = _write_case(env, case)
    response = env.run(_payload([name], "png"))
    assert response.status == 200, _body(response)
    exported = _exported_file(env, _body(response), ".png")
    with Image.open(exported) as im:
        im.load()
        rgba = im.convert("RGBA").tobytes()
    got_w, got_h = Image.open(exported).size
    expected = case["expect"]
    if "sha256" in expected and got_w == expected.get("w", got_w) and got_h == expected.get("h", got_h):
        digest = hashlib.sha256(rgba).hexdigest()
        assert digest == expected["sha256"], (
            f"export ≠ brique pour le cas {case['name']} : {digest} ≠ {expected['sha256']}"
        )
    else:
        # Repli : comparaison directe au rendu du module (lui-même prouvé 0 LSB).
        ie = _edit_renderer(env).image_edits
        masks = {
            key: {"gray": base64.b64decode(spec["gray_b64"]),
                  "w": spec["w"], "h": spec["h"]}
            for key, spec in (case.get("masks") or {}).items()
        }
        expected_out = ie.render(
            bytearray(base64.b64decode(case["pixels_b64"])), case["w"], case["h"],
            case["edits"], masks,
        )
        assert rgba == bytes(expected_out["rgba"]), "export ≠ rendu de la brique"


def test_thumbnail_applies_parity_render_before_resize(env, monkeypatch):
    """La vignette applique le rendu 0 LSB AVANT le resize (ordre du pack)."""
    case = _parity_case("full.")
    name = _write_case(env, case)
    renderer = _edit_renderer(env)
    captured = {}
    real = renderer.render_edits_pil

    def capture(image, edit_data, mask_images=None):
        out = real(image, edit_data, mask_images)
        captured["rgba"] = out.convert("RGBA").tobytes()
        return out

    monkeypatch.setattr(renderer, "render_edits_pil", capture)
    thumb = env.tmp_path / "thumb_parity.jpg"
    env.logic._create_thumbnail_blocking(
        str(env.out_dir / name), str(thumb), None, case["edits"]
    )
    assert thumb.is_file(), "vignette produite"
    assert "rgba" in captured, "edit_renderer.render_edits_pil doit être appelé"
    expected = case["expect"]
    assert "sha256" in expected, "le cas de parité doit figer le sha256 de sortie"
    digest = hashlib.sha256(captured["rgba"]).hexdigest()
    assert digest == expected["sha256"], (
        f"rendu de la vignette ≠ brique pour {case['name']} : "
        f"{digest} ≠ {expected['sha256']}"
    )


def test_export_without_edits_is_unchanged(env):
    """Un média sans .edt sort inchangé (comportement historique)."""
    path = env.out_dir / "plain.png"
    Image.new("RGB", (16, 16), (10, 200, 30)).save(path, format="PNG")
    response = env.run(_payload(["plain.png"], "png"))
    assert response.status == 200, _body(response)
    exported = _exported_file(env, _body(response), ".png")
    with Image.open(path) as src, Image.open(exported) as out:
        assert src.convert("RGBA").tobytes() == out.convert("RGBA").tobytes()


# ═════════════════════════════════════════════════════════════════════
# 3. Route one-shot de remise à zéro des vignettes éditées
# ═════════════════════════════════════════════════════════════════════

def test_reset_edit_thumbnails_route_resets_only_edited_rows():
    """UPDATE ... WHERE has_edit_file = 1 (status=0, priorité 1000), idempotent."""
    root_name = "aih_pack_under_test"
    pack_modules()
    edit_routes = importlib.import_module(
        f"{root_name}.holaf_image_viewer_backend.routes.edit_routes"
    )
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute(
        "CREATE TABLE images (path_canon TEXT, has_edit_file INTEGER, "
        "thumbnail_status INTEGER, thumbnail_priority_score INTEGER)"
    )
    conn.executemany(
        "INSERT INTO images VALUES (?, ?, ?, ?)",
        [
            ("edited1.png", 1, 2, 0),
            ("edited2.png", 1, 3, 9999),
            ("plain.png", 0, 2, 0),
        ],
    )
    conn.commit()

    class _FakeDb:
        def get_db_connection(self):
            return conn

        def close_db_connection(self, exception=None):
            return None

    saved = edit_routes.holaf_database
    edit_routes.holaf_database = _FakeDb()
    try:
        resp = asyncio.run(edit_routes.reset_edit_thumbnails_route(None))
        body = json.loads(resp.text)
        assert resp.status == 200, body
        assert body == {"status": "ok", "reset": 2}, body
        rows = {
            r["path_canon"]: (r["thumbnail_status"], r["thumbnail_priority_score"])
            for r in conn.execute("SELECT * FROM images").fetchall()
        }
        assert rows["edited1.png"] == (0, 1000)
        assert rows["edited2.png"] == (0, 1000)
        assert rows["plain.png"] == (2, 0), "un média SANS édition n'est pas touché"
        # Idempotent : rejouer ne change rien d'autre.
        resp2 = asyncio.run(edit_routes.reset_edit_thumbnails_route(None))
        assert json.loads(resp2.text)["reset"] == 2
    finally:
        edit_routes.holaf_database = saved


# ═════════════════════════════════════════════════════════════════════
# 4. Non-régression : les .edt existants relus sans perte
# ═════════════════════════════════════════════════════════════════════

def test_existing_edt_survives_migrate_edit_data_without_loss(env):
    """Un .edt v2 (contrôles, masque, crop, clés vidéo) revient intact."""
    legacy = {
        "v": 2,
        "controls": [
            {"id": "b1", "type": "brightness", "zones": {"all": 1.2, "shadows": 0.8}},
            {"id": "m1", "type": "mask", "value": 4, "file": "edit/x_mask_m1.png"},
            {"id": "s1", "type": "saturate", "value": 1.1},
            {"id": "bl", "type": "blur", "value": 2.5},
        ],
        "crop": {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.6},
        "playbackRate": 2,
    }
    migrated = env.logic._migrate_edit_data(legacy)
    assert migrated["v"] == 2
    assert migrated["crop"] == legacy["crop"]
    assert migrated["playbackRate"] == 2
    by_id = {c["id"]: c for c in migrated["controls"]}
    assert by_id["b1"]["zones"] == {"all": 1.2, "shadows": 0.8}, "zones v2 conservées"
    assert by_id["m1"]["file"] == "edit/x_mask_m1.png" and by_id["m1"]["value"] == 4
    assert by_id["bl"]["value"] == 2.5
    # v1 {value, range} : la valeur ne doit JAMAIS être perdue.
    v1 = {"controls": [{"id": "c1", "type": "contrast", "value": 1.4, "range": "highlights"}]}
    mv1 = env.logic._migrate_edit_data(v1)
    assert mv1["controls"][0]["zones"] == {"highlights": 1.4}


# ═════════════════════════════════════════════════════════════════════
# 5. Après bascule : la vignette régénérée DIFFÈRE de l'ancien rendu
# ═════════════════════════════════════════════════════════════════════

def _old_renderer_thumbnail(env, src, thumb, edit_data):
    """Rejoue l'ANCIEN pipeline de vignette (apply_edits_to_image + Pillow)."""
    from PIL import Image as PILImage

    with PILImage.open(src) as img:
        img_copy = img.copy()
        img_copy = env.logic.apply_edits_to_image(
            img_copy, edit_data, env.logic._load_edit_mask(edit_data, str(src))
        )
        tw, th = env.holaf_utils.THUMBNAIL_SIZE
        fw, fh = img_copy.size
        ratio = min(tw / fw, th / fh)
        nw, nh = max(1, int(fw * ratio)), max(1, int(fh * ratio))
        img_copy = img_copy.resize((nw, nh), PILImage.Resampling.BILINEAR)
        img_copy.convert("RGB").save(thumb, "JPEG", quality=85, optimize=False)


def test_regenerated_thumbnail_differs_from_old_renderer(env):
    """Le nouveau rendu (brique) ≠ l'ancien (pivot=moyenne, GaussianBlur)."""
    src = env.out_dir / "edited.png"
    # Image dont la moyenne ≠ 128 (le pivot de contraste diffère donc).
    im = Image.new("RGB", (64, 64), (40, 40, 40))
    im.save(src, format="PNG")
    edits = {
        "v": 2,
        "controls": [{"id": "c1", "type": "contrast", "zones": {"all": 1.3}}],
    }
    old_thumb = env.tmp_path / "old_thumb.jpg"
    new_thumb = env.tmp_path / "new_thumb.jpg"
    _old_renderer_thumbnail(env, src, old_thumb, edits)
    env.logic._create_thumbnail_blocking(str(src), str(new_thumb), None, edits)
    assert new_thumb.is_file() and old_thumb.is_file()
    assert old_thumb.read_bytes() != new_thumb.read_bytes(), (
        "la vignette régénérée par la brique doit différer de l'ancien rendu Pillow"
    )
    # Preuve ciblée : sur cette image, l'ancien pivot (moyenne=40) et le pivot
    # fixe 128 de la brique ne peuvent pas coïncider.
    old_px = Image.open(old_thumb).convert("RGB").getpixel((10, 10))
    new_px = Image.open(new_thumb).convert("RGB").getpixel((10, 10))
    assert old_px != new_px, f"pixels identiques (old={old_px}, new={new_px})"

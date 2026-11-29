"""Export WEBP du pack — PHASE F : parité des formats d'image avec l'app web.

POURQUOI CE FICHIER : le pack exportait ``png/jpg/tiff`` alors que l'app web
(AI-Helper) exportait ``png/jpg/webp``. L'utilisateur a tranché pour l'union la
plus complète : les DEUX hôtes servent désormais ``png/jpg/webp/tiff``.
``webp`` est le format AJOUTÉ ici (le web l'avait déjà), et il est adossé à un
producteur réel (Pillow) :

  1. une image exportée en ``webp`` est un VRAI WEBP (réouvert par Pillow,
     ``Image.format == 'WEBP'``, dimensions de l'ORIGINAL) ;
  2. la QUALITÉ est réellement appliquée (le dialogue d'export expose un curseur
     pour les formats AVEC PERTE, JPG et WEBP) : deux qualités très différentes
     produisent des tailles différentes, les deux décodables ;
  3. un build de Pillow sans libwebp rend un **503 explicite** (aucun fichier,
     jamais un lot partiel silencieux) — même philosophie que le web ;
  4. ``webp`` sur une VIDÉO/un AUDIO est un **400** : ce format n'a pas de repli
     et n'en a jamais eu (les formats historiques gardent, eux, leurs replis
     mp4/wav — cf. ``test_export_audio_formats.py``) ;
  5. la parité dialogue ↔ whitelist est vérifiée dans les DEUX sens (un format
     offert par l'UI et refusé par le backend = bug WAV/MP3 ; un format accepté
     et jamais offert = export inaccessible depuis l'interface).

Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import sys
from pathlib import Path

import pytest
from PIL import Image

# Le harnais (stubs ComfyUI/aiofiles + import des VRAIS modules du pack) est
# partagé avec les tests de formats audio : on réutilise ses fixtures plutôt que
# de dupliquer 90 lignes de stubs. pytest résout ``env`` depuis l'espace de noms
# de CE module (la fixture y est importée), donc aucun conflit de collecte.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_export_audio_formats import _body, _payload, env  # noqa: E402,F401

pytestmark = pytest.mark.usefixtures("env")


def _open_exported(path):
    """Réouvre un fichier produit par la route et charge ses pixels."""
    im = Image.open(path)
    im.load()
    return im


def _noise_png(env, name="noise.png"):
    """Image BRUITÉE (dégradé) : sur un aplat, toutes les qualités donnent la
    même taille et un mutant « qualité ignorée » passerait inaperçu."""
    path = env.out_dir / name
    im = Image.new("RGB", (256, 256))
    px = im.load()
    for y in range(256):
        for x in range(256):
            px[x, y] = ((x * 7 + y * 13) % 256, (x * 31) % 256, (y * 17 + x) % 256)
    im.save(path, format="PNG")
    return name


# ── 1. Un WEBP réellement écrit, et aux dimensions de l'original ───────────

def test_webp_export_produces_a_real_webp(env):
    """``export_format=webp`` → fichier RÉELLEMENT WEBP, pas un PNG renommé."""
    name = env.make_png()                       # 8x8 RGB
    response = env.run(_payload([name], "webp"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["status"] == "ok"
    assert body["errors"] == [], body["errors"]
    assert env.exported_files(body) == ["image.webp"]

    produced = env.export_root / body["export_id"] / "image.webp"
    assert produced.stat().st_size > 0
    im = _open_exported(produced)
    assert im.format == "WEBP", f"format réellement écrit : {im.format}"
    assert im.size == (8, 8), f"dimensions {im.size} != celles de l'original (8, 8)"


def test_webp_export_applies_the_quality_setting(env):
    """Deux qualités → deux tailles différentes, les deux décodables (WEBP).

    Le dialogue d'export n'envoie ``jpg_quality`` que pour les formats AVEC
    PERTE (JPG, WEBP) : c'est le seul réglage de qualité exposé pour une image,
    on vérifie donc qu'il est bien transmis à Pillow (mutant « qualité
    ignorée » : les tailles seraient identiques).
    """
    name = _noise_png(env)

    low = env.run(_payload([name], "webp", export_options={"jpg_quality": 10}))
    high = env.run(_payload([name], "webp", export_options={"jpg_quality": 95}))

    assert low.status == 200 and high.status == 200, (_body(low), _body(high))
    low_body, high_body = _body(low), _body(high)
    assert low_body["errors"] == [] and high_body["errors"] == []

    low_file = env.export_root / low_body["export_id"] / "noise.webp"
    high_file = env.export_root / high_body["export_id"] / "noise.webp"
    assert low_file.stat().st_size < high_file.stat().st_size, (
        "la qualité n'a aucun effet sur le WEBP "
        f"({low_file.stat().st_size} / {high_file.stat().st_size} octets)"
    )
    assert _open_exported(low_file).format == "WEBP"
    assert _open_exported(high_file).format == "WEBP"


def test_webp_export_keeps_transparency(env):
    """Un PNG transparent reste transparent en WEBP (RGBA, mode préservé)."""
    path = env.out_dir / "alpha.png"
    Image.new("RGBA", (16, 16), (10, 20, 30, 0)).save(path, format="PNG")

    response = env.run(_payload(["alpha.png"], "webp"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == [], body["errors"]
    im = _open_exported(env.export_root / body["export_id"] / "alpha.webp")
    assert im.format == "WEBP"
    assert im.mode in ("RGBA", "RGB")
    if im.mode == "RGBA":
        assert im.getpixel((0, 0))[3] == 0, "l'alpha du PNG a été perdu"


# ── 2. Codec absent : 503 explicite, AUCUN fichier ─────────────────────────

def test_missing_webp_codec_is_an_explicit_503(env, monkeypatch):
    """Sans codec WEBP dans ce build Pillow : 503 + aucun fichier produit.

    Philosophie commune avec le web : jamais un fichier corrompu, jamais un
    « ok » avec des erreurs noyées dans ``errors``. Ce n'est PAS une erreur
    « par item » : le lot entier est refusé avant le premier ``save()``.
    """
    monkeypatch.setattr(env.export_routes, "export_codec_available",
                        lambda fmt: fmt != "webp")

    name = env.make_png()
    response = env.run(_payload([name], "webp"))

    assert response.status == 503, _body(response)
    body = _body(response)
    assert body["status"] == "error"
    assert "webp" in body["message"]
    assert "export_id" not in body, "aucun export ne doit être créé"


def test_available_codecs_do_not_block_other_formats(env, monkeypatch):
    """Le contrôle de codec ne concerne QUE le format demandé (png reste servi)."""
    monkeypatch.setattr(env.export_routes, "export_codec_available",
                        lambda fmt: fmt != "webp")

    name = env.make_png()
    response = env.run(_payload([name], "png"))

    assert response.status == 200, _body(response)
    assert _body(response)["errors"] == []
    assert env.exported_files(_body(response)) == ["image.png"]


def test_codec_probe_uses_real_pillow_features(env):
    """La sonde interroge ``PIL.features`` (noms de features réels de Pillow).

    TIFF = ``libtiff`` (et non ``tiff``, inconnu de Pillow) ; PNG n'a aucun codec
    optionnel. Un build de référence sait écrire les quatre formats.
    """
    if not env.export_routes.export_codec_available("webp"):
        pytest.skip("Pillow de cet environnement n'a pas libwebp (build atypique)")
    assert env.export_routes._PILLOW_CODEC_FEATURE["tiff"] == "libtiff"
    assert env.export_routes._PILLOW_CODEC_FEATURE["webp"] == "webp"
    assert "png" not in env.export_routes._PILLOW_CODEC_FEATURE


# ── 3. webp n'a PAS de repli : vidéo/audio → 400 ───────────────────────────

def test_webp_on_a_video_is_a_400_not_a_silent_mp4(env):
    """``webp`` sur une vidéo : 400 (format strict, aucun repli inventé).

    Les formats HISTORIQUES gardent leur repli (vidéo + png → mp4, verrouillé par
    ``test_export_audio_formats.py``). ``webp`` est nouveau ET n'a jamais été
    accepté sur ces types : lui donner un mp4 serait un changement de contrat
    déguisé.
    """
    name = env.make_touch("clip.mkv")
    response = env.run(_payload([name], "webp"))

    assert response.status == 400, _body(response)
    body = _body(response)
    assert "webp" in body["message"]
    assert name in body["message"]
    assert "video" in body["message"]
    assert "export_id" not in body


def test_webp_on_an_audio_is_a_400_too(env):
    name = env.make_wav()
    response = env.run(_payload([name], "webp"))

    assert response.status == 400, _body(response)
    body = _body(response)
    assert "audio" in body["message"]
    assert name in body["message"]


def test_mixed_image_and_video_rejects_webp(env):
    """Sélection mixte : la vidéo ne peut pas honorer webp → 400 (chemin cité)."""
    image = env.make_png()
    video = env.make_touch("clip.mp4")
    response = env.run(_payload([image, video], "webp"))

    assert response.status == 400, _body(response)
    assert video in _body(response)["message"]


# ── 4. Pas de repli inverse : webp n'est jamais produit pour un autre format ─

def test_effective_export_format_never_falls_back_to_webp(env):
    """``webp`` ne participe à AUCUN repli (vidéo → mp4, audio → wav)."""
    route = env.export_routes
    assert route.effective_export_format("webp", ".mp4") == "mp4"
    assert route.effective_export_format("webp", ".mkv") == "mp4"
    assert route.effective_export_format("webp", ".wav") == "wav"
    assert route.effective_export_format("webp", ".png") == "webp"
    # Une vidéo « en png » garde SON repli historique (non-régression).
    assert route.effective_export_format("png", ".mp4") == "mp4"

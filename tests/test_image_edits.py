"""Portage Python du rendu d'édition — tests de la SPÉCIFICATION, cas calculés à la main.

PHASE B2 : ce fichier teste ``image_edits.py`` (module écrit, **NON BRANCHÉ**).
Chaque primitive est vérifiée sur des valeurs DÉRIVÉES À LA MAIN dans les
commentaires — pas sur la sortie du module lui-même, pas sur celle de la
brique — de sorte qu'une erreur de portage soit visible sans exécuter ``node``.

CE QUE CE FICHIER VERROUILLE (et le mutant correspondant)
  * arrondi HALF-UP partout, jamais ``round()`` (bancaire) ............... M7
  * table des poids de bandes, profil ``/127`` (127 → 128 = écart) ....... M1
  * ``pixelate`` : ``s = max(2, round(v))``, jamais ``floor`` ............ M2
  * feather appliqué AU MASQUE, avant le composite ...................... M3
  * recadrage appliqué EN DERNIER ....................................... M4
  * ``validate_edits`` rend les SIX codes stables, jamais d'exception
  * idempotence (aucune accumulation, entrée jamais mutée)
  * aucune dépendance tierce : ``math`` (stdlib) seulement ⇒ pas de numpy

Le fichier est IDENTIQUE dans les deux hôtes (web et pack) : le chemin du
module, celui de la brique vendue et celui du dépôt voisin sont DÉTECTÉS, ce
qui évite deux copies divergentes de la même preuve.
"""

import ast
import importlib.util
from pathlib import Path

import pytest

# ── Emplacements (détectés : web = backend/image_edits.py, pack = paquet) ──
_HERE = Path(__file__).resolve().parent
_ROOT = _HERE.parent
_MODULE_CANDIDATES = (
    _ROOT / "image_edits.py",                              # AI-Helper/backend/image_edits.py
    _ROOT / "holaf_image_viewer_backend" / "image_edits.py",  # ComfyUI-AI-Helper/holaf_image_viewer_backend/
)
MODULE_PATH = next((p for p in _MODULE_CANDIDATES if p.is_file()), None)
assert MODULE_PATH is not None, f"image_edits.py introuvable parmi {_MODULE_CANDIDATES}"


def _load_module():
    spec = importlib.util.spec_from_file_location("image_edits_under_test", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ie = _load_module()


# ── Utilitaires de test ────────────────────────────────────────────────
def rgba(*pixels):
    """Assemble des tuples ``(r,g,b,a)`` en ``bytearray`` RGBA."""
    out = bytearray()
    for px in pixels:
        out.extend(px)
    return out


def gradient_rgba(w, h):
    """Motif « gradient » de la brique (Rec.601 n'intervient pas ici).

    ``r = rdiv(x·255, w−1)``, ``g = rdiv(y·255, h−1)``,
    ``b = rdiv((x+y)·255, (w−1)+(h−1))``, alpha = 255.
    """
    out = bytearray()
    dx = w - 1
    dy = h - 1
    for y in range(h):
        for x in range(w):
            r = ie.rdiv(x * 255, dx) if dx else 0
            g = ie.rdiv(y * 255, dy) if dy else 0
            b = ie.rdiv((x + y) * 255, dx + dy) if (dx + dy) else 0
            out.extend((r, g, b, 255))
    return out


def pixel(buf, w, x, y):
    i = (y * w + x) * 4
    return tuple(buf[i:i + 4])


def crop(buf, w, h, x, y, cw, ch):
    out = bytearray()
    for row in range(ch):
        start = ((y + row) * w + x) * 4
        out.extend(buf[start:start + cw * 4])
    return out


# ═══════════════════════════════════════════════════════════════════════
# 1. ARITHMÉTIQUE — half-up, jamais d'arrondi bancaire (MUTANT M7)
# ═══════════════════════════════════════════════════════════════════════


def test_rdiv_is_half_up_and_never_bankers():
    """Division entière half-up (vers +∞), y compris sur les négatifs.

    1/2 = 0,5 → 1 ; 3/2 = 1,5 → 2 ; −1/2 = −0,5 → 0 ; −3/2 = −1,5 → −1.
    """
    assert ie.rdiv(1, 2) == 1
    assert ie.rdiv(3, 2) == 2
    assert ie.rdiv(-1, 2) == 0
    assert ie.rdiv(-3, 2) == -1
    assert ie.rdiv(5, 5) == 1
    assert ie.rdiv(0, 7) == 0
    assert ie.rdiv(2, 4) == 1          # 0,5 monte
    assert ie.rdiv(7, 0) == 0          # dénominateur nul : pas de division par zéro
    # Le piège : round() Python arrondit au pair pair — jamais utilisé ici.
    assert round(0.5) == 0 and round(1.5) == 2


def test_milli_is_half_up_not_bankers():
    """``milli`` = floor(v·1000 + 0,5) — un décimal .5 MONTE toujours.

    ``milli(0.0005) = 1`` alors que ``round(0.5) = 0`` (bancaire) et
    ``milli(1.0005) = 1001`` alors que ``round(1000.5) = 1000``.
    """
    assert ie.milli(0.0005) == 1
    assert ie.milli(1.0005) == 1001
    assert ie.milli(2.0005) == 2001
    assert ie.milli(1) == 1000
    assert ie.milli(0) == 0
    assert ie.milli(1.25) == 1250
    assert ie.milli(-0.0005) == 0      # floor(0,0) = 0
    assert ie.milli(None) == 0
    assert round(0.0005 * 1000) == 0   # l'arrondi bancaire donnerait 0
    assert round(1.0005 * 1000) == 1000


def test_px_is_half_up():
    """``px`` = floor(v + 0,5) : 4,5 → 5 (round() donnerait 4)."""
    assert ie.px(0.5) == 1
    assert ie.px(2.5) == 3
    assert ie.px(4.5) == 5
    assert ie.px(2.9) == 3
    assert ie.px(-0.4) == 0
    assert round(4.5) == 4             # bancaire : ne doit jamais servir


def test_clamp_int_bounds():
    assert ie.clamp_int(300, 0, 255) == 255
    assert ie.clamp_int(-7, 0, 255) == 0
    assert ie.clamp_int(128, 0, 255) == 128
    assert ie.clamp_int(float("nan"), 9, 255) == 9


def test_isqrt_is_exact():
    assert ie.isqrt(0) == 0
    assert ie.isqrt(16777216) == 4096          # 4096²
    assert ie.isqrt(18874368) == 4344          # 4344² = 18870036 ≤ n < 4345² = 18879025
    assert ie.isqrt(99) == 9


def test_luma_is_rec601_only():
    """Rec.601 : (299·r + 587·g + 114·b)/1000, half-up."""
    assert ie.luma(255, 0, 0) == 76           # 76245/1000 = 76,245 → 76
    assert ie.luma(0, 255, 0) == 150          # 149685/1000 = 149,685 → 150
    assert ie.luma(0, 0, 255) == 29           # 29070/1000 = 29,07 → 29
    assert ie.luma(255, 255, 255) == 255
    assert ie.luma(0, 0, 0) == 0
    assert ie.PARITY_SPEC["luma"] == {"coefficients": [299, 587, 114], "scale": 1000, "name": "rec601"}


def test_mix_channel_half_up_and_short_circuits():
    """m = 0 ⇒ base ; m = 255 ⇒ top ; sinon rdiv(base·(255−m) + top·m, 255)."""
    assert ie.mix_channel(100, 200, 0) == 100
    assert ie.mix_channel(100, 200, 255) == 200
    assert ie.mix_channel(100, 200, 128) == 150   # (12700+25600)/255 = 150,19 → 150


# ═══════════════════════════════════════════════════════════════════════
# 2. TABLE DES POIDS DE BANDES — profil /127 (MUTANT M1 : 127 → 128)
# ═══════════════════════════════════════════════════════════════════════


def test_zone_weight_table_shape_and_neutral_all():
    table = ie.ZONE_WEIGHTS
    assert set(table) == {"all", "shadows", "midtones", "highlights"}
    assert all(len(table[z]) == 256 for z in table)
    assert all(v == 255 for v in table["all"])
    assert ie.zone_weight(0, "inconnue") == 255   # bande inconnue ⇒ effet plein


def test_zone_weight_shadows_profile_127():
    """shadows : lum ≤ 127 → rdiv(255·(127−lum), 127), sinon 0.

    Frontières exactes : 0 → 255 ; 126 → rdiv(255,127) = 2 ; 127 → 0 ; 128 → 0.
    (Avec un profil /128, 127 donnerait 1 et 126 donnerait 1 : écart détecté.)
    """
    assert ie.zone_weight(0, "shadows") == 255
    assert ie.zone_weight(126, "shadows") == 2
    assert ie.zone_weight(127, "shadows") == 0
    assert ie.zone_weight(128, "shadows") == 0
    assert ie.zone_weight(255, "shadows") == 0


def test_zone_weight_highlights_profile_127():
    """highlights : lum < 128 → 0 ; sinon rdiv(255·(lum−128), 127)."""
    assert ie.zone_weight(127, "highlights") == 0
    assert ie.zone_weight(128, "highlights") == 0
    assert ie.zone_weight(129, "highlights") == 2      # rdiv(255,127) = 2
    assert ie.zone_weight(255, "highlights") == 255


def test_zone_weight_midtones_profile_63_65():
    """midtones : 0 sur [0,64[ et [192,255] ; /63 sur [64,127[ ; /65 sur [127,192[."""
    assert ie.zone_weight(63, "midtones") == 0
    assert ie.zone_weight(64, "midtones") == 0
    assert ie.zone_weight(65, "midtones") == 4          # rdiv(255,63) = 4
    assert ie.zone_weight(126, "midtones") == 251       # rdiv(255·62,63) = 251
    assert ie.zone_weight(127, "midtones") == 255       # rdiv(255·65,65)
    assert ie.zone_weight(128, "midtones") == 251       # rdiv(255·64,65) = 251
    assert ie.zone_weight(191, "midtones") == 4         # rdiv(255,65) = 4
    assert ie.zone_weight(192, "midtones") == 0


def test_zone_weight_table_matches_spec_formula():
    """La table entière est reconstruite indépendamment (formules de la spec)."""
    expected = {"all": [], "shadows": [], "midtones": [], "highlights": []}
    for l in range(256):  # noqa: E741
        expected["all"].append(255)
        expected["shadows"].append((255 * (127 - l) * 2 + 127) // (2 * 127) if l <= 127 else 0)
        if l < 64:
            expected["midtones"].append(0)
        elif l < 127:
            expected["midtones"].append((255 * (l - 64) * 2 + 63) // (2 * 63))
        elif l < 192:
            expected["midtones"].append((255 * (192 - l) * 2 + 65) // (2 * 65))
        else:
            expected["midtones"].append(0)
        expected["highlights"].append((255 * (l - 128) * 2 + 127) // (2 * 127) if l >= 128 else 0)
    for zone in expected:
        assert list(ie.ZONE_WEIGHTS[zone]) == expected[zone], f"table « {zone} » divergente"


# ═══════════════════════════════════════════════════════════════════════
# 3. PASSE TONALE — masque sur l'ENTRÉE de la passe
# ═══════════════════════════════════════════════════════════════════════


def test_brightness_pass_hand_computed():
    """brightness 1,5 sur (100, 20, 3) : 150 ; 30 ; 3·1,5 = 4,5 → 5 (half-up).

    L'alpha est TRANSPORTÉ tel quel (77).
    """
    src = rgba((100, 20, 3, 77))
    out = ie.apply_tonal_passes(src, 1, 1, [{"type": "brightness", "zone": "all", "value": 1.5}])
    assert tuple(out) == (150, 30, 5, 77)


def test_brightness_half_up_case():
    """3 × 1,5 = 4,5 → 5 (half-up) ; un floor donnerait 4."""
    out = ie.apply_tonal_passes(rgba((0, 0, 3, 255)), 1, 1,
                                [{"type": "brightness", "zone": "all", "value": 1.5}])
    assert out[2] == 5


def test_contrast_pass_pivot_128_hand_computed():
    """contrast 2 à pivot FIXE 128 : top = 128 + (c − 128) ; 100 → 72 ; 200 → 255."""
    src = rgba((100, 128, 200, 255))
    out = ie.apply_tonal_passes(src, 1, 1, [{"type": "contrast", "zone": "all", "value": 2}])
    assert tuple(out) == (72, 128, 255, 255)   # 128 + (−28) = 100 → non : voir ci-dessous


def test_contrast_pivot_is_128_not_image_mean():
    """Le pivot est 128 : un gris uniforme 100 reste 100 à contraste 1."""
    out = ie.apply_tonal_passes(rgba((100, 100, 100, 255)), 1, 1,
                                [{"type": "contrast", "zone": "all", "value": 1}])
    assert tuple(out) == (100, 100, 100, 255)


def test_saturation_pass_rec601_hand_computed():
    """saturation 0 : tout canal → luma Rec.601 (gris) ; (255,0,0) → 76 partout."""
    out = ie.apply_tonal_passes(rgba((255, 0, 0, 255)), 1, 1,
                                [{"type": "saturation", "zone": "all", "value": 0}])
    assert tuple(out) == (76, 76, 76, 255)


def test_saturation_pass_identity_at_one():
    src = rgba((10, 200, 60, 255))
    out = ie.apply_tonal_passes(src, 1, 1, [{"type": "saturation", "zone": "all", "value": 1}])
    assert out == src                          # neutre : aucune passe


def test_hue_shift_integer_hsv_hand_computed():
    """Rotation HSV entière : 120° sur du rouge pur donne du vert pur."""
    assert ie.hue_shift(255, 0, 0, 120) == (0, 255, 0)
    assert ie.hue_shift(255, 0, 0, 0) == (255, 0, 0)
    assert ie.hue_shift(255, 0, 0, 30) == (255, 128, 0)     # x = rdiv(255·128,256) = 128
    assert ie.hue_shift(0, 255, 0, 120) == (0, 0, 255)
    # Pixel achromatique : INCHANGÉ, quel que soit l'angle.
    assert ie.hue_shift(128, 128, 128, 45) == (128, 128, 128)
    assert ie.hue_shift(0, 0, 0, 180) == (0, 0, 0)


def test_hue_shift_table_has_360_entries():
    assert len(ie.HUE_SHIFT_TABLE) == 360
    assert ie.HUE_SHIFT_TABLE[0] == 0
    assert ie.HUE_SHIFT_TABLE[60] == 256        # 60·1536/360
    assert ie.HUE_SHIFT_TABLE[359] == 1532      # rdiv(551424,360) = 1531,73 → 1532


def test_band_mask_reads_pass_input_not_current_pixel():
    """Sémantique « entrée de la passe » : après une 1re passe qui éclaircit,
    la 2e passe lit encore l'image d'ENTRÉE pour calculer son poids de bande.

    Un pixel sombre (lum 0) éclairci une première fois à 255 resterait, s'il
    était relu, dans la bande « highlights » (poids 255) ; relu sur l'entrée,
    il est en « shadows » (poids 255 aussi) — on prend donc un cas DISCRIMINANT :
    luminance d'entrée 70 (bande midtones, poids rdiv(255·6,63) = 24).
    """
    src = rgba((70, 70, 70, 255))
    passes = [
        {"type": "brightness", "zone": "highlights", "value": 2},   # poids 0 sur l'entrée ⇒ no-op
        {"type": "brightness", "zone": "midtones", "value": 2},
    ]
    out = ie.apply_tonal_passes(src, 1, 1, passes)
    # 1re passe : poids highlights(lum 70) = 0 ⇒ pixel intact (70).
    # 2e passe : poids midtones(lum 70) = rdiv(255·6,63) = 24 ; top = 140 ;
    #            out = rdiv(70·(255−24) + 140·24, 255) = rdiv(16170 + 3360, 255).
    assert out[0] == 77                        # 19530/255 = 76,58 → 77
    assert out[0] == ie.rdiv(70 * (255 - 24) + 140 * 24, 255)


# ═══════════════════════════════════════════════════════════════════════
# 4. BOX BLUR ENTIER (R,G,B seuls, bords répliqués)
# ═══════════════════════════════════════════════════════════════════════


def test_box_blur_rgba_3x3_vertical_gradient():
    """Dégradé vertical 0/90/180, k = 3, bords répliqués.

    Passe H : chaque ligne est constante ⇒ moyenne = la valeur (3v+1)//3 = v.
    Passe V : y=0 → (0+0+90)/3 = 30 ; y=1 → (0+90+180)/3 = 90 ; y=2 → (90+180+180)/3 = 150.
    """
    src = bytearray()
    for y in range(3):
        for _ in range(3):
            src.extend((y * 90, 200, 10, 100 + y))
    out = ie.box_blur_rgba(src, 3, 3, 3)
    assert [pixel(out, 3, x, 0)[0] for x in range(3)] == [30, 30, 30]
    assert [pixel(out, 3, x, 1)[0] for x in range(3)] == [90, 90, 90]
    assert [pixel(out, 3, x, 2)[0] for x in range(3)] == [150, 150, 150]
    # G constant ⇒ inchangé ; alpha TRANSPORTÉ tel quel (jamais flouté).
    assert [pixel(out, 3, 0, y)[1] for y in range(3)] == [200, 200, 200]
    assert [pixel(out, 3, 0, y)[3] for y in range(3)] == [100, 101, 102]


def test_box_blur_rgba_kernel_one_is_identity_and_no_mutation():
    src = rgba((1, 2, 3, 4), (5, 6, 7, 8))
    out = ie.box_blur_rgba(src, 2, 1, 1)
    assert out == src                         # k ≤ 1 ⇒ copie
    assert src == rgba((1, 2, 3, 4), (5, 6, 7, 8))   # entrée JAMAIS mutée


def test_box_blur_gray_hand_computed():
    """Masque [0,0,255,255], k = 3 : x=1 → (255+1)//3 = 85 ; x=2 → (510+1)//3 = 170."""
    assert list(ie.box_blur_gray(bytes([0, 0, 255, 255]), 4, 1, 3)) == [0, 85, 170, 255]
    assert list(ie.box_blur_gray(bytes([0, 0, 255, 255]), 4, 1, 1)) == [0, 0, 255, 255]


def test_blur_and_feather_kernels():
    assert ie.blur_kernel(0) == 1
    assert ie.blur_kernel(0.5) == 3            # px(0,5) = 1 (half-up)
    assert ie.blur_kernel(1) == 3
    assert ie.blur_kernel(60) == 101           # 121 borné au noyau maximal
    assert ie.feather_kernel(0) == 1
    assert ie.feather_kernel(0.5) == 3
    assert ie.feather_kernel(40) == 63         # 81 borné à 63


# ═══════════════════════════════════════════════════════════════════════
# 5. VIGNETTE ANALYTIQUE (coin théorique), PIXELATE (MUTANT M2), SHARPEN
# ═══════════════════════════════════════════════════════════════════════


def test_vignette_corner_hand_computed():
    """Coin (1,0) d'un dégradé 4×4, intensité 1, calculé à la main :

    qx = 2·1+1−4 = −1, qy = −3 ; ux = 16777216/16 = 1048576 ; uy = 9·16777216/16 = 9437184
    d = isqrt(10485760) = 3238
    a = rdiv((3238−2253)·255, 3686) = rdiv(251175, 3686) = 68
    m = clamp(rdiv(1000·68·7, 10000)) = rdiv(476000, 10000) = 48
    out_r = rdiv(85·207, 255) = 69 ; out_b = rdiv(43·207, 255) = 35
    """
    out = ie.vignette(bytearray(gradient_rgba(4, 4)), 4, 4, 1)
    assert pixel(out, 4, 1, 0) == (69, 0, 35, 255)
    assert pixel(out, 4, 0, 0) == (0, 0, 0, 255)


def test_vignette_leaves_center_untouched():
    """d = 0 ⇒ m = 0 : le centre (ici l'unique pixel d'une image 1×1) est INTACT."""
    src = bytearray((7, 8, 9, 200))
    assert tuple(ie.vignette(src, 1, 1, 1)) == (7, 8, 9, 200)


def test_vignette_zero_intensity_is_identity():
    src = gradient_rgba(4, 4)
    assert ie.vignette(bytearray(src), 4, 4, 0) == src


def test_pixelate_block_size_uses_round_not_floor():
    """MUTANT M2 : ``s = max(2, round(v))`` — pour 2,5 le bloc vaut 3, pas 2.

    Image 4×4 aux valeurs 0..15 : avec s = 3 les blocs sont [[0,1,2],[4,5,6],[8,9,10]]
    (bord droit tronqué) ; avec s = 2 (floor) ils seraient de 2×2 ⇒ sortie différente.
    """
    src = bytearray()
    for v in range(16):
        src.extend((v, v, v, 255))          # R = y·4 + x
    out = ie.pixelate(src, 4, 4, 2.5)
    assert pixel(out, 4, 0, 0)[0] == 0
    assert pixel(out, 4, 2, 2)[0] == 0          # (2,2) appartient au bloc (0,0)
    assert pixel(out, 4, 1, 1)[0] == 0
    assert pixel(out, 4, 0, 3)[0] == 12         # y=3 → bloc de bord y=3 (tronqué), x=0 ⇒ 12
    # La preuve NOMMÉE du noyau : px(2,5) = 3 alors qu'un floor donnerait 2.
    assert ie.px(2.5) == 3


def test_pixelate_representative_is_top_left_and_edges_truncated():
    src = bytearray()
    for y in range(4):
        for x in range(4):
            src.extend((x * 16 + y, 0, 0, 255))
    out = ie.pixelate(src, 4, 4, 3)
    assert pixel(out, 4, 0, 0)[0] == 0        # représentant (0,0) = 0
    assert pixel(out, 4, 2, 2)[0] == 0        # dans le bloc (0,0) : AUCUNE moyenne
    assert pixel(out, 4, 3, 0)[0] == 48       # bloc de bord (x=3) : représentant (3,0) = 3·16
    assert pixel(out, 4, 3, 3)[0] == 51       # représentant (3,3) = 3·16+3


def test_sharpen_unsharp_without_threshold_hand_computed():
    """Unsharp box 3×3, sans seuil, F = milli(min(3, v)).

    Image 2×1 (100, 140) : blur H ⇒ x=0: (100+100+140+1)//3 = 113 ;
    x=1: (100+140+140+1)//3 = 127 ; blur V sur h=1 ⇒ inchangé.
    F = 1000 ⇒ out = c + (c − B) : 100 + (−13) = 87 ; 140 + 13 = 153.
    """
    src = rgba((100, 0, 0, 255), (140, 0, 0, 255))
    out = ie.sharpen(src, 2, 1, 1)
    assert [pixel(out, 2, x, 0)[0] for x in range(2)] == [87, 153]
    assert [pixel(out, 2, x, 0)[3] for x in range(2)] == [255, 255]


def test_sharpen_has_no_threshold():
    """Un écart de 1 LSB DOIT être renforcé : (100,103) → (99,104), pas (100,103)."""
    out = ie.sharpen(rgba((100, 0, 0, 255), (103, 0, 0, 255)), 2, 1, 1)
    assert [pixel(out, 2, x, 0)[0] for x in range(2)] == [99, 104]


def test_sharpen_amount_is_capped_at_three():
    """F = milli(min(3, v)) : v = 3 ⇒ ×3 ; v = 9 ⇒ ×3 aussi."""
    src = rgba((100, 0, 0, 255), (140, 0, 0, 255))
    trois = [pixel(ie.sharpen(src, 2, 1, 3), 2, x, 0)[0] for x in range(2)]
    neuf = [pixel(ie.sharpen(src, 2, 1, 9), 2, x, 0)[0] for x in range(2)]
    assert trois == [61, 179]
    assert neuf == trois


def test_sharpen_zero_is_identity_copy():
    src = rgba((100, 0, 0, 255))
    out = ie.sharpen(src, 1, 1, 0)
    assert out == src and out is not src


# ═══════════════════════════════════════════════════════════════════════
# 6. COMPOSITE PAR MASQUE — feather AU MASQUE (MUTANT M3)
# ═══════════════════════════════════════════════════════════════════════


def test_composite_mask_hand_computed():
    """``composite_mask(segment, base, masque)`` : m = 0 ⇒ BASE, m = 255 ⇒ SEGMENT."""
    base = rgba((10, 20, 30, 255), (200, 100, 50, 255))
    top = rgba((250, 250, 250, 255), (0, 0, 0, 128))
    assert tuple(ie.composite_mask(top, base, bytes([0, 255]), 2, 1, 0)) == (
        10, 20, 30, 255,             # m = 0 ⇒ la base est conservée
        0, 0, 0, 128,                # m = 255 ⇒ le segment passe tel quel
    )
    # m = 128 : rdiv(base·127 + top·128, 255) canal par canal.
    assert tuple(ie.composite_mask(top, base, bytes([128, 128]), 2, 1, 0)) == (
        130, 135, 140, 255,          # (1270+32000)/255 = 130 ; (2540+32000)/255 = 135 ; (3810+32000)/255 = 140
        100, 50, 25, 191,            # (25400)/255 = 99,6 → 100 ; (6350)/255 = 24,9 → 25 ; alpha 191
    )


def test_feather_blurs_the_mask_kernel_and_values():
    """Masque [0,0,255,255] avec feather 2 px ⇒ noyau 5 ⇒ masque [51,102,153,204].

    Calcul : x=0 → (0+0+0+0+255+2)//5 = 51 ; x=1 → (510+2)//5 = 102 ;
    x=2 → (765+2)//5 = 153 ; x=3 → (1020+2)//5 = 204 (bord droit répliqué).
    """
    mask = bytes([0, 0, 255, 255])
    k = ie.feather_kernel(2)
    assert k == 5
    assert list(ie.box_blur_gray(mask, 4, 1, k)) == [51, 102, 153, 204]


def test_feather_is_applied_to_the_mask_before_composite():
    """MUTANT M3 : le feather floute le MASQUE (avant), jamais le RÉSULTAT (après).

    Base = dégradé 8×8, segment = gris 250, masque = moitié gauche.
    Deux vérifications :
      * ``composite(feather)`` == ``composite(avec le masque FLOUTÉ, feather 0)`` ;
      * et c'est DIFFÉRENT de ``box_blur(composite(sans feather))`` — l'ordre
        inverse (feather après le composite) change les valeurs.
    """
    w = h = 8
    base = gradient_rgba(w, h)
    top = bytearray()
    for _ in range(w * h):
        top.extend((250, 250, 250, 255))
    mask = bytes(255 if x < 4 else 0 for y in range(h) for x in range(w))
    k = ie.feather_kernel(2)
    got = ie.composite_mask(top, base, mask, w, h, 2)
    assert got == ie.composite_mask(top, base, ie.box_blur_gray(mask, w, h, k), w, h, 0), \
        "le composite doit voir le masque FLOUTÉ (feather au masque)"
    after = ie.box_blur_rgba(ie.composite_mask(top, base, mask, w, h, 0), w, h, k)
    assert got != after, "feather appliqué APRÈS le composite (MUTANT M3)"


def test_render_feather_is_applied_to_the_mask_not_to_the_result():
    """MUTANT M3 au niveau du RENDU : le feather d'un segment masqué porte sur le
    MASQUE, jamais sur l'image composée.

    Vérifié sur une pipeline réelle (masque + passe tonale) :
      * ``render(..., feather 2)`` == composite du segment sur l'entrée à travers
        le masque FLOUTÉ ;
      * et c'est DIFFÉRENT de « composite sans feather, puis flou du résultat ».
    """
    w = h = 8
    src = gradient_rgba(w, h)
    mask = bytes(255 if x < 4 else 0 for y in range(h) for x in range(w))
    tonal = {"v": 2, "controls": [{"id": "c_1", "type": "brightness", "zones": {"all": 1.6}}]}
    edits = {"v": 2, "controls": [
        {"id": "m_1", "type": "mask", "value": 2, "file": "edit/m.png"},
        {"id": "c_1", "type": "brightness", "zones": {"all": 1.6}},
    ]}
    out = ie.render(src, w, h, edits, {"edit/m.png": {"gray": mask, "w": w, "h": h}})["rgba"]
    segment = ie.render(src, w, h, tonal)["rgba"]
    k = ie.feather_kernel(2)
    assert out == ie.composite_mask(segment, src, ie.box_blur_gray(mask, w, h, k), w, h, 0), \
        "le rendu doit composer à travers le masque FLOUTÉ (feather au masque)"
    after = ie.box_blur_rgba(ie.composite_mask(segment, src, mask, w, h, 0), w, h, k)
    assert out != after, "feather appliqué APRÈS le composite dans render (MUTANT M3)"


def test_composite_mask_rejects_short_mask():
    with pytest.raises(ValueError):
        ie.composite_mask(rgba((1, 2, 3, 255)), rgba((0, 0, 0, 255)), bytes([255]), 2, 1, 0)


# ═══════════════════════════════════════════════════════════════════════
# 7. RECADRAGE — entier, résolu sur l'image COMPLÈTE, appliqué EN DERNIER (M4)
# ═══════════════════════════════════════════════════════════════════════


def test_resolve_crop_integer_rectangle():
    assert ie.resolve_crop({"crop": {"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5}}, 8, 8) == \
        {"x": 2, "y": 2, "w": 4, "h": 4}
    assert ie.resolve_crop({}, 8, 8) == {"x": 0, "y": 0, "w": 8, "h": 8}
    # Bornage : x ≤ W−1, largeur ≥ 1 et ≤ W−x.
    assert ie.resolve_crop({"crop": {"x": 0.99, "y": 0, "w": 0.99, "h": 1}}, 8, 8) == \
        {"x": 7, "y": 0, "w": 1, "h": 8}


def test_crop_applied_last():
    """MUTANT M4 : recadrer AVANT les contrôles change la géométrie de la vignette.

    Vérifié dans les deux sens :
      * ``contrôles puis crop`` == crop du rendu COMPLET ;
      * ≠ ``crop puis contrôles`` (vignette recentrée sur le cadre).
    """
    src = gradient_rgba(8, 8)
    edits = {"v": 2, "controls": [{"id": "c_1", "type": "vignette", "value": 1}]}
    full = ie.render(src, 8, 8, edits)["rgba"]
    expected = crop(full, 8, 8, 2, 2, 4, 4)

    both = ie.render(src, 8, 8, dict(edits, crop={"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5}))
    assert both["w"] == 4 and both["h"] == 4
    assert both["rgba"] == expected

    inverted = ie.render(crop(src, 8, 8, 2, 2, 4, 4), 4, 4, edits)["rgba"]
    assert both["rgba"] != inverted


# ═══════════════════════════════════════════════════════════════════════
# 8. SCHÉMA — migration idempotente, validation, codes stables
# ═══════════════════════════════════════════════════════════════════════


def test_normalize_edits_migrates_v1_and_keeps_value():
    v1 = {"controls": [{"id": "c_1", "type": "brightness", "value": 1.5, "range": "shadows"}]}
    out = ie.normalize_edits(v1)
    assert out["v"] == 2
    assert out["controls"][0]["zones"] == {"all": 1, "shadows": 1.5, "midtones": 1, "highlights": 1}
    assert "value" not in out["controls"][0] and "range" not in out["controls"][0]
    # Un `range` inconnu retombe sur « all » : la valeur n'est jamais perdue.
    unknown = ie.normalize_edits({"controls": [{"id": "c_1", "type": "hue", "value": 30, "range": "nope"}]})
    assert unknown["controls"][0]["zones"]["all"] == 30


def test_normalize_edits_is_idempotent_and_does_not_mutate():
    state = {"controls": [{"id": "c_1", "type": "contrast", "zones": {"all": 1.2}}], "crop": {"x": 0, "y": 0, "w": 1, "h": 1}}
    snapshot = {"controls": [{"id": "c_1", "type": "contrast", "zones": {"all": 1.2}}], "crop": {"x": 0, "y": 0, "w": 1, "h": 1}}
    once = ie.normalize_edits(state)
    twice = ie.normalize_edits(once)
    assert once == twice, "la migration v1 → v2 doit être IDEMPOTENTE"
    assert state == snapshot, "l'entrée ne doit jamais être mutée"


def test_normalize_edits_flat_legacy_format():
    flat = {"brightness": 1.3, "brightnessRange": "highlights", "blur": 4}
    out = ie.normalize_edits(flat)
    assert out["v"] == 2
    types = [c["type"] for c in out["controls"]]
    assert types == ["brightness"]            # seul un type tonal plat est converti
    assert out["controls"][0]["zones"]["highlights"] == 1.3
    assert "brightness" not in out and "brightnessRange" not in out


def test_validate_edits_codes_are_exact():
    assert tuple(ie.VALIDATION_CODES) == (
        "too_many_controls", "unknown_type", "out_of_bounds", "bad_crop",
        "duplicate_id", "mask_ref_unknown",
    )


def test_validate_edits_accepts_a_valid_state():
    ok = ie.validate_edits({
        "v": 2,
        "controls": [
            {"id": "c_1", "type": "brightness", "zones": {"all": 1.2}},
            {"id": "c_2", "type": "blur", "value": 4},
            {"id": "m_1", "type": "mask", "value": 2, "file": "edit/mask.png"},
        ],
        "crop": {"x": 0, "y": 0, "w": 0.5, "h": 0.5},
    }, {"w": 8, "h": 8, "maskIds": ["edit/mask.png"]})
    assert ok == {"ok": True, "errors": []}


def _codes(state, opts=None):
    return [e["code"] for e in ie.validate_edits(state, opts)["errors"]]


def test_validate_edits_code_unknown_type():
    assert _codes({"controls": [{"id": "c_1", "type": "flou", "value": 1}]}) == ["unknown_type"]


def test_validate_edits_code_out_of_bounds():
    codes = _codes({"controls": [{"id": "c_1", "type": "brightness", "zones": {"all": 9}}]})
    assert codes == ["out_of_bounds"]
    assert _codes({"controls": [{"id": "c_1", "type": "blur", "value": 500}]}) == ["out_of_bounds"]
    assert _codes({"controls": [{"type": "blur", "value": 1}]}) == ["out_of_bounds"]      # id manquant


def test_validate_edits_code_too_many_controls():
    controls = [{"id": f"c_{i}", "type": "blur", "value": 1} for i in range(33)]
    assert "too_many_controls" in _codes({"controls": controls})
    masks = [{"id": f"m_{i}", "type": "mask", "value": 0, "file": f"m{i}.png"} for i in range(9)]
    assert "too_many_controls" in _codes({"controls": masks})


def test_validate_edits_code_bad_crop():
    assert _codes({"controls": [], "crop": {"x": -0.5, "y": 0, "w": 1, "h": 1}}) == ["bad_crop"]
    assert _codes({"controls": [], "crop": {"x": 0, "y": 0, "w": 0, "h": 1}}) == ["bad_crop"]
    assert _codes({"controls": [], "crop": "quart"}) == ["bad_crop"]


def test_validate_edits_code_duplicate_id():
    state = {"controls": [
        {"id": "c_1", "type": "blur", "value": 1},
        {"id": "c_1", "type": "blur", "value": 2},
    ]}
    assert _codes(state) == ["duplicate_id"]


def test_validate_edits_code_mask_ref_unknown():
    assert _codes({"controls": [{"id": "m_1", "type": "mask", "value": 0}]}) == ["mask_ref_unknown"]
    assert _codes({"controls": [{"id": "m_1", "type": "mask", "value": 0, "file": "a.png"}]},
                  {"maskIds": ["b.png"]}) == ["mask_ref_unknown"]


def test_validate_edits_never_raises_on_garbage():
    for garbage in (None, 42, "x", [], {"controls": "non"}, {"controls": [None]}):
        result = ie.validate_edits(garbage)
        assert set(result) == {"ok", "errors"}
        assert result["ok"] is False


# ═══════════════════════════════════════════════════════════════════════
# 9. RENDU — ordre, segments, idempotence, avertissements
# ═══════════════════════════════════════════════════════════════════════


def test_render_identity_keeps_every_byte():
    src = gradient_rgba(4, 4)
    out = ie.render(src, 4, 4, {"v": 2, "controls": []})
    assert out["rgba"] == src and out["w"] == 4 and out["h"] == 4
    assert out["warnings"] == []


def test_render_does_not_mutate_input_and_repeats_identically():
    src = gradient_rgba(8, 8)
    snapshot = bytes(src)
    edits = {"v": 2, "controls": [
        {"id": "c_1", "type": "brightness", "zones": {"all": 1.4, "shadows": 0.7}},
        {"id": "c_2", "type": "blur", "value": 1},
    ]}
    first = ie.render(src, 8, 8, edits)
    second = ie.render(src, 8, 8, edits)
    assert bytes(src) == snapshot, "render ne doit jamais muter l'entrée"
    assert first["rgba"] == second["rgba"], "le rendu doit être déterministe"
    # Idempotence « à zéro édition » : réappliquer une édition vide ne bouge rien.
    again = ie.render(first["rgba"], first["w"], first["h"], {"v": 2, "controls": []})
    assert again["rgba"] == first["rgba"]


def test_render_tonal_passes_before_spatial():
    """L'ordre tonal → spatial est NORMATIF (indépendant du rang dans le fichier).

    Ici le spatial est déclaré AVANT le tonal : la sortie doit être identique à
    celle du même fichier où le tonal précède le spatial.
    """
    src = gradient_rgba(8, 8)
    spatial_first = {"v": 2, "controls": [
        {"id": "c_1", "type": "blur", "value": 1},
        {"id": "c_2", "type": "brightness", "zones": {"all": 1.3}},
    ]}
    tonal_first = {"v": 2, "controls": [
        {"id": "c_2", "type": "brightness", "zones": {"all": 1.3}},
        {"id": "c_1", "type": "blur", "value": 1},
    ]}
    assert ie.render(src, 8, 8, spatial_first)["rgba"] == ie.render(src, 8, 8, tonal_first)["rgba"]


def test_render_segment_without_mask_is_global_and_missing_mask_warns():
    src = gradient_rgba(4, 4)
    edits = {"v": 2, "controls": [
        {"id": "m_1", "type": "mask", "value": 0, "file": "edit/absent.png"},
        {"id": "c_1", "type": "brightness", "zones": {"all": 1.5}},
    ]}
    out = ie.render(src, 4, 4, edits)
    # Masque absent ⇒ segment appliqué GLOBALEMENT, avec un avertissement nommé.
    assert [w["code"] for w in out["warnings"]] == ["mask_unresolved"]
    assert out["warnings"][0]["path"] == "m_1"
    global_ = ie.render(src, 4, 4, {"v": 2, "controls": [
        {"id": "c_1", "type": "brightness", "zones": {"all": 1.5}},
    ]})
    assert out["rgba"] == global_["rgba"]


def test_render_mask_segment_composites_over_segment_input():
    """Le masque d'utilisateur est lu sur l'ENTRÉE du segment (avant ses passes)."""
    src = gradient_rgba(4, 4)
    mask = bytes([255, 0, 255, 0] * 4)
    edits = {"v": 2, "controls": [
        {"id": "m_1", "type": "mask", "value": 0, "file": "edit/m.png"},
        {"id": "c_1", "type": "brightness", "zones": {"all": 2}},
    ]}
    out = ie.render(src, 4, 4, edits, {"edit/m.png": {"gray": mask, "w": 4, "h": 4}})
    edited = ie.render(src, 4, 4, {"v": 2, "controls": [
        {"id": "c_1", "type": "brightness", "zones": {"all": 2}},
    ]})["rgba"]
    expected = ie.composite_mask(edited, src, mask, 4, 4, 0)
    assert out["rgba"] == expected


def test_render_rejects_bad_dimensions():
    with pytest.raises(ValueError):
        ie.render(b"\x00\x00\x00\xff", 2, 2, {"v": 2, "controls": []})
    with pytest.raises(ValueError):
        ie.render(b"", 0, 0, {"v": 2, "controls": []})


# ═══════════════════════════════════════════════════════════════════════
# 10. DÉPENDANCES — aucune (numpy inutile : la spec est entièrement entière)
# ═══════════════════════════════════════════════════════════════════════


def test_module_imports_only_the_standard_library():
    """PREUVE que ``numpy`` n'est pas nécessaire : la spec est 100 % entière.

    Analyse AST des imports : seuls ``__future__`` et ``math`` (stdlib, pour
    ``isqrt`` exact et ``isfinite``) sont autorisés. Toute dépendance tierce
    (numpy, PIL…) ferait échouer ce test — et il n'y en a aucune.
    """
    source = MODULE_PATH.read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                imported.add(node.module.split(".")[0])
    assert imported <= {"math", "__future__"}, f"imports non stdlib : {sorted(imported - {'math', '__future__'})}"
    # Contrôle lexical complémentaire (une instruction d'import, pas une mention
    # dans la documentation : le module DIT explicitement qu'il n'utilise pas numpy).
    assert "import numpy" not in source and "from numpy" not in source

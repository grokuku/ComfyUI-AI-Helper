"""Rendu d'édition d'image — portage Python NORMATIF de la brique ``imageeditor``.

SOURCE DE VÉRITÉ : ``holaf-lib/js/holaf-image-editor.js`` (v0.1.1), copie vendue
``vendor/holaf/holaf-image-editor.js``. Ce module n'invente RIEN : il applique la
spécification normative de la brique, à la lettre, pour atteindre **0 LSB** de
parité avec elle (cf. ``PARITY_SPEC`` et les 220 cas de
``tests/fixtures/image-editor.parity.v1.json``).

⚠️ CE MODULE N'EST BRANCHÉ NULLE PART (phase B2) : aucune route, aucun worker,
aucune fonction existante ne l'importe. Il est écrit, testé et laissé inerte
pour PROUVER la parité JS ↔ Python AVANT toute bascule. Le branchement (remplacer
``apply_edits_to_image`` côté pack, le rendu serveur côté web) est une phase
ULTÉRIEURE.

PÉRIMÈTRE (volontairement identique à celui de la brique)
    Entrées/sorties = TABLEAUX d'octets RGBA (``bytes``/``bytearray``) + dimensions
    entières. Ce module NE charge AUCUN fichier, NE décode AUCUN PNG de masque,
    NE fait AUCUN transport, NE connaît AUCUN schéma de stockage : l'hôte fournit
    les pixels et les masques déjà décodés, exactement comme la brique.

ARITHMÉTIQUE (une seule règle, aucun flottant après la conversion en millièmes)
    * arrondi HALF-UP (vers +∞) partout, via :func:`rdiv` (division euclidienne +
      retenue) — JAMAIS ``round()``, dont l'arrondi bancaire (half-to-even)
      diverge de la brique sur les valeurs .5 ;
    * clamp [0, 255] sur toute sortie de canal ;
    * les décimaux du ``.edt`` sont convertis UNE FOIS en millièmes par
      :func:`milli` (``floor(v·1000 + 0.5)``) ; au-delà, tout est entier ;
    * l'image est MATÉRIALISÉE en ``uint8`` après CHAQUE passe (aucun flottant ne
      traverse deux passes).

DÉPENDANCES : ``math`` (stdlib) uniquement — ``isqrt`` exact et ``isfinite``.
Pas de ``numpy`` : la spécification est ENTIÈREMENT entière (voir le test de
parité, qui vérifie qu'aucun module tiers n'est importé).

CONVENTIONS DE NOMMAGE : noms ``snake_case`` Python, mais un pour un avec les
exports de la brique (``zoneWeight`` → :func:`zone_weight`, ``applyTonalPasses``
→ :func:`apply_tonal_passes`, ``rotateHue`` → :func:`hue_shift`, …).
"""

from __future__ import annotations

import math

__all__ = [
    "VERSION",
    "EDIT_SCHEMA_VERSION",
    "ZONE_KEYS",
    "TONAL_TYPES",
    "SPATIAL_TYPES",
    "MASK_TYPE",
    "NEUTRAL_VALUES",
    "CONTROL_TYPES",
    "CONTROL_LIMITS",
    "VALIDATION_CODES",
    "ZONE_WEIGHTS",
    "HUE_SHIFT_TABLE",
    "PARITY_SPEC",
    "rdiv",
    "clamp_int",
    "milli",
    "px",
    "isqrt",
    "luma",
    "mix_channel",
    "zone_weight",
    "migrate_control",
    "normalize_edits",
    "validate_edits",
    "build_pipeline",
    "resolve_crop",
    "box_blur_rgba",
    "box_blur_gray",
    "blur_kernel",
    "feather_kernel",
    "hue_shift",
    "vignette",
    "pixelate",
    "sharpen",
    "apply_tonal_passes",
    "apply_spatial",
    "composite_mask",
    "render",
]

#: Version de la brique portée (celle de ``holaf-lib``).
VERSION = "0.1.1"

#: Version du schéma ``.edt`` portée par le champ ``v``.
EDIT_SCHEMA_VERSION = 2

#: Bandes de luminance, dans leur ordre d'application (normatif).
ZONE_KEYS = ("all", "shadows", "midtones", "highlights")

#: Contrôles TONAUX : quatre bandes de luminance, un modèle par pixel.
TONAL_TYPES = ("brightness", "contrast", "saturation", "hue")

#: Effets SPATIAUX : une valeur globale, appliqués après les passes tonales.
SPATIAL_TYPES = ("blur", "pixelate", "vignette", "sharpen")

#: Type de contrôle qui ouvre un segment masqué.
MASK_TYPE = "mask"

#: Valeurs NEUTRES par type tonal (clé de bande absente = neutre).
NEUTRAL_VALUES = {
    "brightness": 1,
    "contrast": 1,
    "saturation": 1,
    "hue": 0,
}

#: Définition des contrôles (bornes du MODÈLE, pas du curseur).
CONTROL_TYPES = (
    {"id": "brightness", "category": "basic", "model": "zones", "neutral": 1, "min": 0, "max": 2, "step": 0.01, "displayScale": 100, "unit": ""},
    {"id": "contrast", "category": "basic", "model": "zones", "neutral": 1, "min": 0, "max": 2, "step": 0.01, "displayScale": 100, "unit": ""},
    {"id": "saturation", "category": "color", "model": "zones", "neutral": 1, "min": 0, "max": 2, "step": 0.01, "displayScale": 100, "unit": ""},
    {"id": "hue", "category": "color", "model": "zones", "neutral": 0, "min": -180, "max": 180, "step": 1, "displayScale": 1, "unit": "°"},
    {"id": "blur", "category": "effects", "model": "value", "neutral": 0, "min": 0, "max": 50, "step": 0.5, "displayScale": 1, "unit": "px"},
    {"id": "pixelate", "category": "effects", "model": "value", "neutral": 2, "min": 2, "max": 64, "step": 1, "displayScale": 1, "unit": "px"},
    {"id": "vignette", "category": "effects", "model": "value", "neutral": 0, "min": 0, "max": 1, "step": 0.01, "displayScale": 100, "unit": "%"},
    {"id": "sharpen", "category": "effects", "model": "value", "neutral": 0, "min": 0, "max": 3, "step": 0.05, "displayScale": 100, "unit": "%"},
)

_CONTROL_BY_ID = {defn["id"]: defn for defn in CONTROL_TYPES}

#: Bornes dures (contrôles, masques, pixels) — identiques à la brique.
CONTROL_LIMITS = {
    "maxControls": 32,
    "maxMasks": 8,
    "maxMaskBytes": 2097152,
    "maxMaskSide": 4096,
    "maxEditPixels": 24000000,
}

#: Codes d'erreur STABLES rendus par :func:`validate_edits`.
VALIDATION_CODES = (
    "too_many_controls",
    "unknown_type",
    "out_of_bounds",
    "bad_crop",
    "duplicate_id",
    "mask_ref_unknown",
)


# ═══════════════════════════════════════════════════════════════════════════
# 1. ARITHMÉTIQUE ENTIÈRE
# ═══════════════════════════════════════════════════════════════════════════


def _is_num(value):
    """Vrai si la valeur est un nombre exploitable (hors ``bool``)."""
    if isinstance(value, bool):
        return False
    if not isinstance(value, (int, float)):
        return False
    return math.isfinite(value)


def rdiv(n, d):
    """Division entière arrondie HALF-UP (vers +∞), sans flottant.

    ``rdiv(1, 2) == 1`` (0,5 monte), ``rdiv(-3, 2) == -1`` (-1,5 monte) : c'est
    la règle UNIQUE de la brique, celle qui la distingue de ``round()`` Python.
    """
    if d < 0:
        n = -n
        d = -d
    if d == 0:
        return 0
    q = n // d
    r = n - q * d
    return q + 1 if 2 * r >= d else q


def clamp_int(v, lo, hi):
    """Clamp entier (une valeur non numérique retombe sur ``lo``)."""
    if not _is_num(v):
        return lo
    if v < lo:
        return lo
    if v > hi:
        return hi
    return v


def milli(v):
    """Conversion d'une valeur décimale en MILLIÈMES (half-up, une seule fois)."""
    if not _is_num(v):
        return 0
    return math.floor(v * 1000 + 0.5)


def px(v):
    """Conversion d'une valeur décimale en PIXELS entiers (half-up)."""
    if not _is_num(v):
        return 0
    return math.floor(v + 0.5)


def isqrt(n):
    """Racine carrée entière exacte (aucune imprécision possible)."""
    if not _is_num(n):
        return 0
    n = int(n)
    if n <= 0:
        return 0
    return math.isqrt(n)


def luma(r, g, b):
    """Luminance Rec.601 entière (0..255) — SEULE matrice de luminance."""
    return rdiv(299 * r + 587 * g + 114 * b, 1000)


def mix_channel(base, top, m):
    """Mélange entier ``base`` → ``top`` pondéré par ``m`` (0..255), half-up."""
    if m >= 255:
        return top
    if m <= 0:
        return base
    return rdiv(base * (255 - m) + top * m, 255)


# ═══════════════════════════════════════════════════════════════════════════
# 2. TABLE DES POIDS DE BANDES (256 entrées, générée une fois)
# ═══════════════════════════════════════════════════════════════════════════


def _build_zone_weight_table():
    all_w = [0] * 256
    shadows = [0] * 256
    midtones = [0] * 256
    highlights = [0] * 256
    for l in range(256):  # noqa: E741 — `l` = luminance, nom de la spec
        all_w[l] = 255
        shadows[l] = rdiv(255 * (127 - l), 127) if l <= 127 else 0
        if l < 64:
            midtones[l] = 0
        elif l < 127:
            midtones[l] = rdiv(255 * (l - 64), 63)
        elif l < 192:
            midtones[l] = rdiv(255 * (192 - l), 65)
        else:
            midtones[l] = 0
        highlights[l] = 0 if l < 128 else rdiv(255 * (l - 128), 127)
    return {
        "all": tuple(all_w),
        "shadows": tuple(shadows),
        "midtones": tuple(midtones),
        "highlights": tuple(highlights),
    }


#: Poids des quatre bandes, 256 entrées chacun (0..255), figés.
ZONE_WEIGHTS = _build_zone_weight_table()


def zone_weight(lum, zone):
    """Poids d'une bande pour une luminance entière (table de 256 entrées)."""
    table = ZONE_WEIGHTS.get(zone)
    if table is None:
        return 255
    value = math.floor(lum + 0.5) if _is_num(lum) else 0
    return table[clamp_int(value, 0, 255)]


# ═══════════════════════════════════════════════════════════════════════════
# 3. SPÉCIFICATION NORMATIVE SÉRIALISABLE (identique à ``PARITY_SPEC``)
# ═══════════════════════════════════════════════════════════════════════════

_VIG_SCALE = 4096                    # unité de distance
_VIG_INNER = 2253                    # rdiv(550·4096, 1000)
_VIG_SPAN = 3686                     # rdiv(900·4096, 1000)
_HUE_ANGLEDEN = 1536                 # unités par tour
_HUE_SECTOR = 256                    # 1536 / 6 secteurs de 60°
_BLUR_MAX_KERNEL = 101
_FEATHER_MAX_KERNEL = 63

#: Spécification NORMATIVE : tout ce qu'une autre implémentation doit reproduire
#: pour atteindre zéro LSB. Identique, champ pour champ, à ``PARITY_SPEC`` de la
#: brique (un test compare les deux dictionnaires, la fixture faisant foi).
PARITY_SPEC = {
    "specVersion": 1,
    "rounding": "half-up",
    "clamp": [0, 255],
    "bandMaskSemantic": "pass-input",
    "maskComposite": "out = base + (top - base) * m / 255 (rdiv, m ∈ 0..255)",
    "userMaskSemantic": "segment-input, feather on the mask",
    "zoneOrder": list(ZONE_KEYS),
    "tonalPassesBeforeSpatial": True,
    "luma": {"coefficients": [299, 587, 114], "scale": 1000, "name": "rec601"},
    "saturationMatrix": "rec601",
    "contrastPivot": 128,
    "hue": {
        "space": "hsv-integer",
        "unitsPerTurn": _HUE_ANGLEDEN,
        "unitsPerSector": _HUE_SECTOR,
        "shiftLutEntries": 360,
        "zeroChromaUnchanged": True,
    },
    "boxBlur": "(sum + k//2) // k, bords répliqués, séparable, R,G,B seuls",
    "blurKernel": "2*round(value)+1",
    "featherKernel": "2*round(feather)+1, borné à 63",
    "pixelate": "bloc = max(2, round(value)), représentant = pixel supérieur gauche",
    "vignette": {
        "inner": _VIG_INNER,
        "span": _VIG_SPAN,
        "scale": _VIG_SCALE,
        "factorCeil": 0.7,
        "intensityRange": [0, 1],
        "centerUntouched": True,
        "formula": "a = clamp(rdiv((d-2253)*255, 3686)); m = clamp(rdiv(I*a*7, 10000)); out = rdiv(c*(255-m), 255)",
    },
    "sharpen": "unsharp entier, rayon box 3x3, sans seuil, amount = min(3, value)",
    "cropApplied": "last",
    "cropRect": "integer",
    "alphaInTonalPasses": "unchanged",
    "alphaInBlur": "unchanged",
    "tolerance": {"maxAbsDiff": 0, "unit": "LSB", "scope": "all cases"},
    "structuralExceptions": [],
}

#: Décalage de teinte en 1/1536 de tour, table de 360 entrées (degrés).
HUE_SHIFT_TABLE = tuple(rdiv(deg * _HUE_ANGLEDEN, 360) for deg in range(360))


# ═══════════════════════════════════════════════════════════════════════════
# 4. SCHÉMA : migration et validation
# ═══════════════════════════════════════════════════════════════════════════


def _zones_of(ctrl):
    """Zones résolues d'un contrôle zonal (clé absente = neutre)."""
    ctrl = ctrl if isinstance(ctrl, dict) else {}
    type_ = ctrl.get("type")
    neutral = NEUTRAL_VALUES.get(type_, 0) if type_ in NEUTRAL_VALUES else 0
    src = ctrl.get("zones")
    out = {"all": neutral, "shadows": neutral, "midtones": neutral, "highlights": neutral}
    if isinstance(src, dict):
        for key in ZONE_KEYS:
            if _is_num(src.get(key)):
                out[key] = src[key]
        return out
    # v1 : {value, range} → zones[range] = value. Un `range` inconnu, vide ou non
    # chaîne retombe sur "all" (parité serveur) : la valeur n'est JAMAIS perdue.
    raw = ctrl.get("range")
    zone = raw if isinstance(raw, str) and raw in ZONE_KEYS else "all"
    if _is_num(ctrl.get("value")):
        out[zone] = ctrl["value"]
    return out


def migrate_control(ctrl):
    """Migration idempotente d'UN contrôle vers le schéma v2 (entrée non mutée)."""
    if not isinstance(ctrl, dict):
        return ctrl
    defn = _CONTROL_BY_ID.get(ctrl.get("type"))
    out = dict(ctrl)
    if defn and defn["model"] == "zones":
        out["zones"] = _zones_of(out)
        out.pop("value", None)
        out.pop("range", None)
        return out
    out.pop("range", None)
    if out.get("value") is None and defn:
        out["value"] = defn["neutral"]
    return out


#: Clés du format plat historique (v0), converties quand ``controls`` est absent.
_LEGACY_FLAT_TYPES = TONAL_TYPES


def normalize_edits(state):
    """Normalise un état d'édition complet vers le schéma v2 (IDEMPOTENT)."""
    if not isinstance(state, dict):
        return state
    out = dict(state)
    out["v"] = EDIT_SCHEMA_VERSION
    if isinstance(state.get("controls"), list):
        out["controls"] = [migrate_control(c) for c in state["controls"]]
        return out
    # Format plat historique : uniquement quand `controls` est ABSENT.
    flat = []
    for type_ in _LEGACY_FLAT_TYPES:
        if type_ not in state:
            continue
        flat.append({
            "id": f"c_{len(flat) + 1}",
            "type": type_,
            "value": state[type_],
            "range": state.get(type_ + "Range"),
        })
    if not flat:
        out["controls"] = []
        return out
    for type_ in _LEGACY_FLAT_TYPES:
        out.pop(type_, None)
        out.pop(type_ + "Range", None)
    out["controls"] = [migrate_control(c) for c in flat]
    return out


def validate_edits(state, opts=None):
    """Valide un état d'édition SANS jamais lever.

    Chaque erreur porte un code STABLE de :data:`VALIDATION_CODES` et un chemin
    JSON pointé. Rend ``{"ok": bool, "errors": [{"code","path","message"}]}``.
    """
    errors = []

    def push(code, path, message):
        errors.append({"code": code, "path": path, "message": message})

    options = opts if isinstance(opts, dict) else {}

    if not isinstance(state, dict):
        push("out_of_bounds", "", "l'état d'édition doit être un objet")
        return {"ok": False, "errors": errors}

    controls = state.get("controls") if isinstance(state.get("controls"), list) else []
    if "controls" in state and not isinstance(state["controls"], list):
        push("out_of_bounds", "controls", "`controls` doit être un tableau")
    if len(controls) > CONTROL_LIMITS["maxControls"]:
        push(
            "too_many_controls",
            "controls",
            f"{len(controls)} contrôles pour un maximum de {CONTROL_LIMITS['maxControls']}",
        )
    mask_count = 0
    seen = set()

    for i, ctrl in enumerate(controls):
        path = f"controls[{i}]"
        if not isinstance(ctrl, dict):
            push("unknown_type", path, "contrôle illisible (objet attendu)")
            continue
        ctrl_id = ctrl.get("id")
        if not isinstance(ctrl_id, str) or ctrl_id == "":
            push("out_of_bounds", f"{path}.id", "`id` manquant (chaîne non vide attendue)")
        elif ctrl_id in seen:
            push("duplicate_id", f"{path}.id", f"id « {ctrl_id} » déjà utilisé")
        else:
            seen.add(ctrl_id)

        if ctrl.get("type") == MASK_TYPE:
            mask_count += 1
            file_ = ctrl.get("file")
            if not isinstance(file_, str) or file_ == "":
                push("mask_ref_unknown", f"{path}.file",
                     "un contrôle mask doit référencer un fichier de masque")
            elif isinstance(options.get("maskIds"), list) and file_ not in options["maskIds"]:
                push("mask_ref_unknown", f"{path}.file", f"masque « {file_} » non fourni")
            value = ctrl.get("value")
            if value is not None and not _is_num(value):
                push("out_of_bounds", f"{path}.value", "le feather doit être un nombre")
            elif _is_num(value) and (value < 0 or value > 64):
                push("out_of_bounds", f"{path}.value", f"feather hors bornes [0, 64] : {value}")
            continue

        defn = _CONTROL_BY_ID.get(ctrl.get("type"))
        if not defn:
            push("unknown_type", f"{path}.type",
                 f"type de contrôle inconnu : {ctrl.get('type')}")
            continue
        if defn["model"] == "zones":
            zones = _zones_of(ctrl)
            for zone in ZONE_KEYS:
                v = zones[zone]
                if not _is_num(v):
                    push("out_of_bounds", f"{path}.zones.{zone}", "valeur de bande non numérique")
                elif v < defn["min"] or v > defn["max"]:
                    push("out_of_bounds", f"{path}.zones.{zone}",
                         f"{v} hors bornes [{defn['min']}, {defn['max']}] pour {defn['id']}")
            continue
        value = ctrl.get("value")
        if not _is_num(value):
            push("out_of_bounds", f"{path}.value", "valeur non numérique")
        elif value < defn["min"] or value > defn["max"]:
            push("out_of_bounds", f"{path}.value",
                 f"{value} hors bornes [{defn['min']}, {defn['max']}] pour {defn['id']}")

    if mask_count > CONTROL_LIMITS["maxMasks"]:
        push("too_many_controls", "controls",
             f"{mask_count} masques pour un maximum de {CONTROL_LIMITS['maxMasks']}")

    crop = state.get("crop")
    if crop is not None:
        if not isinstance(crop, dict):
            push("bad_crop", "crop", "`crop` doit être un objet {x,y,w,h}")
        else:
            for key in ("x", "y", "w", "h"):
                if not _is_num(crop.get(key)):
                    push("bad_crop", f"crop.{key}", "coordonnée de recadrage non numérique")
            if _is_num(crop.get("x")) and (crop["x"] < 0 or crop["x"] > 1):
                push("bad_crop", "crop.x", "x hors [0,1]")
            if _is_num(crop.get("y")) and (crop["y"] < 0 or crop["y"] > 1):
                push("bad_crop", "crop.y", "y hors [0,1]")
            if _is_num(crop.get("w")) and (crop["w"] <= 0 or crop["w"] > 1):
                push("bad_crop", "crop.w", "w hors ]0,1]")
            if _is_num(crop.get("h")) and (crop["h"] <= 0 or crop["h"] > 1):
                push("bad_crop", "crop.h", "h hors ]0,1]")

    if _is_num(options.get("w")) and _is_num(options.get("h")):
        w, h = options["w"], options["h"]
        if w <= 0 or h <= 0:
            push("out_of_bounds", "image", "dimensions d'image invalides")
        elif w * h > CONTROL_LIMITS["maxEditPixels"]:
            push("out_of_bounds", "image",
                 f"{w * h} pixels pour un maximum de {CONTROL_LIMITS['maxEditPixels']}")
        if w > CONTROL_LIMITS["maxMaskSide"] or h > CONTROL_LIMITS["maxMaskSide"]:
            push("out_of_bounds", "image", f"côté supérieur à {CONTROL_LIMITS['maxMaskSide']}")

    if _is_num(options.get("maskBytes")) and options["maskBytes"] > CONTROL_LIMITS["maxMaskBytes"]:
        push("out_of_bounds", "masks",
             f"{options['maskBytes']} octets de masque pour un maximum de "
             f"{CONTROL_LIMITS['maxMaskBytes']}")

    return {"ok": not errors, "errors": errors}


# ═══════════════════════════════════════════════════════════════════════════
# 5. PIPELINE
# ═══════════════════════════════════════════════════════════════════════════


def _is_neutral_value(type_, value):
    """Vrai si une valeur tonale est exactement neutre (en millièmes)."""
    if not _is_num(value):
        return True
    return milli(value) == milli(NEUTRAL_VALUES[type_])


def _spatial_has_effect(type_, value):
    """Vrai si un effet spatial a un effet visible."""
    if not _is_num(value):
        return False
    if type_ == "pixelate":
        return px(value) >= 2
    if type_ == "blur":
        return px(value) > 0
    if type_ in ("sharpen", "vignette"):
        return milli(value) > 0
    return False


def _crop_fraction(state):
    """Crop fractionnaire normalisé (borné, en millièmes), ou ``None``."""
    if not isinstance(state, dict):
        return None
    src = state.get("crop")
    if not isinstance(src, dict):
        return None
    xp = clamp_int(milli(src["x"]) if _is_num(src.get("x")) else 0, 0, 1000)
    yp = clamp_int(milli(src["y"]) if _is_num(src.get("y")) else 0, 0, 1000)
    wp = clamp_int(milli(src["w"]) if _is_num(src.get("w")) else 1000, 1, 1000)
    hp = clamp_int(milli(src["h"]) if _is_num(src.get("h")) else 1000, 1, 1000)
    return {"xp": xp, "yp": yp, "wp": wp, "hp": hp}


def build_pipeline(edits):
    """Construit la pipeline exécutable d'un état d'édition.

    Un contrôle ``mask`` OUVRE UN SEGMENT : il ferme le segment courant et
    devient le masque de la suite. Dans chaque segment, les passes TONALES
    (``all → shadows → midtones → highlights``, contrôle par contrôle) sont
    enregistrées d'abord, puis les effets SPATIAUX dans l'ordre du fichier.

    Rend ``{"segments": [...], "crop": {x,y,w,h} fractionnaire ou None}``.
    """
    state = normalize_edits(edits)
    controls = state.get("controls") if isinstance(state, dict) else None
    controls = controls if isinstance(controls, list) else []

    segments = []
    current = {"mask_id": None, "mask_file": None, "feather": 0, "passes": [], "spatial": []}

    def flush():
        nonlocal current
        if current["passes"] or current["spatial"] or current["mask_id"]:
            segments.append(current)
        current = {"mask_id": None, "mask_file": None, "feather": 0, "passes": [], "spatial": []}

    for ctrl in controls:
        if not isinstance(ctrl, dict):
            continue
        type_ = ctrl.get("type")
        if type_ == MASK_TYPE:
            flush()
            current["mask_id"] = ctrl["id"] if isinstance(ctrl.get("id"), str) else None
            current["mask_file"] = ctrl["file"] if isinstance(ctrl.get("file"), str) else None
            current["feather"] = ctrl["value"] if _is_num(ctrl.get("value")) else 0
            continue
        if type_ in TONAL_TYPES:
            # Ordre NORMATIF : all → shadows → midtones → highlights.
            zones = _zones_of(ctrl)
            for zone in ZONE_KEYS:
                if _is_neutral_value(type_, zones[zone]):
                    continue
                current["passes"].append({"type": type_, "zone": zone, "value": zones[zone]})
            continue
        if type_ in SPATIAL_TYPES:
            if _spatial_has_effect(type_, ctrl.get("value")):
                current["spatial"].append({"type": type_, "value": ctrl["value"]})
            continue
        # Type inconnu : ignoré au rendu (validate_edits le signale).
    flush()

    frac = _crop_fraction(state)
    crop = None
    if frac:
        crop = {
            "x": frac["xp"] / 1000,
            "y": frac["yp"] / 1000,
            "w": frac["wp"] / 1000,
            "h": frac["hp"] / 1000,
        }
    return {"segments": segments, "crop": crop}


def resolve_crop(edits, w, h):
    """Résout le recadrage en un rectangle ENTIER pour ``w×h`` (appliqué en DERNIER)."""
    big_w = clamp_int(math.floor(w + 0.5) if _is_num(w) else 0, 0, CONTROL_LIMITS["maxMaskSide"])
    big_h = clamp_int(math.floor(h + 0.5) if _is_num(h) else 0, 0, CONTROL_LIMITS["maxMaskSide"])
    if big_w <= 0 or big_h <= 0:
        return {"x": 0, "y": 0, "w": 0, "h": 0}
    looks_like_state = isinstance(edits, dict) and (
        "controls" in edits or "v" in edits or "crop" in edits
    )
    state = edits if looks_like_state else {"crop": edits}
    frac = _crop_fraction(state)
    if not frac:
        return {"x": 0, "y": 0, "w": big_w, "h": big_h}
    x = min(rdiv(frac["xp"] * big_w, 1000), big_w - 1)
    y = min(rdiv(frac["yp"] * big_h, 1000), big_h - 1)
    cw = clamp_int(rdiv(frac["wp"] * big_w, 1000), 1, big_w - x)
    ch = clamp_int(rdiv(frac["hp"] * big_h, 1000), 1, big_h - y)
    return {"x": x, "y": y, "w": cw, "h": ch}


# ═══════════════════════════════════════════════════════════════════════════
# 6. PASSE TONALE (un type, une bande, une valeur)
# ═══════════════════════════════════════════════════════════════════════════


def hue_shift(r, g, b, deg):
    """Rotation de teinte ENTIÈRE (HSV en 1/1536 de tour, aucun flottant).

    Un pixel sans saturation (``max == min``) est INCHANGÉ. Portage exact de
    ``rotateHue`` de la brique. Rend un triplet ``(r, g, b)``.
    """
    mx = r
    if g > mx:
        mx = g
    if b > mx:
        mx = b
    mn = r
    if g < mn:
        mn = g
    if b < mn:
        mn = b
    d = mx - mn
    if d == 0:
        return r, g, b
    if mx == r:
        num = g - b
    elif mx == g:
        num = b - r + 2 * d
    else:
        num = r - g + 4 * d
    t = rdiv(num * _HUE_SECTOR, d)  # (−256, 1536)
    t = t % _HUE_ANGLEDEN
    deg_int = (math.floor(deg + 0.5) if _is_num(deg) else 0) % 360
    t = (t + HUE_SHIFT_TABLE[deg_int]) % _HUE_ANGLEDEN
    sector = t // _HUE_SECTOR
    frac = t - sector * _HUE_SECTOR
    x = rdiv(d * frac, _HUE_SECTOR)
    x2 = d - x
    if sector == 0:
        return mx, mn + x, mn
    if sector == 1:
        return mn + x2, mx, mn
    if sector == 2:
        return mn, mx, mn + x
    if sector == 3:
        return mn, mn + x2, mx
    if sector == 4:
        return mn + x, mn, mx
    return mx, mn, mn + x2


def _apply_one_tonal_pass(buf, w, h, type_, zone, value):
    """Applique UNE passe tonale à ``buf`` (en place), bande comprise.

    Le masque de bande est calculé sur l'image ENTRANTE de la passe (copie
    ``src``), puis composite, puis matérialisation : c'est la sémantique
    ``bandMaskSemantic = "pass-input"`` de la spec.

    OPTIMISATIONS BIT-EXACTES (aucun flottant, aucune sémantique changée) :
      * bande ``all`` + brightness/contrast : la sortie ne dépend que du canal
        → LUT 256 + ``bytes.translate`` (C) par canal, alpha transporté ;
      * tables pré-calculées 256×256 (``(m<<8)|c`` / ``(y<<8)|c``) pour les
        bandes et la saturation, luma en arithmétique entière inline.
    """
    src = bytes(buf)  # entrée de la passe (lecture seule)
    weights = None if zone == "all" else ZONE_WEIGHTS.get(zone)
    f = milli(value)
    n = w * h

    if weights is None and type_ == "brightness":
        lut = bytes(clamp_int(rdiv(c * f, 1000), 0, 255) for c in range(256))
        for c in range(3):
            buf[c::4] = src[c::4].translate(lut)
        return buf
    if weights is None and type_ == "contrast":
        lut = bytes(clamp_int(128 + rdiv((c - 128) * f, 1000), 0, 255) for c in range(256))
        for c in range(3):
            buf[c::4] = src[c::4].translate(lut)
        return buf

    if type_ == "brightness":
        base = [clamp_int(rdiv(c * f, 1000), 0, 255) for c in range(256)]
    elif type_ == "contrast":
        base = [clamp_int(128 + rdiv((c - 128) * f, 1000), 0, 255) for c in range(256)]
    else:
        base = None

    if base is not None and weights is not None:
        # mix_channel(c, base[c], m) pré-calculé pour tous (m, c).
        mix_lut = bytes(
            rdiv(c * (255 - m) + base[c] * m, 255)
            for m in range(256) for c in range(256)
        )
        for p in range(n):
            i = p * 4
            r = src[i]
            g = src[i + 1]
            b = src[i + 2]
            m = weights[(299 * r + 587 * g + 114 * b + 500) // 1000]
            if m == 0:
                continue
            if m == 255:
                buf[i] = base[r]
                buf[i + 1] = base[g]
                buf[i + 2] = base[b]
            else:
                off = m << 8
                buf[i] = mix_lut[off + r]
                buf[i + 1] = mix_lut[off + g]
                buf[i + 2] = mix_lut[off + b]
            buf[i + 3] = src[i + 3]
        return buf

    if type_ == "saturation":
        # out_c = clamp(rdiv(1000*y + (c-y)*f, 1000)) — table (y, c).
        sat_lut = bytes(
            clamp_int(rdiv(1000 * y + (c - y) * f, 1000), 0, 255)
            for y in range(256) for c in range(256)
        )
        for p in range(n):
            i = p * 4
            r = src[i]
            g = src[i + 1]
            b = src[i + 2]
            y = (299 * r + 587 * g + 114 * b + 500) // 1000
            if weights is not None:
                m = weights[y]
                if m == 0:
                    continue
            else:
                m = 255
            row = y << 8
            tr = sat_lut[row + r]
            tg = sat_lut[row + g]
            tb = sat_lut[row + b]
            if m == 255:
                buf[i] = tr
                buf[i + 1] = tg
                buf[i + 2] = tb
            else:
                buf[i] = mix_channel(r, tr, m)
                buf[i + 1] = mix_channel(g, tg, m)
                buf[i + 2] = mix_channel(b, tb, m)
            buf[i + 3] = src[i + 3]
        return buf

    # Teinte (et tout type restant) : boucle par pixel, mêmes formules.
    _hs = hue_shift
    _mix = mix_channel
    for p in range(n):
        i = p * 4
        r = src[i]
        g = src[i + 1]
        b = src[i + 2]
        if type_ == "hue":
            hr, hg, hb = _hs(r, g, b, value)
            tr = clamp_int(hr, 0, 255)
            tg = clamp_int(hg, 0, 255)
            tb = clamp_int(hb, 0, 255)
        else:
            continue
        if weights is not None:
            m = weights[(299 * r + 587 * g + 114 * b + 500) // 1000]
            if m == 0:
                continue
        else:
            m = 255
        if m == 255:
            buf[i] = tr
            buf[i + 1] = tg
            buf[i + 2] = tb
        else:
            buf[i] = _mix(r, tr, m)
            buf[i + 1] = _mix(g, tg, m)
            buf[i + 2] = _mix(b, tb, m)
        buf[i + 3] = src[i + 3]
    return buf


def apply_tonal_passes(rgba, w, h, passes):
    """Applique une liste de passes tonales (chacune matérialisée en uint8)."""
    out = bytearray(rgba)
    for one in passes if isinstance(passes, (list, tuple)) else ():
        if not isinstance(one, dict):
            continue
        type_ = one.get("type")
        zone = one.get("zone")
        if type_ not in TONAL_TYPES or zone not in ZONE_KEYS:
            continue
        if not _is_num(one.get("value")):
            continue
        if _is_neutral_value(type_, one["value"]):
            continue
        _apply_one_tonal_pass(out, w, h, type_, zone, one["value"])
    return out


# ═══════════════════════════════════════════════════════════════════════════
# 7. EFFETS SPATIAUX
# ═══════════════════════════════════════════════════════════════════════════


def _clamp_idx(i, n):
    """Indice de colonne borné (bords répliqués)."""
    if i < 0:
        return 0
    if i >= n:
        return n - 1
    return i


def _box_mean(total, k):
    """Moyenne entière du noyau : ``(somme + k//2) // k``."""
    return (total + (k >> 1)) // k


def box_blur_rgba(src, w, h, k):
    """BOX BLUR ENTIER séparable d'un tableau RGBA (R,G,B seuls, alpha transporté).

    Bords répliqués, une passe horizontale puis une passe verticale. Rend un
    nouveau ``bytearray`` (l'entrée n'est jamais mutée). Optimisé bit-exact :
    lignes/colonnes extraites par tranches (C), fenêtre glissante locale.
    """
    out = bytearray(len(src))
    if k <= 1:
        out[:] = src
        return out
    half = (k - 1) >> 1
    kh = k >> 1
    tmp = bytearray(len(src))
    w4 = w * 4
    # Passe horizontale.
    for y in range(h):
        base = y * w4
        row_end = base + w4
        for c in range(3):
            row = src[base + c:row_end:4]
            acc = 0
            for j in range(-half, half + 1):
                jj = 0 if j < 0 else (w - 1 if j >= w else j)
                acc += row[jj]
            col = bytearray(w)
            for x in range(w):
                col[x] = (acc + kh) // k
                xin = x + half + 1
                if xin >= w:
                    xin = w - 1
                xout = x - half
                if xout < 0:
                    xout = 0
                acc += row[xin] - row[xout]
            tmp[base + c:row_end:4] = col
        tmp[base + 3:row_end:4] = src[base + 3:row_end:4]
    # Passe verticale (colonnes par tranches, fenêtre glissante).
    for x in range(w):
        off = x * 4
        for c in range(3):
            col_in = tmp[off + c::w4]
            acc = 0
            for j in range(-half, half + 1):
                jj = 0 if j < 0 else (h - 1 if j >= h else j)
                acc += col_in[jj]
            col = bytearray(h)
            for y in range(h):
                col[y] = (acc + kh) // k
                yin = y + half + 1
                if yin >= h:
                    yin = h - 1
                yout = y - half
                if yout < 0:
                    yout = 0
                acc += col_in[yin] - col_in[yout]
            out[off + c::w4] = col
        out[off + 3::w4] = tmp[off + 3::w4]
    return out


def box_blur_gray(src, w, h, k):
    """BOX BLUR ENTIER d'un canal de gris (masque), même noyau et même arrondi."""
    if k <= 1:
        return bytearray(src)
    half = (k - 1) >> 1
    kh = k >> 1
    tmp = bytearray(len(src))
    out = bytearray(len(src))
    for y in range(h):
        base = y * w
        row = src[base:base + w]
        acc = 0
        for j in range(-half, half + 1):
            jj = 0 if j < 0 else (w - 1 if j >= w else j)
            acc += row[jj]
        for x in range(w):
            tmp[base + x] = (acc + kh) // k
            xin = x + half + 1
            if xin >= w:
                xin = w - 1
            xout = x - half
            if xout < 0:
                xout = 0
            acc += row[xin] - row[xout]
    for x in range(w):
        acc = 0
        for j in range(-half, half + 1):
            jj = 0 if j < 0 else (h - 1 if j >= h else j)
            acc += tmp[jj * w + x]
        col = bytearray(h)
        for y in range(h):
            col[y] = (acc + kh) // k
            yin = y + half + 1
            if yin >= h:
                yin = h - 1
            yout = y - half
            if yout < 0:
                yout = 0
            acc += tmp[yin * w + x] - tmp[yout * w + x]
        out[x::w] = col
    return out


def blur_kernel(value):
    """Noyau de flou d'une valeur en px : ``2·round(v) + 1``, borné à 101."""
    radius = max(0, px(value))
    k = 2 * radius + 1
    return _BLUR_MAX_KERNEL if k > _BLUR_MAX_KERNEL else k


def feather_kernel(feather):
    """Noyau de feather d'un rayon en px : ``2·round(f) + 1``, borné à 63."""
    if not _is_num(feather) or feather <= 0:
        return 1
    k = 2 * px(feather) + 1
    if k <= 1:
        return 1
    return _FEATHER_MAX_KERNEL if k > _FEATHER_MAX_KERNEL else k


def vignette(buf, w, h, intensity):
    """Assombrit radialement ``buf`` selon la formule analytique unique (en place).

    ``d = isqrt(...)`` (4096), ``a = clamp(rdiv((d−2253)·255, 3686))``,
    ``m = clamp(rdiv(I·a·7, 10000))``, ``out = rdiv(c·(255−m), 255)``.
    Le centre est INTACT (``d = 0`` ⇒ ``m = 0``). Aucun ``sqrt`` flottant.

    Optimisé bit-exact : composante ``ux`` pré-calculée (par x), table
    ``(m, c) → rdiv(c·(255−m), 255)``, isqrt entier inline.
    """
    i_milli = max(0, milli(intensity))
    if i_milli <= 0:
        return buf
    w2 = w * w
    h2 = h * h
    out = bytearray(len(buf))
    scale2 = _VIG_SCALE * _VIG_SCALE
    uxs = [((2 * x + 1 - w) ** 2 * scale2) // w2 for x in range(w)]
    shade_lut = bytes(
        rdiv(c * (255 - m), 255)
        for m in range(256) for c in range(256)
    )
    _isqrt = math.isqrt
    for y in range(h):
        qy = 2 * y + 1 - h
        uy = (qy * qy * scale2) // h2
        base = y * w * 4
        for x in range(w):
            d = _isqrt(uxs[x] + uy)
            # a = clamp(rdiv((d - 2253) * 255, 3686), 0, 255)
            num_a = (d - _VIG_INNER) * 255
            qa = num_a // _VIG_SPAN
            ra = num_a - qa * _VIG_SPAN
            a = qa + (1 if 2 * ra >= _VIG_SPAN else 0)
            if a < 0:
                a = 0
            elif a > 255:
                a = 255
            num_m = i_milli * a * 7
            qm = num_m // 10000
            rm = num_m - qm * 10000
            m = qm + (1 if 2 * rm >= 10000 else 0)
            if m > 255:
                m = 255
            i = base + x * 4
            if m == 0:
                out[i] = buf[i]
                out[i + 1] = buf[i + 1]
                out[i + 2] = buf[i + 2]
            else:
                off = m << 8
                out[i] = shade_lut[off + buf[i]]
                out[i + 1] = shade_lut[off + buf[i + 1]]
                out[i + 2] = shade_lut[off + buf[i + 2]]
            out[i + 3] = buf[i + 3]
    return out


def pixelate(buf, w, h, value):
    """Pixelate : blocs ``s×s`` (``s = max(2, round(value))``), représentant =
    pixel SUPÉRIEUR GAUCHE, blocs de bord tronqués. Aucune moyenne.
    Optimisé bit-exact : recopie des 4 octets par tranches de ligne."""
    s = max(2, px(value))
    out = bytearray(len(buf))
    w4 = w * 4
    for y in range(h):
        by = y - (y % s)
        src_base = by * w4
        row = bytearray(w4)
        x = 0
        while x < w:
            run = s if x + s <= w else w - x
            si = src_base + x * 4
            row[x * 4:(x + run) * 4] = buf[si:si + 4] * run
            x += run
        out[y * w4:(y + 1) * w4] = row
    return out


def sharpen(buf, w, h, value):
    """Unsharp ENTIER, sans seuil, rayon fixe 1 px (box 3×3).

    ``B = box_blur_rgba(k = 3)`` ; ``top = clamp(c + rdiv((c − B)·F, 1000))``
    avec ``F = milli(min(3, value))``. Rend un nouveau ``bytearray``.
    Optimisé bit-exact : table ``(B, c) → sortie`` 256×256.
    """
    f = max(0, min(3000, milli(value)))
    if f <= 0:
        return bytearray(buf)
    blurred = box_blur_rgba(buf, w, h, 3)
    lut = bytes(
        clamp_int(v + rdiv((v - b) * f, 1000), 0, 255)
        for b in range(256) for v in range(256)
    )
    out = bytearray(len(buf))
    for i in range(0, len(buf), 4):
        out[i] = lut[(blurred[i] << 8) | buf[i]]
        out[i + 1] = lut[(blurred[i + 1] << 8) | buf[i + 1]]
        out[i + 2] = lut[(blurred[i + 2] << 8) | buf[i + 2]]
        out[i + 3] = buf[i + 3]
    return out


def apply_spatial(rgba, w, h, spatial):
    """Applique une liste d'effets spatiaux, dans l'ordre reçu."""
    out = bytearray(rgba)
    for eff in spatial if isinstance(spatial, (list, tuple)) else ():
        if not isinstance(eff, dict):
            continue
        type_ = eff.get("type")
        if type_ not in SPATIAL_TYPES:
            continue
        if not _is_num(eff.get("value")):
            continue
        if not _spatial_has_effect(type_, eff["value"]):
            continue
        if type_ == "blur":
            out = box_blur_rgba(out, w, h, blur_kernel(eff["value"]))
        elif type_ == "pixelate":
            out = pixelate(out, w, h, eff["value"])
        elif type_ == "vignette":
            out = vignette(out, w, h, eff["value"])
        else:
            out = sharpen(out, w, h, eff["value"])
    return out


# ═══════════════════════════════════════════════════════════════════════════
# 8. COMPOSITE PAR MASQUE
# ═══════════════════════════════════════════════════════════════════════════


def composite_mask(rgba, base, mask_gray, w, h, feather=0):
    """Composite ``rgba`` sur ``base`` à travers un masque de gris (0..255).

    Le FEATHER est appliqué AU MASQUE (box blur entier), AVANT le composite —
    jamais au résultat après le composite. Formule unique pour bandes et
    masques : ``out = base·(255 − m)/255 + top·m/255``.
    """
    n = w * h
    if mask_gray is None or len(mask_gray) < n:
        raise ValueError("composite_mask : masque de dimension insuffisante")
    k = feather_kernel(feather)
    mask = box_blur_gray(mask_gray, w, h, k) if k > 1 else mask_gray
    out = bytearray(len(rgba))
    for p in range(n):
        i = p * 4
        m = mask[p]
        if m == 0:
            out[i] = base[i]
            out[i + 1] = base[i + 1]
            out[i + 2] = base[i + 2]
            out[i + 3] = base[i + 3]
        elif m == 255:
            out[i] = rgba[i]
            out[i + 1] = rgba[i + 1]
            out[i + 2] = rgba[i + 2]
            out[i + 3] = rgba[i + 3]
        else:
            w0 = 255 - m
            # rdiv(base·(255−m) + top·m, 255) = (num + 127) // 255 (num >= 0).
            out[i] = (base[i] * w0 + rgba[i] * m + 127) // 255
            out[i + 1] = (base[i + 1] * w0 + rgba[i + 1] * m + 127) // 255
            out[i + 2] = (base[i + 2] * w0 + rgba[i + 2] * m + 127) // 255
            out[i + 3] = (base[i + 3] * w0 + rgba[i + 3] * m + 127) // 255
    return out


def _crop_buffer(buf, w, h, rect):
    """Recadre un tableau RGBA (rectangle entier)."""
    x, y, cw, ch = rect["x"], rect["y"], rect["w"], rect["h"]
    out = bytearray(cw * ch * 4)
    for row in range(ch):
        src = ((y + row) * w + x) * 4
        out[row * cw * 4:(row + 1) * cw * 4] = buf[src:src + cw * 4]
    return out


def _find_mask(masks, segment):
    """Retrouve le masque d'un segment (``file`` d'abord, ``id`` ensuite)."""
    if not isinstance(masks, dict):
        return None
    keys = []
    if segment.get("mask_file"):
        keys.append(segment["mask_file"])
    if segment.get("mask_id"):
        keys.append(segment["mask_id"])
    for key in keys:
        mask = masks.get(key)
        if isinstance(mask, dict) and mask.get("gray") is not None:
            return mask
    return None


def render(rgba, w, h, edits, masks=None):
    """Rend une image éditée — toute la sémantique de la brique s'applique ici.

    Segments masqués (masque sur l'ENTRÉE du segment, feather AU masque), passes
    tonales (masque sur l'ENTRÉE de la passe), effets spatiaux dans l'ordre du
    fichier, puis recadrage EN DERNIER.

    :param rgba: tableau RGBA (``w·h·4`` octets) — n'est JAMAIS muté
    :param w: largeur entière
    :param h: hauteur entière
    :param edits: état d'édition ``.edt`` (v1, v2 ou format plat historique)
    :param masks: ``{clé: {"gray": bytes (w·h), "w": int, "h": int}}``
    :returns: ``{"rgba": bytearray, "w": int, "h": int, "warnings": [dict]}``

    Lève ``ValueError`` si le tableau ne fait pas ``w·h·4`` octets ou si l'image
    dépasse :data:`CONTROL_LIMITS` (erreurs d'hôte) ; ne lève JAMAIS pour un
    contenu d'édition douteux (migration tolérante, masque absent ⇒ segment
    appliqué globalement + avertissement).
    """
    big_w = math.floor(w + 0.5) if _is_num(w) else 0
    big_h = math.floor(h + 0.5) if _is_num(h) else 0
    if not big_w > 0 or not big_h > 0:
        raise ValueError("render : dimensions invalides")
    if big_w * big_h > CONTROL_LIMITS["maxEditPixels"]:
        raise ValueError(
            f"render : {big_w * big_h} pixels au-delà de {CONTROL_LIMITS['maxEditPixels']}"
        )
    if rgba is None or len(rgba) != big_w * big_h * 4:
        raise ValueError(
            f"render : tableau RGBA attendu ({big_w * big_h * 4} octets, "
            f"reçu {len(rgba) if rgba is not None else 0})"
        )

    pipeline = build_pipeline(edits)
    warnings = []
    buf = bytearray(rgba)
    cw = big_w
    ch = big_h

    for segment in pipeline["segments"]:
        if not segment["passes"] and not segment["spatial"]:
            continue
        mask = _find_mask(masks, segment) if segment["mask_id"] else None
        base = bytearray(buf) if mask else None
        if segment["passes"]:
            buf = apply_tonal_passes(buf, cw, ch, segment["passes"])
        if segment["spatial"]:
            buf = apply_spatial(buf, cw, ch, segment["spatial"])
        if not segment["mask_id"]:
            continue
        if mask and mask.get("w") == cw and mask.get("h") == ch:
            buf = composite_mask(buf, base, mask["gray"], cw, ch, segment["feather"])
        else:
            warnings.append({
                "code": "mask_unresolved",
                "path": segment["mask_id"],
                "message": (
                    f"masque {segment['mask_id']} de dimension incompatible "
                    f"({mask.get('w')}×{mask.get('h')} au lieu de {cw}×{ch}) : "
                    f"segment appliqué globalement"
                    if mask else
                    f"masque {segment['mask_id']} absent : segment appliqué globalement"
                ),
            })

    if pipeline["crop"]:
        rect = resolve_crop(edits, cw, ch)
        buf = _crop_buffer(buf, cw, ch, rect)
        cw = rect["w"]
        ch = rect["h"]

    return {"rgba": buf, "w": cw, "h": ch, "warnings": warnings}

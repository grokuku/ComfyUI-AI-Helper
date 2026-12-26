/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf UI — Brique HolafImageEditor · version 0.1.1
 * ─────────────────────────────────────────────────────────────────────────────
 * NOYAU DE CALCUL et SCHÉMA d'un éditeur d'image, gelés sous forme de code PUR.
 * Aucun accès au DOM, aucun accès réseau, aucun module externe, aucune clé
 * i18n, aucun état global. Entrées/sorties = tableaux RGBA (Uint8Array /
 * Uint8ClampedArray) + dimensions entières ; c'est l'hôte qui fait le pont
 * avec son propre système d'affichage des pixels.
 *
 * Ce que la brique NE porte PAS (délibérément dehors) : le panneau, les
 * curseurs, les libellés traduits, le transport HTTP, le stockage des PNG de
 * masque, le dessin du masque à la souris, la prévisualisation rapide par
 * filtre CSS. Le découpage mesuré du fichier d'éditeur de l'hôte historique
 * (2 066 lignes) ne laissait que ~320 lignes de logique pure : c'est
 * exactement ce périmètre, plus le schéma `.edt` partagé.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * SPÉCIFICATION NORMATIVE (une seule sémantique par effet)
 * ─────────────────────────────────────────────────────────────────────────────
 * Cette section TRANCHE les divergences qui existaient entre les trois rendus
 * historiques (deux implémentations JS et une implémentation Python). Elle est
 * NORMATIVE : le rendu Python de référence doit être réécrit pour la suivre à
 * la lettre (phase ultérieure), et la parité visée est de ZÉRO LSB partout.
 * Aucune image éditée n'existe encore : remplacer les noyaux historiques ne
 * casse donc aucun fichier utilisateur (décision actée).
 *
 * 0. MODÈLE DE PIXEL
 *    RGBA8 non prémultiplié, ligne par ligne, index = (y·w + x)·4. L'alpha est
 *    transporté tel quel par les passes tonales et par le flou ; il est
 *    mélangé par le composite (formule unique ci-dessous) ; il est déplacé par
 *    le pixelate et le recadrage.
 *
 * 1. ARITHMÉTIQUE — une seule règle
 *    • Arrondi HALF-UP (vers +∞) sur TOUT arrondi de la brique, via `rdiv`
 *      (division entière euclidienne + retenue, jamais de flottant) ;
 *    • CLAMP [0,255] sur toute sortie de canal ;
 *    • les valeurs décimales du `.edt` sont converties EN UNE FOIS en
 *      millièmes par `milli(v) = floor(v·1000 + 0.5)` ; au-delà, tout est
 *      entier. Deux implémentations IEEE-754 (JS et Python) produisent le
 *      même millièmes pour le même littéral JSON ;
 *    • l'image est MATÉRIALISÉE en uint8 après CHAQUE passe : aucun flottant
 *      ne traverse deux passes. C'est la sémantique du rendu serveur
 *      historique (« masque calculé sur l'entrée de la passe, puis composite,
 *      puis matérialisation ») et c'est la seule qui soit reproductible à
 *      l'identique hors d'un navigateur.
 *
 * 2. LUMINANCE — Rec.601, une seule matrice
 *    `luma(r,g,b) = rdiv(299·r + 587·g + 114·b, 1000)` (entier 0..255).
 *    Ces trois coefficients sont les SEULS de la brique : la luminance de
 *    bande et la saturation utilisent la même matrice (Rec.601). Rec.709
 *    n'était utilisé que par le raccourci « filtre CSS » du navigateur, qui
 *    n'est pas porté ici : une seule matrice, donc zéro divergence possible.
 *
 * 3. MASQUE DE BANDE — sémantique « entrée de la passe »
 *    Pour chaque passe tonale : on lit l'image ENTRANTE de la passe, on en
 *    déduit un poids par pixel (table de 256 entrées, §4), on calcule la
 *    version transformée de la même image, puis on composite :
 *        sortie = base + (transformé − base) · poids/255
 *    Le masque n'est JAMAIS recalculé sur le résultat de la passe. Un rendu JS
 *    qui recalculait la luminance par pixel courant après les passes
 *    précédentes ne pouvait pas être reproduit côté serveur : c'est cette
 *    sémantique-là qui est retenue.
 *
 * 4. POIDS DE BANDES — une seule table de 256 entrées par bande
 *    Générée une fois (`ZONE_WEIGHT_TABLE`), valeurs entières 0..255, arrondi
 *    half-up (le `/128` d'un côté et le `/127` de l'autre sont remplacés par
 *    un seul profil) :
 *      all         : 255 partout
 *      shadows     : lum ≤ 127 → rdiv(255·(127 − lum), 127), sinon 0
 *      midtones    : lum < 64 → 0 ; 64 ≤ lum < 127 → rdiv(255·(lum − 64), 63) ;
 *                    127 ≤ lum < 192 → rdiv(255·(192 − lum), 65) ; sinon 0
 *      highlights  : lum < 128 → 0 ; sinon rdiv(255·(lum − 128), 127)
 *
 * 5. ORDRE DES PASSES — un seul ordre
 *    Par contrôle (dans l'ordre du fichier `.edt`), les bandes non neutres
 *    s'appliquent dans l'ordre fixe : all → shadows → midtones → highlights.
 *    Justification : c'est l'ordre déjà figé des deux côtés ; la bande la plus
 *    LARGE (`all`) passe d'abord et les bandes étroites affinent ensuite un
 *    résultat déjà ajusté. Conséquence conservée : une seule bande non neutre
 *    donne exactement le rendu « mono-plage » historique (value + range).
 *
 * 6. CONTRÔLES TONAUX (brightness, contrast, saturation, hue)
 *    Une passe = un type + une bande + une valeur. Valeurs neutres :
 *    1 / 1 / 1 / 0. Une valeur qui s'arrondit au neutre en millièmes ne
 *    déclenche AUCUNE passe (règle unique, sans epsilon flottant).
 *      brightness : top = clamp(rdiv(c · F, 1000))
 *      contrast   : top = clamp(128 + rdiv((c − 128) · F, 1000))
 *        → PIVOT = 128, EXPLICITE et fixe. Le pivot « moyenne de l'image »
 *          (celui de Pillow) est ABANDONNÉ : il rend le rendu dépendant du
 *          contenu complet de l'image, donc non calculable par pixel, non
 *          testable analytiquement, et impossible à tenir à zéro LSB entre
 *          deux implémentations qui n'échantillonnent pas la moyenne de la
 *          même façon. Le pivot 128 est celui que le navigateur utilisait
 *          déjà dans sa prévisualisation interactive.
 *      saturation : y = luma(r,g,b) ; top = clamp(rdiv(1000·y + (c − y)·F, 1000))
 *        → une seule matrice (Rec.601, §2) ; `ImageEnhance.Color` abandonné.
 *      hue        : rotation HSV ENTIÈRE (aucun HSV flottant, aucune LUT
 *        Pillow). Le décalage est une table de 360 entrées
 *        (`HUE_SHIFT_LUT`, degré → 1/1536 de tour), la teinte du pixel est
 *        portée en 1/1536 de tour (256 unités par secteur de 60°), la
 *        conversion de retour interpole avec le même dénominateur. Un pixel
 *        sans saturation (max == min) est INCHANGÉ.
 *
 * 7. EFFETS SPATIAUX (blur, pixelate, vignette, sharpen)
 *    Toutes les passes TONALES d'un segment s'appliquent d'abord, puis les
 *    effets SPATIAUX, chacun dans l'ordre du fichier `.edt`. Justification :
 *    une bande de luminance calculée sur une image déjà floutée n'a plus de
 *    sens, et le groupement rend l'ordre des effets indépendant du rang des
 *    contrôles tonaux.
 *      blur     : BOX BLUR ENTIER séparable, noyau `k = 2·r + 1` avec
 *                 `r = milli(value)` px, bords CLAMPÉS (répliqués), moyenne
 *                 `(somme + k//2) // k`, une passe horizontale puis une passe
 *                 verticale, canaux R,G,B seulement. `GaussianBlur` (σ = N ou
 *                 N/2 selon les implémentations) est ABANDONNÉ : aucun sigma,
 *                 un rayon explicite, un seul arrondi.
 *      pixelate : taille de bloc `s = max(2, milli(value))` ; le représentant
 *                 d'un bloc est son pixel SUPÉRIEUR GAUCHE (aucune moyenne) ;
 *                 blocs de bord tronqués. Remplace le couple
 *                 `round(w/s)` (JS) / `w // s` (Python) : un seul arrondi.
 *      vignette : analytique, unique (ni dégradé de navigateur, ni numpy) :
 *                   q = (2x+1−w, 2y+1−h) ; u = q²·S²/dim² (S = 4096)
 *                   d = isqrt(ux + uy)
 *                   a = clamp(rdiv((d − 2253)·255, 3686))      [0..255]
 *                   m = clamp(rdiv(I·a·7, 10000))              [0..255]
 *                   sortie = rdiv(c·(255 − m), 255)
 *                 avec `I = milli(intensity)` (intensité du `.edt` ∈ [0,1]) ;
 *                 2253 = rdiv(0.55·4096), 3686 = rdiv(0.9·4096), le facteur
 *                 0.7 est le plafond d'assombrissement. Le centre est INTACT
 *                 (d = 0 ⇒ m = 0). Aucun `sqrt` flottant : racine entière.
 *      sharpen  : UNSHARP ENTIER, sans seuil, rayon fixe (box 3×3) :
 *                   B = boxblur(k = 3) ; top = clamp(c + rdiv((c − B)·F, 1000))
 *                 avec `F = milli(min(3, value))`. `UnsharpMask` (radius=2,
 *                 percent, threshold=2) est ABANDONNÉ.
 *
 * 8. MASQUES D'UTILISATEUR (contrôles de type « mask »)
 *    Un contrôle `mask` OUVRE UN SEGMENT : il ferme le segment courant et
 *    devient le masque de la suite. Le masque est une image de gris (0..255)
 *    de MÊME dimension que l'image ; il est fourni par l'hôte (`opts.masks`,
 *    clé = champ `file` du contrôle, à défaut son `id`).
 *    Le feather est un rayon en pixels : noyau de flou `1 + 2·milli(feather)`,
 *    borné à 63 (impair), appliqué AU MASQUE avant le composite — jamais au
 *    résultat après le composite :
 *        m = feather > 0 ? boxblur_gray(masque, k(feather)) : masque
 *        sortie = base·(255 − m)/255 + segment·m/255     (formule unique)
 *    Un masque absent ou de dimension incompatible ⇒ le segment s'applique
 *    GLOBALEMENT (équivalent d'un masque blanc) + un avertissement ; le rendu
 *    ne lève jamais pour un masque manquant.
 *
 * 9. RECADRAGE — appliqué EN DERNIER, rectangle entier
 *    Le crop du `.edt` est FRACTIONNAIRE (x, y, w, h ∈ [0,1] relatifs à
 *    l'ORIGINAL). Il est résolu en pixels entiers après TOUS les contrôles et
 *    tous les composites (`resolveCrop`) : le masque vit sur l'image complète,
 *    donc ajuster le cadrage n'invalide jamais le masque. Formule :
 *      x = rdiv(xp·W, 1000), y = rdiv(yp·H, 1000),
 *      cw = rdiv(wp·W, 1000), ch = rdiv(hp·H, 1000), puis bornage
 *      (x ≤ W−1, cw ≥ 1, cw ≤ W−x, idem en hauteur) ; xp/yp/wp/hp sont les
 *    fractions du `.edt` converties en millièmes et bornées.
 *
 * 10. SCHÉMA `.edt` (v2) — IDENTIQUE À CELUI DU PACK (interopérabilité)
 *    {
 *      "v": 2,
 *      "controls": [
 *        {"id":"c_1","type":"brightness","zones":{"all":1.2,"shadows":1.5}},
 *        {"id":"c_2","type":"blur","value":8},
 *        {"id":"m_1","type":"mask","value":12,"file":"edit/<base>_mask_m_1.png"}
 *      ],
 *      "targetFps":30,"playbackRate":1.0,"interpolate":false,
 *      "crop":{"x":0,"y":0,"w":0.75,"h":1.0}
 *    }
 *    La clé de version est `v` (pas `schemaVersion`) : c'est le champ du
 *    fichier, et il ne change pas. Un `.edt` sans `v` est un v1 ; la migration
 *    v1 → v2 ({value, range} → zones[range || "all"]) est IDEMPOTENTE, ne perd
 *    JAMAIS la valeur (un `range` inconnu, vide ou non-chaîne retombe sur
 *    "all"), conserve les champs inconnus et ne mute pas l'entrée. Le format
 *    plat historique (`{"brightness":1.2,"brightnessRange":"shadows"}`) est
 *    converti en contrôles quand `controls` est ABSENT (même règle que le
 *    rendu serveur), et seulement dans ce cas.
 *
 * 11. PARITÉ, TOLÉRANCE, CAS
 *    `PARITY_SPEC` déclare la spec sérialisable (arrondi, clamp, sémantique du
 *    masque, ordre, noyaux, pivot, coefficients) ; `PARITY_CASES` embarque des
 *    cas déterministes dont l'empreinte de sortie est figée ; `renderParityCase`
 *    les rejoue. TOLÉRANCE ATTEINTE : 0 LSB sur tous les cas (tout est entier).
 *    Aucun cas n'est déclaré « structurellement impossible » : il n'existe
 *    aucun flottant non déterministe dans le rendu.
 *
 * 12. LIMITES
 *    `CONTROL_LIMITS` borne la charge : 32 contrôles, 8 masques, 2 Mio de
 *    masque, côté de masque 4096, 24 Mpx d'image. `validateEdits` les vérifie
 *    et rend des codes STABLES (jamais d'exception).
 * ═══════════════════════════════════════════════════════════════════════════ */

export const VERSION = "0.1.1";

/** Alias lisible (certains hôtes lisent `version`, d'autres `VERSION`). */
export const version = VERSION;

/* ── Schéma .edt v2 ───────────────────────────────────────────────────────── */

/** Version du schéma `.edt` portée par le champ `v`. */
export const EDIT_SCHEMA_VERSION = 2;

/** Bandes de luminance, dans leur ordre d'application (normatif). */
export const ZONE_KEYS = Object.freeze(["all", "shadows", "midtones", "highlights"]);

/** Contrôles TONAUX : quatre bandes de luminance, un modèle par pixel. */
export const TONAL_TYPES = Object.freeze(["brightness", "contrast", "saturation", "hue"]);

/** Effets SPATIAUX : une valeur globale, appliqués après les passes tonales. */
export const SPATIAL_TYPES = Object.freeze(["blur", "pixelate", "vignette", "sharpen"]);

/** Type de contrôle qui ouvre un segment masqué. */
export const MASK_TYPE = "mask";

/** Valeurs NEUTRES par type tonal (clé de bande absente = neutre). */
export const NEUTRAL_VALUES = Object.freeze({
    brightness: 1,
    contrast: 1,
    saturation: 1,
    hue: 0,
});

/* ── Définition des contrôles (bornes du MODÈLE, pas du curseur) ─────────── */

/**
 * Bornes exprimées en VALEUR DE MODÈLE (celle écrite dans le `.edt`), pas en
 * valeur de curseur. Le pack historique exprimait des bornes de curseur et
 * divisait par 100 hors des types « raw » : `displayScale` porte cette
 * conversion (curseur = valeur·displayScale) afin qu'aucune ambiguïté ne
 * subsiste entre les deux familles.
 *   model : "zones" (quatre bandes) ou "value" (une valeur globale).
 */
export const CONTROL_TYPES = Object.freeze([
    Object.freeze({ id: "brightness", category: "basic", model: "zones", neutral: 1, min: 0, max: 2, step: 0.01, displayScale: 100, unit: "" }),
    Object.freeze({ id: "contrast", category: "basic", model: "zones", neutral: 1, min: 0, max: 2, step: 0.01, displayScale: 100, unit: "" }),
    Object.freeze({ id: "saturation", category: "color", model: "zones", neutral: 1, min: 0, max: 2, step: 0.01, displayScale: 100, unit: "" }),
    Object.freeze({ id: "hue", category: "color", model: "zones", neutral: 0, min: -180, max: 180, step: 1, displayScale: 1, unit: "°" }),
    Object.freeze({ id: "blur", category: "effects", model: "value", neutral: 0, min: 0, max: 50, step: 0.5, displayScale: 1, unit: "px" }),
    Object.freeze({ id: "pixelate", category: "effects", model: "value", neutral: 2, min: 2, max: 64, step: 1, displayScale: 1, unit: "px" }),
    Object.freeze({ id: "vignette", category: "effects", model: "value", neutral: 0, min: 0, max: 1, step: 0.01, displayScale: 100, unit: "%" }),
    Object.freeze({ id: "sharpen", category: "effects", model: "value", neutral: 0, min: 0, max: 3, step: 0.05, displayScale: 100, unit: "%" }),
]);

/** Index id → définition (figé). */
const CONTROL_BY_ID = (function () {
    const map = Object.create(null);
    for (const def of CONTROL_TYPES) map[def.id] = def;
    return Object.freeze(map);
})();

/* ── Limites de charge ────────────────────────────────────────────────────── */

/** Bornes dures de la brique (contrôles, masques, pixels). */
export const CONTROL_LIMITS = Object.freeze({
    maxControls: 32,
    maxMasks: 8,
    maxMaskBytes: 2097152,
    maxMaskSide: 4096,
    maxEditPixels: 24000000,
});

/** Codes d'erreur STABLES rendus par `validateEdits`. */
export const VALIDATION_CODES = Object.freeze([
    "too_many_controls",
    "unknown_type",
    "out_of_bounds",
    "bad_crop",
    "duplicate_id",
    "mask_ref_unknown",
]);

/** Vue sérialisable des contrôles + bornes (JSON tel quel, sans fonction). */
export const CONTROLS_EXPORT = Object.freeze({
    schemaVersion: EDIT_SCHEMA_VERSION,
    zoneKeys: ZONE_KEYS,
    tonalTypes: TONAL_TYPES,
    spatialTypes: SPATIAL_TYPES,
    maskType: MASK_TYPE,
    neutral: NEUTRAL_VALUES,
    controls: CONTROL_TYPES,
    limits: CONTROL_LIMITS,
    codes: VALIDATION_CODES,
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 1. ARITHMÉTIQUE ENTIÈRE
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Division entière arrondie HALF-UP (vers +∞), sans flottant.
 * Opérandes bornés (< 2^26) : l'unique règle d'arrondi de la brique.
 * @param {number} n numérateur (peut être négatif)
 * @param {number} d dénominateur (> 0)
 * @returns {number}
 */
function rdiv(n, d) {
    if (d < 0) { n = -n; d = -d; }
    if (d === 0) return 0;
    // ÉGALITÉ STRICTE avec `q = floor(n/d); r = n - q*d; (2r >= d) ? q+1 : q` :
    // pour d > 0, `floor((n + d/2)/d)` vaut q+1 si et seulement si r ≥ d/2
    // (= ceil(d/2) pour r entier), soit exactement 2r ≥ d. `d/2` et `n + d/2`
    // sont exacts en double (|n| < 2^26, d ≤ 4096) et le quotient est à au
    // moins 0,5/d d'un entier : l'arrondi IEEE ne peut pas changer le floor.
    return Math.floor((n + d * 0.5) / d);
}

/** Clamp entier. */
function clampInt(v, lo, hi) {
    if (!Number.isFinite(v)) return lo;
    return v < lo ? lo : (v > hi ? hi : v);
}

/** Conversion d'une valeur décimale en millièmes (half-up, une seule fois). */
function milli(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) return 0;
    return Math.floor(v * 1000 + 0.5);
}

/** Conversion d'une valeur décimale en pixels ENTIERS (half-up). */
function px(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) return 0;
    return Math.floor(v + 0.5);
}

/** Vrai si la valeur est un multiple entier exploitable. */
function isNum(v) {
    return typeof v === "number" && Number.isFinite(v);
}

/**
 * Luminance Rec.601 entière (0..255) — SEULE matrice de luminance.
 * @param {number} r @param {number} g @param {number} b
 */
function luma(r, g, b) {
    return rdiv(299 * r + 587 * g + 114 * b, 1000);
}

/** Mélange entier `base` → `top` pondéré par `m` (0..255), half-up. */
function mixChannel(base, top, m) {
    if (m >= 255) return top;
    if (m <= 0) return base;
    return rdiv(base * (255 - m) + top * m, 255);
}

/** Racine carrée entière exacte (aucune imprécision possible). */
function isqrt(n) {
    if (n <= 0) return 0;
    let r = Math.floor(Math.sqrt(n));
    while (r > 0 && r * r > n) r -= 1;
    while ((r + 1) * (r + 1) <= n) r += 1;
    return r;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 2. TABLE DES POIDS DE BANDES (256 entrées, générée une fois)
 * ═══════════════════════════════════════════════════════════════════════════ */

const ZONE_WEIGHT_TABLE = (function buildZoneWeightTable() {
    const all = new Array(256);
    const shadows = new Array(256);
    const midtones = new Array(256);
    const highlights = new Array(256);
    for (let l = 0; l < 256; l += 1) {
        all[l] = 255;
        shadows[l] = l <= 127 ? rdiv(255 * (127 - l), 127) : 0;
        if (l < 64) midtones[l] = 0;
        else if (l < 127) midtones[l] = rdiv(255 * (l - 64), 63);
        else if (l < 192) midtones[l] = rdiv(255 * (192 - l), 65);
        else midtones[l] = 0;
        highlights[l] = l < 128 ? 0 : rdiv(255 * (l - 128), 127);
    }
    return Object.freeze({
        all: Object.freeze(all),
        shadows: Object.freeze(shadows),
        midtones: Object.freeze(midtones),
        highlights: Object.freeze(highlights),
    });
})();

/** Table complète des poids (sérialisable ; utile au portage serveur). */
export const ZONE_WEIGHTS = ZONE_WEIGHT_TABLE;

/**
 * Poids d'une bande pour une luminance entière (table de 256 entrées).
 * @param {number} lum luminance 0..255 (bornée)
 * @param {string} zone clé de `ZONE_KEYS`
 * @returns {number} 0..255 (255 = effet plein)
 */
export function zoneWeight(lum, zone) {
    const table = ZONE_WEIGHT_TABLE[zone];
    if (!table) return 255;
    const l = clampInt(isNum(lum) ? Math.round(lum) : 0, 0, 255);
    return table[l];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 3. SCHÉMA : migration et validation
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Zones résolues d'un contrôle zonal (clé absente = neutre). */
function zonesOf(ctrl) {
    const type = ctrl && ctrl.type;
    const neutral = Object.prototype.hasOwnProperty.call(NEUTRAL_VALUES, type) ? NEUTRAL_VALUES[type] : 0;
    const src = (ctrl && ctrl.zones && typeof ctrl.zones === "object" && !Array.isArray(ctrl.zones)) ? ctrl.zones : null;
    const out = { all: neutral, shadows: neutral, midtones: neutral, highlights: neutral };
    if (src) {
        for (const k of ZONE_KEYS) if (isNum(src[k])) out[k] = src[k];
        return out;
    }
    // v1 : {value, range} → zones[range] = value. Un `range` inconnu, vide ou
    // non-chaîne retombe sur "all" (parité serveur) : la valeur n'est JAMAIS
    // perdue.
    const raw = ctrl && ctrl.range;
    const zone = (typeof raw === "string" && ZONE_KEYS.includes(raw)) ? raw : "all";
    if (isNum(ctrl && ctrl.value)) out[zone] = ctrl.value;
    return out;
}

/**
 * Migration idempotente d'UN contrôle vers le schéma v2.
 *   - tonaux : construit `zones` (quatre clés, absentes = neutres), retire
 *               `value` et `range` ;
 *   - d'autres (blur/pixelate/vignette/sharpen/mask) : garde `value` (défaut du
 *               type s'il manque), retire `range`.
 * Les champs inconnus sont CONSERVÉS et l'entrée n'est pas mutée.
 * @param {object} ctrl
 * @returns {object}
 */
export function migrateControl(ctrl) {
    if (!ctrl || typeof ctrl !== "object" || Array.isArray(ctrl)) return ctrl;
    const def = CONTROL_BY_ID[ctrl.type];
    const out = { ...ctrl };
    if (def && def.model === "zones") {
        out.zones = zonesOf(out);
        delete out.value;
        delete out.range;
        return out;
    }
    delete out.range;
    if (out.value === undefined && def) out.value = def.neutral;
    return out;
}

/** Clés du format plat historique (v0), converties quand `controls` est absent. */
const LEGACY_FLAT_TYPES = TONAL_TYPES;

/**
 * Normalise un état d'édition complet vers le schéma v2 (IDEMPOTENT).
 * Pose `v: 2`, migre les contrôles, conserve tous les autres champs (crop,
 * targetFps, playbackRate, interpolate, clés inconnues). Ne mute jamais
 * l'entrée. Un objet non-objet est rendu tel quel.
 * @param {object} state
 * @returns {object}
 */
export function normalizeEdits(state) {
    if (!state || typeof state !== "object" || Array.isArray(state)) return state;
    const out = { ...state, v: EDIT_SCHEMA_VERSION };
    if (Array.isArray(state.controls)) {
        out.controls = state.controls.map(migrateControl);
        return out;
    }
    // Format plat historique : uniquement quand `controls` est ABSENT.
    const flat = [];
    let n = 0;
    for (const t of LEGACY_FLAT_TYPES) {
        if (!Object.prototype.hasOwnProperty.call(state, t)) continue;
        n += 1;
        flat.push({ id: `c_${n}`, type: t, value: state[t], range: state[t + "Range"] });
    }
    if (flat.length === 0) {
        out.controls = [];
        return out;
    }
    for (const t of LEGACY_FLAT_TYPES) {
        delete out[t];
        delete out[t + "Range"];
    }
    out.controls = flat.map(migrateControl);
    return out;
}

/**
 * Valide un état d'édition SANS jamais lever. Chaque erreur porte un code
 * stable de `VALIDATION_CODES` et un chemin JSON pointé.
 * @param {object} state
 * @param {{w?:number,h?:number,maskIds?:string[],maskBytes?:number}} [opts]
 * @returns {{ok:boolean, errors:Array<{code:string,path:string,message:string}>}}
 */
export function validateEdits(state, opts) {
    const errors = [];
    const push = (code, path, message) => errors.push({ code, path, message });
    const options = (opts && typeof opts === "object") ? opts : {};

    if (!state || typeof state !== "object" || Array.isArray(state)) {
        push("out_of_bounds", "", "l'état d'édition doit être un objet");
        return { ok: false, errors };
    }

    const controls = Array.isArray(state.controls) ? state.controls : [];
    if (state.controls !== undefined && !Array.isArray(state.controls)) {
        push("out_of_bounds", "controls", "`controls` doit être un tableau");
    }
    if (controls.length > CONTROL_LIMITS.maxControls) {
        push("too_many_controls", "controls", `${controls.length} contrôles pour un maximum de ${CONTROL_LIMITS.maxControls}`);
    }
    let maskCount = 0;
    const seen = new Set();

    controls.forEach((ctrl, i) => {
        const path = `controls[${i}]`;
        if (!ctrl || typeof ctrl !== "object" || Array.isArray(ctrl)) {
            push("unknown_type", path, "contrôle illisible (objet attendu)");
            return;
        }
        if (typeof ctrl.id !== "string" || ctrl.id === "") {
            push("out_of_bounds", `${path}.id`, "`id` manquant (chaîne non vide attendue)");
        } else if (seen.has(ctrl.id)) {
            push("duplicate_id", `${path}.id`, `id « ${ctrl.id} » déjà utilisé`);
        } else {
            seen.add(ctrl.id);
        }

        if (ctrl.type === MASK_TYPE) {
            maskCount += 1;
            if (typeof ctrl.file !== "string" || ctrl.file === "") {
                push("mask_ref_unknown", `${path}.file`, "un contrôle mask doit référencer un fichier de masque");
            } else if (Array.isArray(options.maskIds) && !options.maskIds.includes(ctrl.file)) {
                push("mask_ref_unknown", `${path}.file`, `masque « ${ctrl.file} » non fourni`);
            }
            if (ctrl.value !== undefined && !isNum(ctrl.value)) {
                push("out_of_bounds", `${path}.value`, "le feather doit être un nombre");
            } else if (isNum(ctrl.value) && (ctrl.value < 0 || ctrl.value > 64)) {
                push("out_of_bounds", `${path}.value`, `feather hors bornes [0, 64] : ${ctrl.value}`);
            }
            return;
        }

        const def = CONTROL_BY_ID[ctrl.type];
        if (!def) {
            push("unknown_type", `${path}.type`, `type de contrôle inconnu : ${String(ctrl.type)}`);
            return;
        }
        if (def.model === "zones") {
            const zones = zonesOf(ctrl);
            for (const zone of ZONE_KEYS) {
                const v = zones[zone];
                if (!isNum(v)) {
                    push("out_of_bounds", `${path}.zones.${zone}`, "valeur de bande non numérique");
                } else if (v < def.min || v > def.max) {
                    push("out_of_bounds", `${path}.zones.${zone}`, `${v} hors bornes [${def.min}, ${def.max}] pour ${def.id}`);
                }
            }
            return;
        }
        if (!isNum(ctrl.value)) {
            push("out_of_bounds", `${path}.value`, "valeur non numérique");
        } else if (ctrl.value < def.min || ctrl.value > def.max) {
            push("out_of_bounds", `${path}.value`, `${ctrl.value} hors bornes [${def.min}, ${def.max}] pour ${def.id}`);
        }
    });

    if (maskCount > CONTROL_LIMITS.maxMasks) {
        push("too_many_controls", "controls", `${maskCount} masques pour un maximum de ${CONTROL_LIMITS.maxMasks}`);
    }

    const crop = state.crop;
    if (crop !== undefined && crop !== null) {
        if (typeof crop !== "object" || Array.isArray(crop)) {
            push("bad_crop", "crop", "`crop` doit être un objet {x,y,w,h}");
        } else {
            for (const k of ["x", "y", "w", "h"]) {
                if (!isNum(crop[k])) push("bad_crop", `crop.${k}`, "coordonnée de recadrage non numérique");
            }
            if (isNum(crop.x) && (crop.x < 0 || crop.x > 1)) push("bad_crop", "crop.x", "x hors [0,1]");
            if (isNum(crop.y) && (crop.y < 0 || crop.y > 1)) push("bad_crop", "crop.y", "y hors [0,1]");
            if (isNum(crop.w) && (crop.w <= 0 || crop.w > 1)) push("bad_crop", "crop.w", "w hors ]0,1]");
            if (isNum(crop.h) && (crop.h <= 0 || crop.h > 1)) push("bad_crop", "crop.h", "h hors ]0,1]");
        }
    }

    if (isNum(options.w) && isNum(options.h)) {
        if (options.w <= 0 || options.h <= 0) {
            push("out_of_bounds", "image", "dimensions d'image invalides");
        } else if (options.w * options.h > CONTROL_LIMITS.maxEditPixels) {
            push("out_of_bounds", "image", `${options.w * options.h} pixels pour un maximum de ${CONTROL_LIMITS.maxEditPixels}`);
        }
        if (options.w > CONTROL_LIMITS.maxMaskSide || options.h > CONTROL_LIMITS.maxMaskSide) {
            push("out_of_bounds", "image", `côté supérieur à ${CONTROL_LIMITS.maxMaskSide}`);
        }
    }
    if (isNum(options.maskBytes) && options.maskBytes > CONTROL_LIMITS.maxMaskBytes) {
        push("out_of_bounds", "masks", `${options.maskBytes} octets de masque pour un maximum de ${CONTROL_LIMITS.maxMaskBytes}`);
    }

    return { ok: errors.length === 0, errors };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 4. PIPELINE
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Vrai si une valeur tonale est exactement neutre (en millièmes). */
function isNeutralValue(type, value) {
    if (!isNum(value)) return true;
    return milli(value) === milli(NEUTRAL_VALUES[type]);
}

/** Vrai si un effet spatial a un effet visible. */
function spatialHasEffect(type, value) {
    if (!isNum(value)) return false;
    if (type === "pixelate") return px(value) >= 2;
    if (type === "blur") return px(value) > 0;
    if (type === "sharpen" || type === "vignette") return milli(value) > 0;
    return false;
}

/** Crop fractionnaire normalisé (borné), ou null. */
function cropFraction(state) {
    if (!state || typeof state !== "object") return null;
    const src = (state.crop && typeof state.crop === "object" && !Array.isArray(state.crop)) ? state.crop : null;
    if (!src) return null;
    const xp = clampInt(milli(isNum(src.x) ? src.x : 0), 0, 1000);
    const yp = clampInt(milli(isNum(src.y) ? src.y : 0), 0, 1000);
    const wp = clampInt(milli(isNum(src.w) ? src.w : 1), 1, 1000);
    const hp = clampInt(milli(isNum(src.h) ? src.h : 1), 1, 1000);
    return { xp, yp, wp, hp };
}

/**
 * Construit la pipeline exécutable d'un état d'édition.
 *   segments : dans l'ordre du fichier ; chaque `mask` ouvre un segment.
 *              `{maskId, maskFile, feather, passes:[{type,zone,value}], spatial}`
 *   crop     : rectangle FRACTIONNAIRE normalisé ({x,y,w,h} ∈ [0,1]) ou null ;
 *              `resolveCrop` le convertit en pixels entiers.
 * @param {object} edits
 * @returns {{segments:Array, crop:({x:number,y:number,w:number,h:number}|null)}}
 */
export function buildPipeline(edits) {
    const state = normalizeEdits(edits);
    const controls = (state && Array.isArray(state.controls)) ? state.controls : [];

    const segments = [];
    let current = { maskId: null, maskFile: null, feather: 0, passes: [], spatial: [] };
    const flush = () => {
        if (current.passes.length || current.spatial.length || current.maskId) segments.push(current);
        current = { maskId: null, maskFile: null, feather: 0, passes: [], spatial: [] };
    };

    for (const ctrl of controls) {
        if (!ctrl || typeof ctrl !== "object") continue;
        const type = ctrl.type;
        if (type === MASK_TYPE) {
            flush();
            current.maskId = typeof ctrl.id === "string" ? ctrl.id : null;
            current.maskFile = typeof ctrl.file === "string" ? ctrl.file : null;
            current.feather = isNum(ctrl.value) ? ctrl.value : 0;
            continue;
        }
        if (TONAL_TYPES.includes(type)) {
            // Ordre NORMATIF : all → shadows → midtones → highlights.
            const zones = zonesOf(ctrl);
            for (const zone of ZONE_KEYS) {
                const value = zones[zone];
                if (isNeutralValue(type, value)) continue;
                current.passes.push({ type, zone, value });
            }
            continue;
        }
        if (SPATIAL_TYPES.includes(type)) {
            if (spatialHasEffect(type, ctrl.value)) current.spatial.push({ type, value: ctrl.value });
            continue;
        }
        // Type inconnu : ignoré au rendu (validateEdits le signale).
    }
    flush();

    const frac = cropFraction(state);
    let crop = null;
    if (frac) {
        crop = { x: frac.xp / 1000, y: frac.yp / 1000, w: frac.wp / 1000, h: frac.hp / 1000 };
    }
    return { segments, crop };
}

/**
 * Résout le recadrage d'un état d'édition en un rectangle ENTIER pour `w×h`.
 * Rend le rectangle complet quand aucun crop n'est demandé.
 * @param {object} edits état d'édition (ou objet crop brut)
 * @param {number} w largeur de l'image d'entrée
 * @param {number} h hauteur de l'image d'entrée
 * @returns {{x:number,y:number,w:number,h:number}}
 */
export function resolveCrop(edits, w, h) {
    const W = clampInt(isNum(w) ? Math.round(w) : 0, 0, CONTROL_LIMITS.maxMaskSide);
    const H = clampInt(isNum(h) ? Math.round(h) : 0, 0, CONTROL_LIMITS.maxMaskSide);
    if (W <= 0 || H <= 0) return { x: 0, y: 0, w: 0, h: 0 };
    const state = (edits && typeof edits === "object" && (edits.controls !== undefined || edits.v !== undefined || edits.crop !== undefined))
        ? edits
        : { crop: edits };
    const frac = cropFraction(state);
    if (!frac) return { x: 0, y: 0, w: W, h: H };
    const x = Math.min(rdiv(frac.xp * W, 1000), W - 1);
    const y = Math.min(rdiv(frac.yp * H, 1000), H - 1);
    const cw = clampInt(rdiv(frac.wp * W, 1000), 1, W - x);
    const ch = clampInt(rdiv(frac.hp * H, 1000), 1, H - y);
    return { x, y, w: cw, h: ch };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 5. PASSE TONALE (un type, une bande, une valeur)
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Décalage de teinte en 1/1536 de tour, table de 360 entrées (degrés). */
const HUE_ANGLEDEN = 1536;
const HUE_SECTOR = 256; // 1536 / 6 secteurs de 60°
const HUE_SHIFT_LUT = (function buildHueShiftLut() {
    const lut = new Array(360);
    for (let deg = 0; deg < 360; deg += 1) lut[deg] = rdiv(deg * HUE_ANGLEDEN, 360);
    return Object.freeze(lut);
})();

/** Table de décalage de teinte (sérialisable ; 360 entrées). */
export const HUE_SHIFT_TABLE = HUE_SHIFT_LUT;

/** Effectif minimal (pixels) pour qu'une table exacte soit RENTABLE. */
const TONAL_TABLE_MIN_PIXELS = 16384;

/**
 * Table 256 entrées d'un décalage de canal (brightness / contrast) : MÊME
 * expression que le calcul direct (rdiv + clampInt), une fois par passe.
 */
function buildChannelLut(type, f) {
    const lut = new Uint8Array(256);
    for (let c = 0; c < 256; c += 1) {
        lut[c] = (type === "brightness")
            ? clampInt(rdiv(c * f, 1000), 0, 255)
            : clampInt(128 + rdiv((c - 128) * f, 1000), 0, 255);
    }
    return lut;
}

/**
 * Table 65 536 entrées [luma·256 + canal] de la saturation : MÊME expression
 * que le calcul direct `clampInt(rdiv(1000·y + (c − y)·f, 1000), 0, 255)`.
 */
function buildSaturationLut(f) {
    const lut = new Uint8Array(65536);
    for (let y = 0; y < 256; y += 1) {
        const base = y * 256;
        for (let c = 0; c < 256; c += 1) {
            lut[base + c] = clampInt(rdiv(1000 * y + (c - y) * f, 1000), 0, 255);
        }
    }
    return lut;
}

/**
 * Passe tonale « par canal » (brightness / contrast) : la transformation d'un
 * canal ne dépend QUE de sa valeur → table de 256 entrées.
 */
function tonalByChannel(buf, n, weights, lut) {
    if (!weights) {
        for (let i = 0; i < n * 4; i += 4) {
            buf[i] = lut[buf[i]];
            buf[i + 1] = lut[buf[i + 1]];
            buf[i + 2] = lut[buf[i + 2]];
        }
        return buf;
    }
    for (let i = 0; i < n * 4; i += 4) {
        const r = buf[i];
        const g = buf[i + 1];
        const b = buf[i + 2];
        const m = weights[luma(r, g, b)];
        if (m === 0) continue;
        if (m === 255) {
            buf[i] = lut[r]; buf[i + 1] = lut[g]; buf[i + 2] = lut[b];
        } else {
            buf[i] = mixChannel(r, lut[r], m);
            buf[i + 1] = mixChannel(g, lut[g], m);
            buf[i + 2] = mixChannel(b, lut[b], m);
        }
    }
    return buf;
}

/** Passe de saturation (matrice Rec.601) : luma calculée UNE fois par pixel. */
function tonalSaturation(buf, n, weights, f, useTable) {
    const lut = useTable ? buildSaturationLut(f) : null;
    for (let i = 0; i < n * 4; i += 4) {
        const r = buf[i];
        const g = buf[i + 1];
        const b = buf[i + 2];
        const y = luma(r, g, b);
        const m = weights ? weights[y] : 255;
        if (m === 0) continue;
        let tr;
        let tg;
        let tb;
        if (lut) {
            const base = y * 256;
            tr = lut[base + r];
            tg = lut[base + g];
            tb = lut[base + b];
        } else {
            tr = clampInt(rdiv(1000 * y + (r - y) * f, 1000), 0, 255);
            tg = clampInt(rdiv(1000 * y + (g - y) * f, 1000), 0, 255);
            tb = clampInt(rdiv(1000 * y + (b - y) * f, 1000), 0, 255);
        }
        if (m === 255) {
            buf[i] = tr; buf[i + 1] = tg; buf[i + 2] = tb;
        } else {
            buf[i] = mixChannel(r, tr, m);
            buf[i + 1] = mixChannel(g, tg, m);
            buf[i + 2] = mixChannel(b, tb, m);
        }
    }
    return buf;
}

/**
 * Passe de teinte : rotation HSV entière (1/1536 de tour, aucun flottant)
 * INLINÉE dans la boucle de pixels (aucun objet alloué par pixel). Un pixel
 * sans saturation (max == min) est inchangé — donc hors du calcul du masque,
 * qui ne fait que recomposer une valeur identique à l'entrée.
 */
function tonalHue(buf, n, weights, value) {
    const degInt = ((Math.round(isNum(value) ? value : 0) % 360) + 360) % 360;
    const shift = HUE_SHIFT_LUT[degInt];
    for (let i = 0; i < n * 4; i += 4) {
        const r = buf[i];
        const g = buf[i + 1];
        const b = buf[i + 2];
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const d = mx - mn;
        if (d === 0) continue; // pixel sans saturation : inchangé (aucun m)
        let num;
        if (mx === r) num = g - b;
        else if (mx === g) num = b - r + 2 * d;
        else num = r - g + 4 * d;
        let t = rdiv(num * HUE_SECTOR, d);
        t = ((t % HUE_ANGLEDEN) + HUE_ANGLEDEN) % HUE_ANGLEDEN;
        t = (t + shift) % HUE_ANGLEDEN;
        const sector = Math.floor(t / HUE_SECTOR);
        const frac = t - sector * HUE_SECTOR;
        const x = rdiv(d * frac, HUE_SECTOR);
        const x2 = d - x;
        let tr;
        let tg;
        let tb;
        switch (sector) {
            case 0: tr = mx; tg = mn + x; tb = mn; break;
            case 1: tr = mn + x2; tg = mx; tb = mn; break;
            case 2: tr = mn; tg = mx; tb = mn + x; break;
            case 3: tr = mn; tg = mn + x2; tb = mx; break;
            case 4: tr = mn + x; tg = mn; tb = mx; break;
            default: tr = mx; tg = mn; tb = mn + x2; break;
        }
        tr = clampInt(tr, 0, 255);
        tg = clampInt(tg, 0, 255);
        tb = clampInt(tb, 0, 255);
        const m = weights ? weights[luma(r, g, b)] : 255;
        if (m === 0) continue;
        if (m === 255) {
            buf[i] = tr; buf[i + 1] = tg; buf[i + 2] = tb;
        } else {
            buf[i] = mixChannel(r, tr, m);
            buf[i + 1] = mixChannel(g, tg, m);
            buf[i + 2] = mixChannel(b, tb, m);
        }
    }
    return buf;
}

/**
 * Applique UNE passe tonale à `buf` (en place), bande comprise.
 * Le masque est calculé sur l'image ENTRANTE de la passe, puis composite.
 *
 * P3e — OPTIMISATION BIT-EXACTE : la transformation d'un canal est remplacée
 * par une TABLE construite avec les MÊMES expressions (`rdiv`/`clampInt`) que
 * le calcul direct ; pour la teinte, la rotation est inlinée (aucun objet
 * alloué par pixel). Aucune valeur approchée n'est introduite : la sortie est
 * identique octet pour octet (parité 0 LSB verrouillée par les digests
 * PARITY_DIGESTS + tests/holaf-image-editor.test.js).
 */
function applyOneTonalPass(buf, w, h, type, zone, value) {
    const weights = zone === "all" ? null : ZONE_WEIGHT_TABLE[zone];
    const f = milli(value);
    const n = w * h;
    if (n <= 0) return buf;
    if (type === "brightness" || type === "contrast") {
        return tonalByChannel(buf, n, weights, buildChannelLut(type, f));
    }
    if (type === "saturation") {
        return tonalSaturation(buf, n, weights, f, n >= TONAL_TABLE_MIN_PIXELS);
    }
    if (type === "hue") return tonalHue(buf, n, weights, value);
    return buf;
}

/**
 * Applique une liste de passes tonales (chacune matérialisée en uint8).
 * @param {Uint8Array|Uint8ClampedArray} rgba table RGBA d'entrée
 * @param {number} w @param {number} h
 * @param {Array<{type:string,zone:string,value:number}>} passes
 * @returns {Uint8ClampedArray} nouveau tableau
 */
export function applyTonalPasses(rgba, w, h, passes) {
    const out = new Uint8ClampedArray(rgba);
    const list = Array.isArray(passes) ? passes : [];
    for (const pass of list) {
        if (!pass || typeof pass !== "object") continue;
        if (!TONAL_TYPES.includes(pass.type)) continue;
        if (!ZONE_KEYS.includes(pass.zone)) continue;
        if (!isNum(pass.value)) continue;
        if (isNeutralValue(pass.type, pass.value)) continue;
        applyOneTonalPass(out, w, h, pass.type, pass.zone, pass.value);
    }
    return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 6. EFFETS SPATIAUX
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Noyau de flou maximal (impair). */
const BLUR_MAX_KERNEL = 101;
/** Noyau de feather maximal (impair). */
const FEATHER_MAX_KERNEL = 63;

/**
 * BOX BLUR ENTIER séparable d'un tableau RGBA (R,G,B seulement, alpha
 * transporté tel quel), bords répliqués (indice borné à [0, n-1], écrit ici
 * sans appel de fonction).
 * P3e : sommes glissantes des TROIS canaux fusionnées en une seule passe
 * mémoire par ligne/colonne — même arithmétique `(somme + k//2) // k` que la
 * spécification (`PARITY_SPEC.boxBlur`), sortie identique octet pour octet.
 * @returns {Uint8ClampedArray}
 */
function boxBlurRGBA(src, w, h, k) {
    const out = new Uint8ClampedArray(src.length);
    if (k <= 1) { out.set(src); return out; }
    const half = (k - 1) >> 1;
    const kHalf = k >> 1;
    const wLast = w - 1;
    const hLast = h - 1;
    const tmp = new Uint8ClampedArray(src.length);
    // Passe horizontale.
    for (let y = 0; y < h; y += 1) {
        const row = y * w;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        for (let j = -half; j <= half; j += 1) {
            const jj = j < 0 ? 0 : (j > wLast ? wLast : j);
            const si = (row + jj) * 4;
            sr += src[si]; sg += src[si + 1]; sb += src[si + 2];
        }
        for (let x = 0; x < w; x += 1) {
            const di = (row + x) * 4;
            tmp[di] = Math.floor((sr + kHalf) / k);
            tmp[di + 1] = Math.floor((sg + kHalf) / k);
            tmp[di + 2] = Math.floor((sb + kHalf) / k);
            tmp[di + 3] = src[di + 3];
            const xr = x + half + 1;
            const xl = x - half;
            const ir = (row + (xr > wLast ? wLast : xr)) * 4;
            const il = (row + (xl < 0 ? 0 : xl)) * 4;
            sr += src[ir] - src[il];
            sg += src[ir + 1] - src[il + 1];
            sb += src[ir + 2] - src[il + 2];
        }
    }
    // Passe verticale.
    for (let x = 0; x < w; x += 1) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        for (let j = -half; j <= half; j += 1) {
            const jj = j < 0 ? 0 : (j > hLast ? hLast : j);
            const si = (jj * w + x) * 4;
            sr += tmp[si]; sg += tmp[si + 1]; sb += tmp[si + 2];
        }
        for (let y = 0; y < h; y += 1) {
            const di = (y * w + x) * 4;
            out[di] = Math.floor((sr + kHalf) / k);
            out[di + 1] = Math.floor((sg + kHalf) / k);
            out[di + 2] = Math.floor((sb + kHalf) / k);
            out[di + 3] = tmp[di + 3];
            const yr = y + half + 1;
            const yl = y - half;
            const ir = ((yr > hLast ? hLast : yr) * w + x) * 4;
            const il = ((yl < 0 ? 0 : yl) * w + x) * 4;
            sr += tmp[ir] - tmp[il];
            sg += tmp[ir + 1] - tmp[il + 1];
            sb += tmp[ir + 2] - tmp[il + 2];
        }
    }
    return out;
}

/** BOX BLUR ENTIER d'un canal de gris (masque), même noyau et même arrondi. */
function boxBlurGray(src, w, h, k) {
    if (k <= 1) return new Uint8ClampedArray(src);
    const half = (k - 1) >> 1;
    const kHalf = k >> 1;
    const wLast = w - 1;
    const hLast = h - 1;
    const tmp = new Uint8ClampedArray(src.length);
    const out = new Uint8ClampedArray(src.length);
    for (let y = 0; y < h; y += 1) {
        const row = y * w;
        let sum = 0;
        for (let j = -half; j <= half; j += 1) {
            const jj = j < 0 ? 0 : (j > wLast ? wLast : j);
            sum += src[row + jj];
        }
        for (let x = 0; x < w; x += 1) {
            tmp[row + x] = Math.floor((sum + kHalf) / k);
            const xr = x + half + 1;
            const xl = x - half;
            sum += src[row + (xr > wLast ? wLast : xr)];
            sum -= src[row + (xl < 0 ? 0 : xl)];
        }
    }
    for (let x = 0; x < w; x += 1) {
        let sum = 0;
        for (let j = -half; j <= half; j += 1) {
            const jj = j < 0 ? 0 : (j > hLast ? hLast : j);
            sum += tmp[jj * w + x];
        }
        for (let y = 0; y < h; y += 1) {
            out[y * w + x] = Math.floor((sum + kHalf) / k);
            const yr = y + half + 1;
            const yl = y - half;
            sum += tmp[(yr > hLast ? hLast : yr) * w + x];
            sum -= tmp[(yl < 0 ? 0 : yl) * w + x];
        }
    }
    return out;
}

/** Noyau de flou d'une valeur en px : `2·round(v) + 1`, borné. */
function blurKernel(value) {
    const radius = Math.max(0, px(value));
    const k = 2 * radius + 1;
    return k > BLUR_MAX_KERNEL ? BLUR_MAX_KERNEL : k;
}

/** Noyau de feather d'un rayon en px : `2·round(f) + 1`, borné à 63. */
function featherKernel(feather) {
    if (!isNum(feather) || feather <= 0) return 1;
    const k = 2 * px(feather) + 1;
    if (k <= 1) return 1;
    return k > FEATHER_MAX_KERNEL ? FEATHER_MAX_KERNEL : k;
}

/* ── Vignette analytique (constantes de la spec) ────────────────────────── */
const VIG_SCALE = 4096;                       // unité de distance
const VIG_SCALE2 = VIG_SCALE * VIG_SCALE;     // 16777216
const VIG_INNER = 2253;                       // rdiv(550*4096, 1000)
const VIG_SPAN = 3686;                        // rdiv(900*4096, 1000)

/** Longueur de la table m(d) de la vignette : d max = isqrt(2·VIG_SCALE2) = 5792. */
const VIG_M_TABLE_LEN = 8192;

/**
 * Assombrit radialement `buf` selon la formule analytique unique.
 * P3e : ux/uy précalculés par colonne/ligne et m(d) en table (mêmes
 * expressions `rdiv`/`clampInt` : aucune valeur approchée, sortie identique).
 */
function applyVignette(buf, w, h, intensity) {
    const iMilli = Math.max(0, milli(intensity));
    if (iMilli <= 0) return buf;
    const w2 = w * w;
    const h2 = h * h;
    const uxT = new Int32Array(w);
    for (let x = 0; x < w; x += 1) {
        const qx = 2 * x + 1 - w;
        uxT[x] = Math.floor((qx * qx * VIG_SCALE2) / w2);
    }
    const uyT = new Int32Array(h);
    for (let y = 0; y < h; y += 1) {
        const qy = 2 * y + 1 - h;
        uyT[y] = Math.floor((qy * qy * VIG_SCALE2) / h2);
    }
    const mOfD = new Uint8Array(VIG_M_TABLE_LEN);
    for (let d = 0; d < VIG_M_TABLE_LEN; d += 1) {
        const a = clampInt(rdiv((d - VIG_INNER) * 255, VIG_SPAN), 0, 255);
        mOfD[d] = clampInt(rdiv(iMilli * a * 7, 10000), 0, 255);
    }
    const out = new Uint8ClampedArray(buf.length);
    for (let y = 0; y < h; y += 1) {
        const uy = uyT[y];
        for (let x = 0; x < w; x += 1) {
            const d = isqrt(uxT[x] + uy);
            const m = mOfD[d];
            const i = (y * w + x) * 4;
            if (m === 0) {
                out[i] = buf[i]; out[i + 1] = buf[i + 1]; out[i + 2] = buf[i + 2];
            } else {
                const keep = 255 - m;
                out[i] = rdiv(buf[i] * keep, 255);
                out[i + 1] = rdiv(buf[i + 1] * keep, 255);
                out[i + 2] = rdiv(buf[i + 2] * keep, 255);
            }
            out[i + 3] = buf[i + 3];
        }
    }
    return out;
}

/** Pixelate : blocs s×s, représentant = pixel supérieur gauche. */
function applyPixelate(buf, w, h, value) {
    const s = Math.max(2, px(value));
    const out = new Uint8ClampedArray(buf.length);
    const bxT = new Int32Array(w);
    for (let x = 0; x < w; x += 1) bxT[x] = x - (x % s);
    for (let y = 0; y < h; y += 1) {
        const by = y - (y % s);
        const row = y * w;
        const byRow = by * w;
        for (let x = 0; x < w; x += 1) {
            const si = (byRow + bxT[x]) * 4;
            const di = (row + x) * 4;
            out[di] = buf[si];
            out[di + 1] = buf[si + 1];
            out[di + 2] = buf[si + 2];
            out[di + 3] = buf[si + 3];
        }
    }
    return out;
}

/**
 * Unsharp entier, sans seuil, rayon fixe 1 px (box 3×3).
 * P3e : table exacte [v·256 + flouté] (même expression `rdiv`/`clampInt`).
 */
function applySharpen(buf, w, h, value) {
    const f = Math.max(0, Math.min(3000, milli(value)));
    if (f <= 0) return new Uint8ClampedArray(buf);
    const blurred = boxBlurRGBA(buf, w, h, 3);
    const out = new Uint8ClampedArray(buf.length);
    if (w * h >= TONAL_TABLE_MIN_PIXELS) {
        const lut = new Uint8Array(65536);
        for (let v = 0; v < 256; v += 1) {
            const base = v * 256;
            for (let b = 0; b < 256; b += 1) {
                lut[base + b] = clampInt(v + rdiv((v - b) * f, 1000), 0, 255);
            }
        }
        for (let i = 0; i < buf.length; i += 4) {
            out[i] = lut[buf[i] * 256 + blurred[i]];
            out[i + 1] = lut[buf[i + 1] * 256 + blurred[i + 1]];
            out[i + 2] = lut[buf[i + 2] * 256 + blurred[i + 2]];
            out[i + 3] = buf[i + 3];
        }
        return out;
    }
    for (let i = 0; i < buf.length; i += 4) {
        for (let c = 0; c < 3; c += 1) {
            const v = buf[i + c];
            out[i + c] = clampInt(v + rdiv((v - blurred[i + c]) * f, 1000), 0, 255);
        }
        out[i + 3] = buf[i + 3];
    }
    return out;
}

/**
 * Applique une liste d'effets spatiaux, dans l'ordre reçu.
 * @param {Uint8Array|Uint8ClampedArray} rgba
 * @param {number} w @param {number} h
 * @param {Array<{type:string,value:number}>} spatial
 * @returns {Uint8ClampedArray}
 */
export function applySpatial(rgba, w, h, spatial) {
    let out = new Uint8ClampedArray(rgba);
    const list = Array.isArray(spatial) ? spatial : [];
    for (const eff of list) {
        if (!eff || typeof eff !== "object") continue;
        if (!SPATIAL_TYPES.includes(eff.type)) continue;
        if (!isNum(eff.value)) continue;
        if (!spatialHasEffect(eff.type, eff.value)) continue;
        if (eff.type === "blur") out = boxBlurRGBA(out, w, h, blurKernel(eff.value));
        else if (eff.type === "pixelate") out = applyPixelate(out, w, h, eff.value);
        else if (eff.type === "vignette") out = applyVignette(out, w, h, eff.value);
        else out = applySharpen(out, w, h, eff.value);
    }
    return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 7. COMPOSITE PAR MASQUE
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Composite `rgba` sur `base` à travers un masque de gris (0..255), feather
 * appliqué AU MASQUE (box blur entier) avant le composite.
 * @param {Uint8Array|Uint8ClampedArray} rgba résultat du segment
 * @param {Uint8Array|Uint8ClampedArray} base entrée du segment
 * @param {Uint8Array|Uint8ClampedArray} maskGray masque 0..255 (w·h octets)
 * @param {number} w @param {number} h
 * @param {number} [feather] rayon de feather en px
 * @returns {Uint8ClampedArray}
 */
export function compositeMask(rgba, base, maskGray, w, h, feather) {
    const n = w * h;
    if (!maskGray || maskGray.length < n) {
        throw new TypeError("compositeMask : masque de dimension insuffisante");
    }
    const k = featherKernel(feather);
    const mask = k > 1 ? boxBlurGray(maskGray, w, h, k) : maskGray;
    const out = new Uint8ClampedArray(rgba.length);
    for (let p = 0, i = 0; p < n; p += 1, i += 4) {
        const m = mask[p];
        out[i] = mixChannel(base[i], rgba[i], m);
        out[i + 1] = mixChannel(base[i + 1], rgba[i + 1], m);
        out[i + 2] = mixChannel(base[i + 2], rgba[i + 2], m);
        out[i + 3] = mixChannel(base[i + 3], rgba[i + 3], m);
    }
    return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 8. RENDU
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Recadre un tableau RGBA (rectangle entier). */
function cropBuffer(buf, w, h, rect) {
    const { x, y, w: cw, h: ch } = rect;
    const out = new Uint8ClampedArray(cw * ch * 4);
    for (let row = 0; row < ch; row += 1) {
        const src = ((y + row) * w + x) * 4;
        out.set(buf.subarray(src, src + cw * 4), row * cw * 4);
    }
    return out;
}

/** Retrouve le masque d'un segment (`file` d'abord, `id` ensuite). */
function findMask(masks, segment) {
    if (!masks || typeof masks !== "object") return null;
    const keys = [];
    if (segment.maskFile) keys.push(segment.maskFile);
    if (segment.maskId) keys.push(segment.maskId);
    for (const key of keys) {
        const m = masks[key];
        if (m && m.gray && typeof m.gray.length === "number") return m;
    }
    return null;
}

/**
 * Rend une image éditée. Toute la sémantique de la brique s'applique ici :
 * segments masqués (masque sur l'entrée du segment, feather au masque), passes
 * tonales (masque sur l'entrée de la passe), effets spatiaux, puis recadrage
 * EN DERNIER.
 *
 * Lève une `TypeError` si le tableau RGBA ne fait pas `w·h·4` octets et une
 * `RangeError` au-delà de `CONTROL_LIMITS.maxEditPixels` (erreurs d'hôte) ;
 * ne lève JAMAIS pour un contenu d'édition douteux (migration tolérante,
 * masque absent ⇒ segment global + avertissement).
 *
 * @param {Uint8Array|Uint8ClampedArray} rgba
 * @param {number} w @param {number} h
 * @param {object} edits
 * @param {{masks?:Object<string,{gray:Uint8Array,w:number,h:number}>}} [opts]
 * @returns {{rgba:Uint8ClampedArray,w:number,h:number,warnings:Array}}
 */
export function render(rgba, w, h, edits, opts) {
    const W = Math.round(w);
    const H = Math.round(h);
    if (!(W > 0) || !(H > 0)) throw new TypeError("render : dimensions invalides");
    if (W * H > CONTROL_LIMITS.maxEditPixels) {
        throw new RangeError(`render : ${W * H} pixels au-delà de ${CONTROL_LIMITS.maxEditPixels}`);
    }
    if (!rgba || rgba.length !== W * H * 4) {
        throw new TypeError(`render : tableau RGBA attendu (${W * H * 4} octets, reçu ${rgba ? rgba.length : 0})`);
    }

    const pipeline = buildPipeline(edits);
    const masks = (opts && opts.masks) || null;
    const warnings = [];
    let buf = new Uint8ClampedArray(rgba);
    let cw = W;
    let ch = H;

    for (const segment of pipeline.segments) {
        if (segment.passes.length === 0 && segment.spatial.length === 0) continue;
        const mask = segment.maskId ? findMask(masks, segment) : null;
        const base = mask ? new Uint8ClampedArray(buf) : null;
        if (segment.passes.length) buf = applyTonalPasses(buf, cw, ch, segment.passes);
        if (segment.spatial.length) buf = applySpatial(buf, cw, ch, segment.spatial);
        if (!segment.maskId) continue;
        if (mask && mask.w === cw && mask.h === ch) {
            buf = compositeMask(buf, base, mask.gray, cw, ch, segment.feather);
        } else {
            warnings.push({
                code: "mask_unresolved",
                path: segment.maskId,
                message: mask
                    ? `masque ${segment.maskId} de dimension incompatible (${mask.w}×${mask.h} au lieu de ${cw}×${ch}) : segment appliqué globalement`
                    : `masque ${segment.maskId} absent : segment appliqué globalement`,
            });
        }
    }

    if (pipeline.crop) {
        const rect = resolveCrop(edits, cw, ch);
        buf = cropBuffer(buf, cw, ch, rect);
        cw = rect.w;
        ch = rect.h;
    }

    return { rgba: buf, w: cw, h: ch, warnings };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 9. PARITÉ : spécification sérialisable, cas, exécution
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Spécification NORMATIVE sérialisable : tout ce qu'une autre implémentation
 * (Python) doit reproduire pour atteindre zéro LSB.
 */
export const PARITY_SPEC = Object.freeze({
    specVersion: 1,
    rounding: "half-up",
    clamp: Object.freeze([0, 255]),
    bandMaskSemantic: "pass-input",
    maskComposite: "out = base + (top - base) * m / 255 (rdiv, m ∈ 0..255)",
    userMaskSemantic: "segment-input, feather on the mask",
    zoneOrder: ZONE_KEYS,
    tonalPassesBeforeSpatial: true,
    luma: Object.freeze({ coefficients: Object.freeze([299, 587, 114]), scale: 1000, name: "rec601" }),
    saturationMatrix: "rec601",
    contrastPivot: 128,
    hue: Object.freeze({ space: "hsv-integer", unitsPerTurn: HUE_ANGLEDEN, unitsPerSector: HUE_SECTOR, shiftLutEntries: 360, zeroChromaUnchanged: true }),
    boxBlur: "(sum + k//2) // k, bords répliqués, séparable, R,G,B seuls",
    blurKernel: "2*round(value)+1",
    featherKernel: "2*round(feather)+1, borné à 63",
    pixelate: "bloc = max(2, round(value)), représentant = pixel supérieur gauche",
    vignette: Object.freeze({
        inner: VIG_INNER, span: VIG_SPAN, scale: VIG_SCALE, factorCeil: 0.7,
        intensityRange: Object.freeze([0, 1]), centerUntouched: true, formula: "a = clamp(rdiv((d-2253)*255, 3686)); m = clamp(rdiv(I*a*7, 10000)); out = rdiv(c*(255-m), 255)",
    }),
    sharpen: "unsharp entier, rayon box 3x3, sans seuil, amount = min(3, value)",
    cropApplied: "last",
    cropRect: "integer",
    alphaInTonalPasses: "unchanged",
    alphaInBlur: "unchanged",
    tolerance: Object.freeze({ maxAbsDiff: 0, unit: "LSB", scope: "all cases" }),
    structuralExceptions: Object.freeze([]),
});

/**
 * Générateur de motif déterministe (décrit ici pour que le portage serveur le
 * reproduise à l'identique). LCG 1103515245/12345 modulo 2^31, bits 16..23.
 * @param {string} name @param {number} w @param {number} h
 * @returns {Uint8ClampedArray}
 */
function patternBytes(name, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    const den = (n) => (n <= 0 ? 0 : n);
    let seed = 0x2f6b1d;
    const step = () => {
        seed = (Math.imul(1103515245, seed) + 12345) & 0x7fffffff;
        return (seed >>> 16) & 255;
    };
    for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
            const i = (y * w + x) * 4;
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 255;
            if (name === "gradient") {
                const dx = den(w - 1);
                const dy = den(h - 1);
                r = dx ? rdiv(x * 255, dx) : 0;
                g = dy ? rdiv(y * 255, dy) : 0;
                b = (dx + dy) ? rdiv((x + y) * 255, dx + dy) : 0;
            } else if (name === "noise") {
                r = step(); g = step(); b = step();
            } else if (name === "translucent") {
                r = step(); g = step(); b = step();
                a = 64 + ((step() * 3) >> 2);
            } else if (name === "extremes") {
                const v = ((x + y) & 1) ? 0 : 255;
                r = v; g = v; b = v;
            } else if (name === "flat") {
                r = 128; g = 128; b = 128;
            } else if (name === "black") {
                r = 0; g = 0; b = 0;
            } else if (name === "white") {
                r = 255; g = 255; b = 255;
            }
            out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = a;
        }
    }
    return out;
}

/** Motif de masque déterministe (gris 0..255). */
function maskPatternBytes(name, w, h) {
    const out = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
            let v;
            if (name === "leftHalf") v = x < Math.floor(w / 2) ? 255 : 0;
            else if (name === "gradientX") v = (w - 1) > 0 ? rdiv(x * 255, w - 1) : 0;
            else if (name === "blob") {
                const cx = w / 2;
                const cy = h / 2;
                const rr = Math.max(1, Math.floor(Math.min(w, h) / 3));
                v = ((x - cx) * (x - cx) + (y - cy) * (y - cy)) <= rr * rr ? 255 : 0;
            } else if (name === "rightHalf") v = x < Math.floor(w / 2) ? 0 : 255;
            else v = 255;
            out[y * w + x] = v;
        }
    }
    return out;
}

/* ── Base64 (encodeur/décodeur internes, sans module externe) ────────────── */

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (function buildLookup() {
    const t = new Int16Array(256).fill(-1);
    for (let i = 0; i < B64_CHARS.length; i += 1) t[B64_CHARS.charCodeAt(i)] = i;
    t["=".charCodeAt(0)] = -2;
    return t;
})();

/** Encode un tableau d'octets en base64 standard (sans padding superflu). */
function b64Encode(bytes) {
    let out = "";
    let i = 0;
    for (; i + 2 < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + B64_CHARS[(n >> 6) & 63] + B64_CHARS[n & 63];
    }
    const rest = bytes.length - i;
    if (rest === 1) {
        const n = bytes[i] << 16;
        out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + "==";
    } else if (rest === 2) {
        const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
        out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + B64_CHARS[(n >> 6) & 63] + "=";
    }
    return out;
}

/** Décode une chaîne base64 en Uint8ClampedArray. */
function b64Decode(str) {
    const clean = String(str || "").replace(/[^A-Za-z0-9+/]/g, "");
    const out = new Uint8ClampedArray(Math.floor((clean.length * 3) / 4));
    let o = 0;
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i += 1) {
        const v = B64_LOOKUP[clean.charCodeAt(i)];
        if (v < 0) continue;
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o] = (acc >> bits) & 255;
            o += 1;
        }
    }
    return o === out.length ? out : out.subarray(0, o);
}

/* ── Empreintes de référence (remplies par scripts/holaf-parity-emit.mjs) ── */

const PARITY_DIGESTS = Object.freeze({
    /* PARITY_DIGESTS:BEGIN */
    "id.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "id.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "id.4x4": "488f2883af1d57d88838e780267449fe7014c2a6fa745cc835207757120e9424",
    "id.8x8": "9b65d8ddc8d081a1a49e64895bd9a66557b308f6631d6cd4cf78d74a451da321",
    "id.16x16": "6cf4354a308a15199fd9bf287954800453d497cba22f922528af1f7eead1d614",
    "id.32x32": "f872360986df5d5aeb42b1e328823a0dd0cc49f1d51a2e7d1d4f490754a63f21",
    "z.brightness.all.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.brightness.shadows.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.brightness.midtones.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.brightness.highlights.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.contrast.all.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.contrast.shadows.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.contrast.midtones.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.contrast.highlights.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.saturation.all.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.saturation.shadows.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.saturation.midtones.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.saturation.highlights.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.hue.all.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.hue.shadows.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.hue.midtones.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.hue.highlights.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "z.brightness.all.2x2": "239c58a72b395d169330e71535d542b4a77c0f5060fda5f08617837af9178cd6",
    "z.brightness.shadows.2x2": "30fa3156cf17f4bcb28165862ad4d9d73b6ede08e9752e281af49c4384878b5d",
    "z.brightness.midtones.2x2": "e2725debcda6be0d218933f8ddefdd2535f2354e93d1aa3a9f6f9c1d666cb5fa",
    "z.brightness.highlights.2x2": "9f5f0339e2c942e1f9dc7968c23691dfe889b5d281c46ad97185f234c107f880",
    "z.contrast.all.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "z.contrast.shadows.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "z.contrast.midtones.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "z.contrast.highlights.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "z.saturation.all.2x2": "fe5ab3b64339d393e3f14104edcece8d942f7b977814a28e6b522d098f2e7be4",
    "z.saturation.shadows.2x2": "6e5d18d8591cddef03825dbf1eb2933ab450fd9556b53b0fad6c3243f3699f89",
    "z.saturation.midtones.2x2": "17240151e712104338decf7ba64ddb6cb89bae0405e4936c6a0d89258fb51c6c",
    "z.saturation.highlights.2x2": "feb4f3bf73ad9f7e8596fa2be676cc1903874686a672f960ba33fc1c0112528f",
    "z.hue.all.2x2": "185eee709fd26dd87b8db5a9981eeb081f5667fefddad844df66b4bb80fc1918",
    "z.hue.shadows.2x2": "a1c0ddab132d4fa593a2ce31614a805c1f0c73279afe2075060c8bae5ef54553",
    "z.hue.midtones.2x2": "f1a28249eac5cd7c2e0361b4d250b43496605b1656fecd903058873628b95efe",
    "z.hue.highlights.2x2": "c54b7bf7f2168b7ef79d2f37e21e35e3ef08a2864dcf1765530651493ff8f7db",
    "z.brightness.all.4x4": "39c33dbe7d82cc377e4076c7b4ba596250f1e0c37a69ccf93bcba8eb1e782371",
    "z.brightness.shadows.4x4": "33f28c7148e23442b5a2b54f231b723d804a27383459421c1a08ca4e3b812d78",
    "z.brightness.midtones.4x4": "e2b9552d1e5027062fe718f3a962f4826c1f1e5f1ccdeb94fd3f65e4f9f7db16",
    "z.brightness.highlights.4x4": "34cb2fc84379e92aaddfd89530337364a8fbd6dd3ff2e77c12bf4aeac317dadb",
    "z.contrast.all.4x4": "6110cc9b0cc4e98e1dc7ca4ee914f68f89b61fa7ed236644f63b3ed57184518f",
    "z.contrast.shadows.4x4": "c93b3f98833901117320faf44f80a97e9a75b304b1b312eff0d302de8aa81f98",
    "z.contrast.midtones.4x4": "ebeaaca7e3729a27606cd68f8f01135f4063b919d58fb9b3b108038a7cfb18e3",
    "z.contrast.highlights.4x4": "80ee54e060243a6d09bea09b59961610e54aeb706e026cdba3c4f226b1e4c06a",
    "z.saturation.all.4x4": "4710c55eec83170d602593b808b59d9a931dceb1b40b477548713be21707fca2",
    "z.saturation.shadows.4x4": "1cb531e2f48a76e0a8bd2c9ea5cf069caf547818d8bd12220e90f97495d734a5",
    "z.saturation.midtones.4x4": "405a3a9f745cdd474aff89f6a8ca7b8b0a1c05910464c659464a00faf59c0010",
    "z.saturation.highlights.4x4": "a961d12e40360fd453165be41bf14785fe68ee2e36e8e5dc2ef01da8234717f8",
    "z.hue.all.4x4": "0706e71892227a5a31a526669a8cb2dcfcaa153ad22d9da7de9a538bb080735d",
    "z.hue.shadows.4x4": "acaa9e164c3652dfe74552d66afe51749cf1be820895989ca0d6aae502d0d58d",
    "z.hue.midtones.4x4": "e67dd6a31b470c6d3f63761f254443bc413539167e2b19200f7e525c713e341e",
    "z.hue.highlights.4x4": "71895490207ea95d127873c4cc480a9a1272f0c50cdb0111387295faa277c181",
    "z.brightness.all.8x8": "edd453bf539d1bb4ff18b2c401e2b457b5e309942f0f7ed1a432597138a1481f",
    "z.brightness.shadows.8x8": "bbaafb17f3640f9c952e1ded5f0a34a1e6a4ff2aeaf34f9c039e308cf1e662f1",
    "z.brightness.midtones.8x8": "1876fc441d477cb75853871995969c065bb6c5246a5a638aa6f96c21943c581b",
    "z.brightness.highlights.8x8": "99c28f2a51179cb89a9f57fa5aada898a4d1fbce59c0e3a03752c166fd47b4b3",
    "z.contrast.all.8x8": "9f94d0b842275807e05a62ccc0efdd59a73a856f40ed168b0d290144aa814b09",
    "z.contrast.shadows.8x8": "e8c82767d0a49b6520c4471861ec964a4d5e1c342d5074a2cc995138688c4429",
    "z.contrast.midtones.8x8": "9ad68119adeb3b07d23f4e2ade9e0583451d405d45756554c62ec655be3f509b",
    "z.contrast.highlights.8x8": "e0b5ce8e80f22b2c4a6395f9f91dfd1210c421edd4c81735f1784e49019b908f",
    "z.saturation.all.8x8": "fb48155bb7ff4f17a3d3395bf10f165e12198e20dfb7aa42af93452113f17ff2",
    "z.saturation.shadows.8x8": "fde64f80c2e21fcccfb7cc2e49a4e924f47cd5bda4216c88ebae534d2610e827",
    "z.saturation.midtones.8x8": "f8b9901f160e9793cd71eafe80b518de283707125207b7027f2d1550db5054d0",
    "z.saturation.highlights.8x8": "88a34f8977b56ccf0438f3dc5db6d7d68ed58c9194aa474ad2af03f64abe264d",
    "z.hue.all.8x8": "80fed40e6f433b3612af25c2f151eefb1783c5ff17025a13cccba984f37487c9",
    "z.hue.shadows.8x8": "b043fcd6830898ef43429d2ea8a233c9bef2e7108de8d6a746a4151fec337161",
    "z.hue.midtones.8x8": "ebb1b29be0bd27f7aab1e07c74929eec1fc9ede3454ac40a666e0c0fae425877",
    "z.hue.highlights.8x8": "6bad4130c1b3873d3965700e2c0c227818cf9d38f405d09bb2471e215d0d3713",
    "z.brightness.all.16x16": "8315e4eff6d0c6ccf85b49ec2b23326757ea1c64861412a53b3ec2189ed62647",
    "z.brightness.shadows.16x16": "5c1a98ab1083988cfd1f0a76dca3df4ab02acd57ecbb21b0809ec870584d2130",
    "z.brightness.midtones.16x16": "bf3f7804401aa851b17b0ade204557a9e3c65072356014cdd9b0bbcc9b1efa96",
    "z.brightness.highlights.16x16": "2eaca1ba1dec08c00ea9e440a0686a98c2b11591973383bdafb2f7a21fbfb09d",
    "z.contrast.all.16x16": "f8ad3ed8644b594b479d39b226de7a9261c8117a6feabb98dba0ea627b963b7e",
    "z.contrast.shadows.16x16": "7a6a67a61ba85cec853413a12f1d932805e251b43ae85553f029b6891b8fec9c",
    "z.contrast.midtones.16x16": "dade813b4c22e0ddce86ea5fb49b7f35c06c5c72979eec734c4eab468fa31ee7",
    "z.contrast.highlights.16x16": "23743f9ac35cabbe074ea6d1c7a4fe44588ed2d5d88802bca10af198932b939a",
    "z.saturation.all.16x16": "0d2d4dac98312c1c4fb60dfab7d7e71e9341438387a6f2cbf4ca00bd840a2070",
    "z.saturation.shadows.16x16": "ad1ce588003437665c420302ee7b9411239e71343b9b67e5f879948126d9aad9",
    "z.saturation.midtones.16x16": "7f8e1dfba078ed43984aa6b5ddc7c9076d5010bc8615c17461d7c1c35ab13fbe",
    "z.saturation.highlights.16x16": "0e454a49f4add3ce67527ebf7cb8e1da9eeb4d777705fb189689d316e41a2c84",
    "z.hue.all.16x16": "2c0e1e5a77dd4d1e45b9fea039fd84dc6edb2540975be120a25ac2f0bd0d9a60",
    "z.hue.shadows.16x16": "e0ff15f6ce77c42141bbf891f9a027093160ccafd08230f9ceca2c7b6605a788",
    "z.hue.midtones.16x16": "2e71a814e9c65ba7c8e10121f003c58f101c9d7fb24bba68351802082436197e",
    "z.hue.highlights.16x16": "c95f0ed3cf54eb9ab6966301045f9045af42692a3cb53d7b8c674e064023a04b",
    "z.brightness.all.32x32": "48634bf7ac1b12e93fd040ac3a552b8d69fa9d06eba8acd25db8a0926a4dfb2f",
    "z.brightness.shadows.32x32": "d9dcc5a17359434a2229f9f8b1621455701c94fa3f6c6a881be010f2838f2907",
    "z.brightness.midtones.32x32": "4593daada92dd97686171fac496797c47321cd9465f96f694e30176789dd9cc3",
    "z.brightness.highlights.32x32": "1a70959a5f6ed1d51ec4d64836c10f28981643e701ac881f9a2a7a7e7cc8ee9d",
    "z.contrast.all.32x32": "6f3daedf236795ea67a28b0cba5dfa688a8dde8a9bcf17dd6b2d4754b6d1a52a",
    "z.contrast.shadows.32x32": "b7b10be4ee018860da7df88805d7fae8ffb0a6d50504eeecaf5537f20d55e111",
    "z.contrast.midtones.32x32": "e24229061e6410c4e78476ad0ce61a0d7f6903f39300b1f2d066a451c2f74307",
    "z.contrast.highlights.32x32": "3f482cccd4ce8f38d27818bbda73ebcd812c840e250968e4445f1d98089d2874",
    "z.saturation.all.32x32": "f9aad487ed5b9f01d7301e6f5751210c947e37fca42f05aa140cb3668788b118",
    "z.saturation.shadows.32x32": "17c88f1ba53fef2f21b59cb08cee5759c76aed7480cd379b36451bac421af451",
    "z.saturation.midtones.32x32": "13d7bfb3ccf605fe9bbaa94094d457507cbf34c8eb368f8757c33acd5788e729",
    "z.saturation.highlights.32x32": "0d57bf1bda3e1351e41711698f87678d6d76145bef978adf115beefcdfeb3a6c",
    "z.hue.all.32x32": "cfaaab9886922f2792371be59740c776adb4a69f199b79a8e900a9befcfe7f77",
    "z.hue.shadows.32x32": "e7051182425affdf94171a60fc454aca777fa1065b1bdf46b3fb445f0245b0f4",
    "z.hue.midtones.32x32": "3b1dffcbe790da4297da1ad6e277234f0e1951af023a5fd38712837e13255111",
    "z.hue.highlights.32x32": "f16c308e499b9751ddb37f1ac9ef1e20f3830658fb3cba6c63063bb6e394a1f8",
    "combo.brightness.all+shadows.1x1": "978ecd5b286d46ce54fe83d989fc88214135aeacfae45998a62fddc8d432cdce",
    "combo.contrast.all+highlights.1x1": "b21547794e13b711ee21165ae6c41266bd78426a3a3a00b0cfdecc9236cceb82",
    "combo.saturation.all+midtones.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "combo.hue.all+shadows.1x1": "d510417fd6df5e3c5df071ce4cb6c9e62d8061b43c8368140ad40b2fedfe71c3",
    "combo.two.controls.1x1": "88d4e6db694ef648e33cf32d96875e3b3b0b5a8846202e8a5689d6d92ca43f48",
    "combo.brightness.all+shadows.2x2": "5efe586cb83bf013c4fa0183d2c51212ac4af7e630807846e33f7fa19f1285cc",
    "combo.contrast.all+highlights.2x2": "c35b8774914d617d413d04c48ae4b7ce4afd1e11ea99841f6d4a14def83dc66d",
    "combo.saturation.all+midtones.2x2": "f3f127a1f9595c10621bc80501da017465bcf09b57dedb09201cd57a9cdb0998",
    "combo.hue.all+shadows.2x2": "c9b2d38fc649a15e5c0da027f92819684dea71ff18101efb64e4190db2cda65b",
    "combo.two.controls.2x2": "5692b30074a763da73be2d9283ef380ee68b571093510050a5cc13285734a710",
    "combo.brightness.all+shadows.4x4": "4672def8c613ca5b1b5b8e27919203829a27f42ed2e06f7b97bcc7ab99c44e42",
    "combo.contrast.all+highlights.4x4": "921645958eefa2a1df09dcc6f53e00288fcfbea0654dafe62f36db231485c287",
    "combo.saturation.all+midtones.4x4": "7060e9fb28cfd4d50272b66b259eb0165d190bde53d1fc753ba865602cf385a2",
    "combo.hue.all+shadows.4x4": "47fe159509cd2bc355a24eda78f19756f66c956be9792172a61aae16f19f607b",
    "combo.two.controls.4x4": "afbc7d56ed208b4110cb10d45c877f46ec46738236c6c1693e5b1c52e2238511",
    "combo.brightness.all+shadows.8x8": "8b44b96f729f6b015ac03819cbcf1421ac473160dded20649e2b958a97b9f442",
    "combo.contrast.all+highlights.8x8": "eb065b5a5d0233f3345054aa7c419352375534bc33f7a6ed0bd9a90f927f6ebe",
    "combo.saturation.all+midtones.8x8": "813c13a86d45813c2a5725e25b87f5c69201b08ef94a788259ae18cc8c3d4566",
    "combo.hue.all+shadows.8x8": "704e10c4e3c7638899700d9eb2446d0ecf1eb2e1d9902e4dd5dcb5c333c1c992",
    "combo.two.controls.8x8": "b4b46015fcc981b2e67da6d0fa0f853375c7f82962054e7b6f139a63398e34a0",
    "combo.brightness.all+shadows.16x16": "6755ce70a983098b579d828219f75d87d9b5d782d4344a23aa3f6366fdf87b05",
    "combo.contrast.all+highlights.16x16": "6493142067c38a90b99bb4bfcda79df75f408fc0511bd5f8d66cad2e0e087c69",
    "combo.saturation.all+midtones.16x16": "e4b3e8c5e47885c20766cc3ce07f944d932e712750ca87d68e321e2153bb64be",
    "combo.hue.all+shadows.16x16": "d6384bcbb0e7dd19768a65b7b24ee22e9d7940e11f068bbcba67199cdd2551ac",
    "combo.two.controls.16x16": "d5dcdda7d240969d920248b5636c41c1164c9e3bcee10f571c093bc2d4e59c82",
    "combo.brightness.all+shadows.32x32": "a4b21145aa1707172cbf86b191197db0142db4f31fd00aa906e7186dff865fcd",
    "combo.contrast.all+highlights.32x32": "2b23766488f7d644ccf34aa2581d62f678809687caa4ca5743a8f5635d82e106",
    "combo.saturation.all+midtones.32x32": "fbbc0a82ef44353381b989be06af5be017791d720a7b60eeb47dbc44650fa751",
    "combo.hue.all+shadows.32x32": "46436d5dc6963a986d1f501f54f0f5f2179bf5d65cf6ce8bd207934804beae74",
    "combo.two.controls.32x32": "b80a0d55756a7630dc101c88ea5d768c603d5efe524b96359f75370f6df303bb",
    "s.blur.1.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.blur.2.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.pixelate.2.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.pixelate.3.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.vignette.0_5.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.vignette.1.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.sharpen.1.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.sharpen.3.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "s.blur.1.2x2": "d66ef77cc72e261c4c636b0baa6a64a9b01278200dc9a54fa0e0bb38c2ed2b31",
    "s.blur.2.2x2": "dc23c0cf29257da44c11239581863ef3502fe267b312af7f244d0da250028e60",
    "s.pixelate.2.2x2": "cc0fa51d4d0a97b664030be5052f3b2b69a1267f89ace4c9bbc65007566725df",
    "s.pixelate.3.2x2": "cc0fa51d4d0a97b664030be5052f3b2b69a1267f89ace4c9bbc65007566725df",
    "s.vignette.0_5.2x2": "5f08357dbbe535ec0e7331d80cc911eea0a9b47210cff1b49fd33911c00bb501",
    "s.vignette.1.2x2": "40a9bfe3ed3de7fceaf9c10848b8e4346de45e5793479ce8629d6c1d527e2520",
    "s.sharpen.1.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "s.sharpen.3.2x2": "688dbee1289531bf3b04859fc0515fd894481584defb1330cb088688629e5c9f",
    "s.blur.1.4x4": "e7468827754f52bb99e9e053d5455c1c5c91fd62ac15665bfa2716a4a0898a8a",
    "s.blur.2.4x4": "cbfd32255f8b0ad054983cabcde9589462271ae78fd48abf91890d47a7142a84",
    "s.pixelate.2.4x4": "f64582fd4314231d5dabf96814a0e3a02a6223336965f737e8912558743f7117",
    "s.pixelate.3.4x4": "4e4fff4e48f7bf293c4deba5275108cd7648c2d606d22f0cb508017e89e7cdf0",
    "s.vignette.0_5.4x4": "613de808bdbcc6eff31865526e9609d35ed77c0c6a85e642b0e5a484801da40e",
    "s.vignette.1.4x4": "8e86dcae417277d5de9d48bed9fe5e35a67e682e29b2e80e367fb7dcaa0b8514",
    "s.sharpen.1.4x4": "b45a1734f0705e06294506eee02461f20227a3e7092631fd2ed4d316b9855ee3",
    "s.sharpen.3.4x4": "681c5f9e83004c3d3d3c910b93aa4b8735e4205d6a6b802f4096857a487001d2",
    "s.blur.1.8x8": "c2beb38e6a4cf76487986c7d124989a41692fe2bf8bd18470ed923e98bfedb15",
    "s.blur.2.8x8": "dea2b18616e14ae62fff4d56508d691f6864fbbafc08bf76e6cbba44718445bf",
    "s.pixelate.2.8x8": "083f2983fe48d8ea5e37a1109827d26b161b20ca0d90811eefe50e18e8f90549",
    "s.pixelate.3.8x8": "ac9cea44c923df82d578f671d8b4f23992e60449d433bb7cd8a33c2f6091e9cf",
    "s.vignette.0_5.8x8": "2660970e3a8bedd3110065748e0cd7c2d4cddddc985752e090c1fab5da514d72",
    "s.vignette.1.8x8": "61b2af37289f1fb25eb0f61dba526006f013f37ab16fb22836225b61c583a39c",
    "s.sharpen.1.8x8": "2c1f40a75b8b26541d137738894336008fcd9df97a723f0f3beb7b1a2d23e6d4",
    "s.sharpen.3.8x8": "7d2d74bf8da08ca7bf4ba22f67fe736f43fbd41f9ce7c0c68de73cf92bca4938",
    "s.blur.1.16x16": "e38c0cc13d8b0e3f8ebb0579c63886742ce303025752dd2ca40f0012c700c48e",
    "s.blur.2.16x16": "b14e35246bfb5e434edfa103bb6c2fa64d736d44cc152be70bae54a1d15655b9",
    "s.pixelate.2.16x16": "fa9ade97ad69d471af47aa9341b2723cda73662c79a93b88b0999be34940a004",
    "s.pixelate.3.16x16": "769f1f6572fcaffdd8d703e9d77c72d45c6ad4366d5af40963f03137c47ec517",
    "s.vignette.0_5.16x16": "63d8d6795bf58157844ddf4f2ad9886fe1bb9bb5e57c344bbf04351923f88893",
    "s.vignette.1.16x16": "4334c260fdcf9da84033dc191fc062176ea41d58f414c1415d96833e4eabcb78",
    "s.sharpen.1.16x16": "8f63d97b083f98acdd6068636c4e446c854c87c73f488681fe835d65dff73cba",
    "s.sharpen.3.16x16": "95ff0d217563a610ba2a3d86d5d0b912fb61aab02a3ae7f0b8637556d72a1545",
    "s.blur.1.32x32": "2758e79197966e3a46583056571a842cc8eb3318d5bb29d7898c3219e9e7f6df",
    "s.blur.2.32x32": "e52161af1d8c2e095279d83645a325ad4aef4dd1ed049d0db9cdf591f3203276",
    "s.pixelate.2.32x32": "74a7001f73c3d7f9574bb0bebdf4391a40e05fdd0a5b461e253e6b4f691925ea",
    "s.pixelate.3.32x32": "ff78d6cc86c160db0c7d4623d4e8b7671052d4732d9a85ffd72eef627fb91bdb",
    "s.vignette.0_5.32x32": "7a799696781a840192fc77dd258d759ccee432fb5dcf65dc7b98c39593df3a07",
    "s.vignette.1.32x32": "242e21a664df2a0c4de02d84051a0b4c15980254691b665a600e310399302fe8",
    "s.sharpen.1.32x32": "42d096c4797ce77da61e1c73eefd560ef7ff03ab0cc3b238fe2ac6c0d4a3aa0b",
    "s.sharpen.3.32x32": "90beac8a1d153827d3fd2967a5e65e07d42f0c2ab69257ece595895afad38239",
    "m.leftHalf.f0.8x8": "ff53d1c6278c2f07734abe012b7bd92bedf2c86d2bf713ac3bc50817f2bdb2c8",
    "m.leftHalf.f2.8x8": "c9ad109a3fab356b385b8a010a94249f2a949f44f9fd71cf1b32e1e6aa403dc6",
    "m.gradientX.f0.8x8": "dc3e3535794d810f6f9f888d7762f425a6b85e436ea9090695c0def0b84aeba9",
    "m.gradientX.f2.8x8": "9fa8f213b7239093789773cdf0eb4acd208f9435e2261803b56dab63aa096bcf",
    "m.blob.f0.8x8": "d35506e9b3b50bdc5ec425cc8afd3a09b165bb5560f2ac3bba94f08fe0083c4d",
    "m.blob.f2.8x8": "cd90c9cfb87fddba701fbeb6aaabc2498d477ef098d9f82d3d2a20944521385b",
    "m.spatial.8x8": "a78e187a66c6ba787e51f4ccfeb1ff84fb0cf5ce2a311e75b42e192edf149d58",
    "m.with.prefix.8x8": "f679f826bb060771b46198ae367d21f735b7d87709161d3a50e1103628f59673",
    "m.leftHalf.f0.16x16": "05d1bdd9a045d361e5e623375672e47120cee387fbc19ac60ca3ae512b2b9978",
    "m.leftHalf.f2.16x16": "6f91497045c7786c7c80b1662896961fedc541eac5e14d8856a8d8d45d05196e",
    "m.gradientX.f0.16x16": "592e3dd27cf285cae2379070ca56205b561b727c4ee8a64552c5d6d61086a187",
    "m.gradientX.f2.16x16": "b412d4e2e803efda2c2cb1e8c86fe8ea93f0f4ed7f86bdb7eb4a4b524a3596e9",
    "m.blob.f0.16x16": "5c6ca813b860524ca4364de143885acf1fe447a5ba6597bb8ebe399fcbf38595",
    "m.blob.f2.16x16": "48f05c7472e6f1e9aa194556fad9ded315ed903101146b48a4bac2eefc7b6f87",
    "m.spatial.16x16": "029a611696ab09b9e6a214664bcc04ec2a1ab87ad8ecdbffc384abb8d5197df8",
    "m.with.prefix.16x16": "44e4864d26548f7e11351fad561073623f657b792b23e734fcf7a81a7ad08b09",
    "crop.quarter.4x4": "d66ef77cc72e261c4c636b0baa6a64a9b01278200dc9a54fa0e0bb38c2ed2b31",
    "crop.full.4x4": "488f2883af1d57d88838e780267449fe7014c2a6fa745cc835207757120e9424",
    "crop.after.control.4x4": "d66ef77cc72e261c4c636b0baa6a64a9b01278200dc9a54fa0e0bb38c2ed2b31",
    "crop.after.mask.4x4": "ebc4e208da572e206893c889f03f4b5aaf4de275b6480a24cdd50a19d694265f",
    "crop.quarter.8x8": "793f97e91c9a2547a7f0cde478bb53b44dd162340ada3986ee5228d49d18273c",
    "crop.full.8x8": "9b65d8ddc8d081a1a49e64895bd9a66557b308f6631d6cd4cf78d74a451da321",
    "crop.after.control.8x8": "793f97e91c9a2547a7f0cde478bb53b44dd162340ada3986ee5228d49d18273c",
    "crop.after.mask.8x8": "777b6bdba75ee9c9e5038a7df5b4b9a01cd1eee3733d797217650b55e70354e6",
    "crop.quarter.16x16": "dd3d7072ba339b62797b36938ec87842e2de9e59dc38922ed08b192d287c1a58",
    "crop.full.16x16": "6cf4354a308a15199fd9bf287954800453d497cba22f922528af1f7eead1d614",
    "crop.after.control.16x16": "72d84f92643e8903dfcc3543b66073c0adf28df3b04638682d622fa6c16c3a93",
    "crop.after.mask.16x16": "a0597fba20ad9f4cc2a3cf3eddccc8839dbef4183c969ec3c525c3d0e5239ae3",
    "edge.black.1x1": "e3820096cb82366b860b8a4e668453a7aaaf423af03bdf289fa308ea03a79332",
    "edge.white.1x1": "3865a5f026456f686b4e9a3439e9455939195169e05cdc28af11133ceeb3dabb",
    "edge.black.brightness.2x2": "cc0fa51d4d0a97b664030be5052f3b2b69a1267f89ace4c9bbc65007566725df",
    "edge.white.brightness.2x2": "f7647fe3346d42ba156c38687a3d988103ea763b4aeeb9fc540ba9128b8a182f",
    "edge.extremes.contrast.4x4": "2e1dd821998df98a08ebf4a3e21a1fbb8926435c2abf8e544673d98e60ce5007",
    "edge.extremes.hue.4x4": "2e1dd821998df98a08ebf4a3e21a1fbb8926435c2abf8e544673d98e60ce5007",
    "edge.extremes.vignette.4x4": "c2e5c906c693f7fd413dc781ac407b4b26b9701d12816c8cda278e1f0d8ad16e",
    "edge.flat.saturation0.8x8": "eec68212ac4794baa76cf2d4520d0401aeb7156ee1ee28dabbc0bf0fdec54cb7",
    "alpha.translucent.8x8": "9e7c2510c7265d4f7181a537365b2d5f14d280f583c60d51dd23a88c7b1e3bac",
    "alpha.translucent.blur.8x8": "7d203d436b724b1e5885b4cc65b82954867320838b28cd94a12e80fa46cd4c3b",
    "full.16x16": "ec83e00b714dddf101b8cfd5b95173c4e451d3ca5954f8faffe33a9827f689d0",
    "full.32x32": "cde6cd5384925029790f94bca3197c618d939d668182747ed9c710542bb6e499",
    /* PARITY_DIGESTS:END */
});

const PARITY_EXPECT_PIXELS = Object.freeze({
    /* PARITY_EXPECT_PIXELS:BEGIN */
    "id.1x1": "AAAA/w==",
    "id.2x2": "AAAA//8AgP8A/4D//////w==",
    "id.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9VVVX/qlWA//9Vqv8AqlX/VaqA/6qqqv//qtX/AP+A/1X/qv+q/9X//////w==",
    "z.brightness.all.1x1": "AAAA/w==",
    "z.brightness.shadows.1x1": "AAAA/w==",
    "z.brightness.midtones.1x1": "AAAA/w==",
    "z.brightness.highlights.1x1": "AAAA/w==",
    "z.contrast.all.1x1": "AAAA/w==",
    "z.contrast.shadows.1x1": "AAAA/w==",
    "z.contrast.midtones.1x1": "AAAA/w==",
    "z.contrast.highlights.1x1": "AAAA/w==",
    "z.saturation.all.1x1": "AAAA/w==",
    "z.saturation.shadows.1x1": "AAAA/w==",
    "z.saturation.midtones.1x1": "AAAA/w==",
    "z.saturation.highlights.1x1": "AAAA/w==",
    "z.hue.all.1x1": "AAAA/w==",
    "z.hue.shadows.1x1": "AAAA/w==",
    "z.hue.midtones.1x1": "AAAA/w==",
    "z.hue.highlights.1x1": "AAAA/w==",
    "z.brightness.all.2x2": "AAAA//8AoP8A/6D//////w==",
    "z.brightness.shadows.2x2": "AAAA//8Aif8A/4D//////w==",
    "z.brightness.midtones.2x2": "AAAA//8Ajv8A/47//////w==",
    "z.brightness.highlights.2x2": "AAAA//8AgP8A/4n//////w==",
    "z.contrast.all.2x2": "AAAA//8AgP8A/4D//////w==",
    "z.contrast.shadows.2x2": "AAAA//8AgP8A/4D//////w==",
    "z.contrast.midtones.2x2": "AAAA//8AgP8A/4D//////w==",
    "z.contrast.highlights.2x2": "AAAA//8AgP8A/4D//////w==",
    "z.saturation.all.2x2": "AAAA/70kcf9C247//////w==",
    "z.saturation.shadows.2x2": "AAAA/+wKfP8A/4D//////w==",
    "z.saturation.midtones.2x2": "AAAA/+MPev8c74b//////w==",
    "z.saturation.highlights.2x2": "AAAA//8AgP8T9YT//////w==",
    "z.hue.all.2x2": "AAAA//8AAf8A/v///////w==",
    "z.hue.shadows.2x2": "AAAA//8AXP8A/4D//////w==",
    "z.hue.midtones.2x2": "AAAA//8ASv8A/7f//////w==",
    "z.hue.highlights.2x2": "AAAA//8AgP8A/6T//////w==",
    "z.brightness.all.4x4": "AAAA/2oANv/VAGr//wCg/wBqNv9qamr/1Wqg//9q1f8A1Wr/atWg/9XV1f//1f//AP+g/2r/1f/V/////////w==",
    "z.brightness.shadows.4x4": "AAAA/2UAM//AAGD//wCJ/wBhMf9cXFz/rleD//9Vqv8AsFj/VaqA/6qqqv//qtX/AP+A/1X/qv+q/9X//////w==",
    "z.brightness.midtones.4x4": "AAAA/1UAK/+qAFX//wCO/wBVK/9cXFz/zWaa//9kyP8AyWT/Zsya/7m5uf//qtX/AP+O/1X/qv+q/9X//////w==",
    "z.brightness.highlights.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9VVVX/qlWA//9YsP8AqlX/V66D/7i4uP//wu3/AP+J/2D/wP/L//X//////w==",
    "z.contrast.all.4x4": "AAAA/0QACf+7AET//wCA/wBECf9ERET/u0SA//9Eu/8Au0T/RLuA/7u7u///u/f/AP+A/0T/u/+7//f//////w==",
    "z.contrast.shadows.4x4": "AAAA/0gAEf+zAEz//wCA/wBLGP9PT0//rFOA//9Vqv8ArFP/VaqA/6qqqv//qtX/AP+A/1X/qv+q/9X//////w==",
    "z.contrast.midtones.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9PT0//uEeA//9Jtv8Atkn/R7iA/7CwsP//qtX/AP+A/1X/qv+q/9X//////w==",
    "z.contrast.highlights.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9VVVX/qlWA//9TrP8AqlX/U6yA/7CwsP//tOj/AP+A/0z/s/+3/+///////w==",
    "z.saturation.all.4x4": "AAAA/z8MJv9+GEv/vSRx/xZJMP9VVVX/lGF7/9NtoP8skl//a56F/6qqqv/pttD/QtuO/4HntP/A89r//////w==",
    "z.saturation.shadows.4x4": "AAAA/0QJJ/+TDVD/7Ap8/w1OLv9VVVX/qFaA//9Vqv8Gp1b/VaqA/6qqqv//qtX/AP+A/1X/qv+q/9X//////w==",
    "z.saturation.midtones.4x4": "AAAA/1UAK/+qAFX/4w96/wBVK/9VVVX/mF98/+Bmo/8fmVz/Z6CE/6qqqv//qtX/HO+G/1X/qv+q/9X//////w==",
    "z.saturation.highlights.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9VVVX/qlWA//lYqf8AqlX/V6mA/6qqqv/ysdL/E/WE/2zyr/+79tn//////w==",
    "z.hue.all.4x4": "AAAA/1UAAf+qAAD//wAB/wBUVf9VVVX/qlVW//9VVf8Aqqr/Vamq/6qqqv//qqv/AP7//1X///+q/v///////w==",
    "z.hue.shadows.4x4": "AAAA/1UAC/+qACn//wBc/wBUQ/9VVVX/qlV8//9Vqv8AqmH/VaqA/6qqqv//qtX/AP+A/1X/qv+q/9X//////w==",
    "z.hue.midtones.4x4": "AAAA/1UAK/+qAFX//wBK/wBVK/9VVVX/qlVe//9Vbv8AqpL/Vami/6qqqv//qtX/AP+3/1X/qv+q/9X//////w==",
    "z.hue.highlights.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9VVVX/qlWA//9Vnv8AqlX/VaqE/6qqqv//qr3/AP+k/1X/1v+q/vX//////w==",
    "combo.brightness.all+shadows.1x1": "bime/w==",
    "combo.contrast.all+highlights.1x1": "LgBT/w==",
    "combo.saturation.all+midtones.1x1": "AAAA/w==",
    "combo.hue.all+shadows.1x1": "ORhd/w==",
    "combo.two.controls.1x1": "QAtn/w==",
    "combo.brightness.all+shadows.2x2": "bime/3dtuP9mrm3/4FO7/w==",
    "combo.contrast.all+highlights.2x2": "LgBT/1FHlv9IllD/zTOk/w==",
    "combo.saturation.all+midtones.2x2": "AAAA/9IahP8t5Xz//////w==",
    "combo.hue.all+shadows.2x2": "ORhd/2pYkf9WkW7/uUV+/w==",
    "combo.two.controls.2x2": "QAtn/2lfqf9ip2n/10+z/w==",
    "combo.brightness.all+shadows.4x4": "bime/3dtuP9mrm3/4FO7/76Pnv/H/+z/e0wP/y//9v+c2IL/xc7////FHv/QHL7//8pE/5732f+1////6V8B/w==",
    "combo.contrast.all+highlights.4x4": "LgBT/1FHlv9IllD/zTOk/6d0hf+l4cX/OxcA/xjp2f+Dvmj/qLHt/+qqD/+mAIj/7q0x/4TVuv+X3OP/1j8A/w==",
    "combo.saturation.all+midtones.4x4": "AAAA/3EAMv/NC1//0hqE/wBkJf9VVVX/nl1+/7Vil/9LnWj/YaOD/6qqqv//m9z/LeV8/zP0of+P/8///////w==",
    "combo.hue.all+shadows.4x4": "ORhd/2pYkf9WkW7/uUV+/553d/+m8d7/Sy0J/yes2v9stG7/uaT7/9TcGf+NE3j/5+I5/4TOzv+XwOj/wo4B/w==",
    "combo.two.controls.4x4": "QAtn/2lfqf9ip2n/10+z/7aJmP+//+P/TigF/y377P+Wz3z/vcb///29Hf+7D53//8FC/5jt0P+u/P//4VkB/w==",
    "s.blur.1.1x1": "AAAA/w==",
    "s.blur.2.1x1": "AAAA/w==",
    "s.pixelate.2.1x1": "AAAA/w==",
    "s.pixelate.3.1x1": "AAAA/w==",
    "s.vignette.0_5.1x1": "AAAA/w==",
    "s.vignette.1.1x1": "AAAA/w==",
    "s.sharpen.1.1x1": "AAAA/w==",
    "s.sharpen.3.1x1": "AAAA/w==",
    "s.blur.1.2x2": "VVVV/6pVgP9VqoD/qqqq/w==",
    "s.blur.2.2x2": "ZmZm/5lmgP9mmYD/mZmZ/w==",
    "s.pixelate.2.2x2": "AAAA/wAAAP8AAAD/AAAA/w==",
    "s.pixelate.3.2x2": "AAAA/wAAAP8AAAD/AAAA/w==",
    "s.vignette.0_5.2x2": "AAAA//AAeP8A8Hj/8PDw/w==",
    "s.vignette.1.2x2": "AAAA/+AAcP8A4HD/4ODg/w==",
    "s.sharpen.1.2x2": "AAAA//8AgP8A/4D//////w==",
    "s.sharpen.3.2x2": "AAAA//8AgP8A/4D//////w==",
    "s.blur.1.4x4": "HBwc/1UcOf+qHGP/4xyA/xxVOf9VVVX/qlWA/+NVnP8cqmP/VaqA/6qqqv/jqsf/HOOA/1XjnP+q48f/4+Pj/w==",
    "s.blur.2.4x4": "MzMz/2YzTf+ZM2b/zDOA/zNmTf9mZmb/mWaA/8xmmf8zmWb/ZpmA/5mZmf/MmbP/M8yA/2bMmf+ZzLP/zMzM/w==",
    "s.pixelate.2.4x4": "AAAA/wAAAP+qAFX/qgBV/wAAAP8AAAD/qgBV/6oAVf8AqlX/AKpV/6qqqv+qqqr/AKpV/wCqVf+qqqr/qqqq/w==",
    "s.pixelate.3.4x4": "AAAA/wAAAP8AAAD//wCA/wAAAP8AAAD/AAAA//8AgP8AAAD/AAAA/wAAAP//AID/AP+A/wD/gP8A/4D//////w==",
    "s.vignette.0_5.4x4": "AAAA/00AJ/+aAE3/zABm/wBNJ/9VVVX/qlWA/+dNmv8Amk3/VaqA/6qqqv/nmsH/AMxm/03nmv+a58H/zMzM/w==",
    "s.vignette.1.4x4": "AAAA/0UAI/+KAEX/mQBN/wBFI/9VVVX/qlWA/89Fiv8AikX/VaqA/6qqqv/Piq3/AJlN/0XPiv+Kz63/mZmZ/w==",
    "s.sharpen.1.4x4": "AAAA/1UAHf+qAEf//wCA/wBVHf9VVVX/qlWA//9VuP8Aqkf/VaqA/6qqqv//quP/AP+A/1X/uP+q/+P//////w==",
    "s.sharpen.3.4x4": "AAAA/1UAAf+qACv//wCA/wBVAf9VVVX/qlWA//9V1P8Aqiv/VaqA/6qqqv//qv//AP+A/1X/1P+q/////////w==",
    "crop.quarter.4x4": "VVVV/6pVgP9VqoD/qqqq/w==",
    "crop.full.4x4": "AAAA/1UAK/+qAFX//wCA/wBVK/9VVVX/qlWA//9Vqv8AqlX/VaqA/6qqqv//qtX/AP+A/1X/qv+q/9X//////w==",
    "crop.after.control.4x4": "VVVV/6pVgP9VqoD/qqqq/w==",
    "crop.after.mask.4x4": "mQBN/6oAVf+ZmZn/qlWA/5n/5v+qqqr/mf///6r/1f8=",
    "edge.black.1x1": "AAAA/w==",
    "edge.white.1x1": "wMDA/w==",
    "edge.black.brightness.2x2": "AAAA/wAAAP8AAAD/AAAA/w==",
    "edge.white.brightness.2x2": "gICA/4CAgP+AgID/gICA/w==",
    "edge.extremes.contrast.4x4": "/////wAAAP//////AAAA/wAAAP//////AAAA////////////AAAA//////8AAAD/AAAA//////8AAAD//////w==",
    "edge.extremes.hue.4x4": "/////wAAAP//////AAAA/wAAAP//////AAAA////////////AAAA//////8AAAD/AAAA//////8AAAD//////w==",
    "edge.extremes.vignette.4x4": "mZmZ/wAAAP/Pz8//AAAA/wAAAP//////AAAA/8/Pz//Pz8//AAAA//////8AAAD/AAAA/8/Pz/8AAAD/mZmZ/w==",
    /* PARITY_EXPECT_PIXELS:END */
});

/* ── Définitions des cas ──────────────────────────────────────────────────── */

const PARITY_DIMS = Object.freeze([1, 2, 4, 8, 16, 32]);
const PARITY_ZONAL_VALUE = Object.freeze({ brightness: 1.25, contrast: 1.4, saturation: 0.6, hue: 30 });
const PARITY_SPATIAL_VALUES = Object.freeze({
    blur: Object.freeze([1, 2]),
    pixelate: Object.freeze([2, 3]),
    vignette: Object.freeze([0.5, 1]),
    sharpen: Object.freeze([1, 3]),
});
const PARITY_MASK_PATTERNS = Object.freeze(["leftHalf", "gradientX", "blob"]);

/** Construit la liste brute des cas (motif + edits + masques). */
function buildParityCaseDefs() {
    const defs = [];
    const push = (name, w, h, pattern, edits, masks) => {
        defs.push({ name, w, h, pattern, edits, masks: masks || null });
    };
    const dimTag = (d) => `${d}x${d}`;

    // (a) Identité : aucune édition, la sortie doit être l'entrée.
    for (const d of PARITY_DIMS) push(`id.${dimTag(d)}`, d, d, "gradient", { v: 2, controls: [] });

    // (b) Chaque type tonal × chaque bande × chaque dimension.
    for (const d of PARITY_DIMS) {
        for (const type of TONAL_TYPES) {
            for (const zone of ZONE_KEYS) {
                const value = PARITY_ZONAL_VALUE[type];
                push(`z.${type}.${zone}.${dimTag(d)}`, d, d, "gradient", {
                    v: 2,
                    controls: [{ id: "c_1", type, zones: { [zone]: value } }],
                });
            }
        }
    }

    // (c) Combinaisons de bandes dans un même contrôle (ordre all → bandes).
    for (const d of PARITY_DIMS) {
        push(`combo.brightness.all+shadows.${dimTag(d)}`, d, d, "noise", {
            v: 2,
            controls: [{ id: "c_1", type: "brightness", zones: { all: 1.2, shadows: 1.7 } }],
        });
        push(`combo.contrast.all+highlights.${dimTag(d)}`, d, d, "noise", {
            v: 2,
            controls: [{ id: "c_1", type: "contrast", zones: { all: 1.3, highlights: 0.7 } }],
        });
        push(`combo.saturation.all+midtones.${dimTag(d)}`, d, d, "gradient", {
            v: 2,
            controls: [{ id: "c_1", type: "saturation", zones: { all: 1.5, midtones: 0.4 } }],
        });
        push(`combo.hue.all+shadows.${dimTag(d)}`, d, d, "noise", {
            v: 2,
            controls: [{ id: "c_1", type: "hue", zones: { all: 20, shadows: -45 } }],
        });
        // Deux contrôles tonaux successifs (ordre des contrôles).
        push(`combo.two.controls.${dimTag(d)}`, d, d, "noise", {
            v: 2,
            controls: [
                { id: "c_1", type: "brightness", zones: { all: 1.15 } },
                { id: "c_2", type: "contrast", zones: { shadows: 1.35 } },
            ],
        });
    }

    // (d) Chaque effet spatial × deux valeurs × chaque dimension.
    for (const d of PARITY_DIMS) {
        for (const type of SPATIAL_TYPES) {
            for (const value of PARITY_SPATIAL_VALUES[type]) {
                push(`s.${type}.${String(value).replace(".", "_")}.${dimTag(d)}`, d, d, "gradient", {
                    v: 2,
                    controls: [{ id: "c_1", type, value }],
                });
            }
        }
    }

    // (e) Masque + feather (feather AU MASQUE, puis composite).
    // Le contrôle `mask` est placé EN TÊTE : il ouvre le segment et gouverne
    // les contrôles SUIVANTS (les contrôles qui le précèdent sont globaux).
    for (const d of [8, 16]) {
        for (const maskName of PARITY_MASK_PATTERNS) {
            for (const feather of [0, 2]) {
                const key = `edit/mask_${maskName}.png`;
                push(`m.${maskName}.f${feather}.${dimTag(d)}`, d, d, "gradient", {
                    v: 2,
                    controls: [
                        { id: "m_1", type: "mask", value: feather, file: key },
                        { id: "c_1", type: "brightness", zones: { all: 1.6 } },
                    ],
                }, { [key]: { w: d, h: d, pattern: maskName } });
            }
        }
        // Masque + segment spatial (le masque entoure aussi les effets spatiaux).
        push(`m.spatial.${dimTag(d)}`, d, d, "noise", {
            v: 2,
            controls: [
                { id: "m_1", type: "mask", value: 0, file: "edit/mask_blob.png" },
                { id: "c_1", type: "blur", value: 1 },
                { id: "c_2", type: "vignette", value: 0.8 },
            ],
        }, { "edit/mask_blob.png": { w: d, h: d, pattern: "blob" } });
        // Contrôle global AVANT le masque, puis segment masqué : deux segments.
        push(`m.with.prefix.${dimTag(d)}`, d, d, "gradient", {
            v: 2,
            controls: [
                { id: "c_0", type: "contrast", zones: { all: 1.2 } },
                { id: "m_1", type: "mask", value: 1, file: "edit/mask_gradientX.png" },
                { id: "c_1", type: "saturation", zones: { all: 0.3 } },
            ],
        }, { "edit/mask_gradientX.png": { w: d, h: d, pattern: "gradientX" } });
    }

    // (f) Recadrage : entier, appliqué EN DERNIER.
    for (const d of [4, 8, 16]) {
        push(`crop.quarter.${dimTag(d)}`, d, d, "gradient", {
            v: 2, controls: [], crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
        });
        push(`crop.full.${dimTag(d)}`, d, d, "gradient", {
            v: 2, controls: [], crop: { x: 0, y: 0, w: 1, h: 1 },
        });
        // Contrôle + crop : le rendu doit être « contrôle puis recadrage ».
        push(`crop.after.control.${dimTag(d)}`, d, d, "gradient", {
            v: 2,
            controls: [{ id: "c_1", type: "vignette", value: 1 }],
            crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
        });
        // Masque sur l'image complète + crop : le masque n'est pas recadré.
        push(`crop.after.mask.${dimTag(d)}`, d, d, "gradient", {
            v: 2,
            controls: [
                { id: "m_1", type: "mask", value: 0, file: "edit/mask_leftHalf.png" },
                { id: "c_1", type: "brightness", zones: { all: 1.8 } },
            ],
            crop: { x: 0.25, y: 0.0, w: 0.5, h: 1 },
        }, { "edit/mask_leftHalf.png": { w: d, h: d, pattern: "leftHalf" } });
    }

    // (g) Cas limites 0 et 255.
    push("edge.black.1x1", 1, 1, "black", { v: 2, controls: [{ id: "c_1", type: "contrast", zones: { all: 1.5 } }] });
    push("edge.white.1x1", 1, 1, "white", { v: 2, controls: [{ id: "c_1", type: "contrast", zones: { all: 0.5 } }] });
    push("edge.black.brightness.2x2", 2, 2, "black", { v: 2, controls: [{ id: "c_1", type: "brightness", zones: { all: 2 } }] });
    push("edge.white.brightness.2x2", 2, 2, "white", { v: 2, controls: [{ id: "c_1", type: "brightness", zones: { all: 0.5 } }] });
    push("edge.extremes.contrast.4x4", 4, 4, "extremes", { v: 2, controls: [{ id: "c_1", type: "contrast", zones: { all: 2 } }] });
    push("edge.extremes.hue.4x4", 4, 4, "extremes", { v: 2, controls: [{ id: "c_1", type: "hue", zones: { all: 120 } }] });
    push("edge.extremes.vignette.4x4", 4, 4, "extremes", { v: 2, controls: [{ id: "c_1", type: "vignette", value: 1 }] });
    push("edge.flat.saturation0.8x8", 8, 8, "flat", { v: 2, controls: [{ id: "c_1", type: "saturation", zones: { all: 0 } }] });

    // (h) Alpha transporté (aucune passe ne doit le détruire).
    push("alpha.translucent.8x8", 8, 8, "translucent", { v: 2, controls: [{ id: "c_1", type: "brightness", zones: { all: 1.3 } }] });
    push("alpha.translucent.blur.8x8", 8, 8, "translucent", { v: 2, controls: [{ id: "c_1", type: "blur", value: 1 }] });

    // (i) Pipeline complète : tonal + spatial + masque + recadrage.
    for (const d of [16, 32]) {
        push(`full.${dimTag(d)}`, d, d, "noise", {
            v: 2,
            controls: [
                { id: "c_1", type: "brightness", zones: { all: 1.2, shadows: 1.5 } },
                { id: "m_1", type: "mask", value: 2, file: "edit/mask_blob.png" },
                { id: "c_2", type: "blur", value: 1 },
                { id: "c_3", type: "saturation", zones: { all: 1.4 } },
                { id: "c_4", type: "sharpen", value: 1 },
                { id: "c_5", type: "vignette", value: 0.6 },
            ],
            crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
        }, { "edit/mask_blob.png": { w: d, h: d, pattern: "blob" } });
    }

    return defs;
}

/**
 * CAS DE PARITÉ — données pures embarquées.
 * Chaque cas : `{name, w, h, pattern, pixels_b64, masks?, edits, expect}` ;
 * `expect = {sha256, maxAbsDiff, pixels_b64?}` (pixels de sortie pour ≤ 4×4).
 * `pixels_b64` et `masks[*].gray_b64` sont matérialisés PARESSEUSEMENT (coût
 * nul tant qu'on n'y touche pas) par le générateur de motif décrit ci-dessus ;
 * la fixture écrite par `scripts/holaf-parity-emit.mjs` les fige en base64 pour
 * les hôtes et pour le portage serveur.
 * @type {Array<object>}
 */
export const PARITY_CASES = (function buildParityCases() {
    const defs = buildParityCaseDefs();
    return defs.map((def) => {
        const result = {
            name: def.name,
            w: def.w,
            h: def.h,
            pattern: def.pattern,
            edits: def.edits,
        };
        Object.defineProperty(result, "pixels_b64", {
            enumerable: true,
            configurable: false,
            get() { return b64Encode(patternBytes(def.pattern, def.w, def.h)); },
        });
        if (def.masks) {
            const masks = {};
            for (const key of Object.keys(def.masks)) {
                const spec = def.masks[key];
                const entry = { w: spec.w, h: spec.h, pattern: spec.pattern };
                Object.defineProperty(entry, "gray_b64", {
                    enumerable: true,
                    configurable: false,
                    get() { return b64Encode(maskPatternBytes(spec.pattern, spec.w, spec.h)); },
                });
                masks[key] = entry;
            }
            result.masks = masks;
        }
        const expect = {
            sha256: PARITY_DIGESTS[def.name] || "",
            maxAbsDiff: 0,
        };
        if (PARITY_EXPECT_PIXELS[def.name]) expect.pixels_b64 = PARITY_EXPECT_PIXELS[def.name];
        result.expect = expect;
        return result;
    });
})();

/** Pixels d'entrée d'un cas (tableau explicite, motif, ou base64). */
function casePixels(pcase) {
    if (pcase.pixels && typeof pcase.pixels.length === "number") return new Uint8ClampedArray(pcase.pixels);
    if (typeof pcase.pattern === "string" && pcase.pattern) return patternBytes(pcase.pattern, pcase.w, pcase.h);
    if (typeof pcase.pixels_b64 === "string" && pcase.pixels_b64) return b64Decode(pcase.pixels_b64);
    return new Uint8ClampedArray(pcase.w * pcase.h * 4);
}

/** Masques résolus d'un cas, au format attendu par `render`. */
function caseMasks(pcase) {
    const out = {};
    const src = pcase.masks;
    if (!src || typeof src !== "object") return out;
    for (const key of Object.keys(src)) {
        const spec = src[key] || {};
        let gray;
        if (spec.gray && typeof spec.gray.length === "number") gray = new Uint8ClampedArray(spec.gray);
        else if (typeof spec.pattern === "string" && spec.pattern) gray = maskPatternBytes(spec.pattern, spec.w, spec.h);
        else if (typeof spec.gray_b64 === "string" && spec.gray_b64) gray = b64Decode(spec.gray_b64);
        else gray = new Uint8ClampedArray(spec.w * spec.h);
        out[key] = { gray, w: spec.w, h: spec.h };
    }
    return out;
}

/**
 * Rejoue un cas de parité et mesure l'écart avec sa référence embarquée.
 * @param {{name?:string,w:number,h:number,edits:object,pixels_b64?:string,pixels?:*,masks?:object,expect?:object}} pcase
 * @returns {{name:string,w:number,h:number,rgba:Uint8ClampedArray,maxAbsDiff:number,warnings:Array}}
 */
export function renderParityCase(pcase) {
    const c = pcase || {};
    const w = Math.round(c.w);
    const h = Math.round(c.h);
    const res = render(casePixels(c), w, h, c.edits, { masks: caseMasks(c) });
    let maxAbsDiff = 0;
    const expect = (c.expect && typeof c.expect === "object") ? c.expect : {};
    if (typeof expect.pixels_b64 === "string" && expect.pixels_b64) {
        const want = b64Decode(expect.pixels_b64);
        if (want.length !== res.rgba.length) maxAbsDiff = 255;
        else {
            for (let i = 0; i < want.length; i += 1) {
                const d = Math.abs(want[i] - res.rgba[i]);
                if (d > maxAbsDiff) maxAbsDiff = d;
            }
        }
    }
    return {
        name: typeof c.name === "string" ? c.name : "",
        w: res.w,
        h: res.h,
        rgba: res.rgba,
        maxAbsDiff,
        warnings: res.warnings,
    };
}

/* ── Export par défaut (surface fermée) ──────────────────────────────────── */

const HolafImageEditor = Object.freeze({
    VERSION,
    version,
    EDIT_SCHEMA_VERSION,
    ZONE_KEYS,
    TONAL_TYPES,
    SPATIAL_TYPES,
    MASK_TYPE,
    NEUTRAL_VALUES,
    CONTROL_TYPES,
    CONTROL_LIMITS,
    VALIDATION_CODES,
    CONTROLS_EXPORT,
    ZONE_WEIGHTS,
    HUE_SHIFT_TABLE,
    normalizeEdits,
    migrateControl,
    validateEdits,
    buildPipeline,
    resolveCrop,
    zoneWeight,
    applyTonalPasses,
    applySpatial,
    compositeMask,
    render,
    PARITY_SPEC,
    PARITY_CASES,
    renderParityCase,
});

export default HolafImageEditor;

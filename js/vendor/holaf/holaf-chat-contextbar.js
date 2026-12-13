/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatContextBar · version 0.1.0
 * ───────────────────────────────────────────────────────────────────────────
 * FENÊTRE DE CONTEXTE du modèle : description PURE et AFFICHAGE de la barre de
 * contexte d'un fil (tokens estimés vs fenêtre maximale). Un fichier, zéro
 * dépendance, aucun accès réseau.
 *
 * RÈGLE CARDINALE : JAMAIS de chiffre inventé. Sans valeur connue (> 0), la
 * fenêtre est « inconnue » et rendue `?` — aucun repli numérique arbitraire
 * (l'ancien repli « 4096 » codé en dur est banni : c'est la valeur qui trompe
 * l'utilisateur sur ce que le modèle accepte vraiment).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. PARTIE PURE
 * ─────────────────────────────────────────────────────────────────────────────
 *   CONTEXT_SOURCES = ["manual", "auto", "family", "unknown"]
 *   normalizeContextSource(source)  toute valeur absente/inconnue → "unknown"
 *   hasContextLength(value)         entier strictement positif exploitable
 *   formatContextCount(value)       64000 → "64 000" (espace, déterministe)
 *   formatContextBar(tokens, maxContext, contextSource) →
 *       {tokens, max, source, known, estimated, unknown, ratio}
 *   contextBarColor(ratio, colors?)  seuils : > 75 % danger, > 50 % warn,
 *       sinon neutre ; ratio incalculable → neutre (jamais d'alerte inventée)
 *   contextBarText(info, labels)    « ~1 200 tokens | 64 000 max »
 *   applyContextBar(el, info, labels)  texte + couleur + infobulle + curseur
 *   contextBadgeSlot(source)        "manual" | "auto" | "family" | "unknown"
 *   contextSummaryText(max, source, labels)
 *   contextDetectStatusText(status, labels)  null pour un succès ("ok")
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. LIBELLÉS (anglais par défaut, INJECTABLES — aucune clé i18n)
 * ─────────────────────────────────────────────────────────────────────────────
 *   La brique ne connaît AUCUNE clé de traduction : elle appelle des FONCTIONS
 *   fournies par l'hôte (voir DEFAULT_LABELS pour la forme exacte). L'hôte qui
 *   traduit passe ses propres fonctions — la brique ne fait que les appeler,
 *   dans l'ordre, sans effet de bord.
 *
 *   labels = {
 *     bar: ({tokens, max}) => string,          // ligne de la barre
 *     unknownTitle, estimatedTitle,            // infobulles () => string
 *     badge:   {manual, auto, family, unknown}  // libellés de source
 *     badgeTitle: {manual, auto, family, unknown}
 *     summary: {manual, auto, family, unknown, unknownSource} // ({value}) => string
 *     detectStatus: {unauthorized, unreachable, notFound, blocked, failed}
 *   }
 *
 *   Un libellé manquant retombe sur le défaut anglais (jamais de « undefined »
 *   affiché à l'utilisateur).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Sources de contexte reconnues (contrat gelé côté serveur). */
const CONTEXT_SOURCES = Object.freeze(["manual", "auto", "family", "unknown"]);

/** Seuil (ratio d'occupation) du passage en avertissement, puis en alerte. */
const CONTEXT_WARN_RATIO = 0.5;
const CONTEXT_DANGER_RATIO = 0.75;

/** Couleurs par défaut des trois états de la barre. */
const CONTEXT_COLORS = Object.freeze({
    neutral: "#555",
    warn: "#facc15",
    danger: "#f87171",
});

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    bar: (params) => "~" + params.tokens + " tokens | " + params.max + " max",
    unknownTitle: "Context window unknown — set it in the model settings",
    estimatedTitle: "Context window estimated from the model family (approximate)",
    badge: Object.freeze({
        manual: "manual",
        auto: "detected",
        family: "estimated",
        unknown: "?",
    }),
    badgeTitle: Object.freeze({
        manual: "Context window set manually",
        auto: "Context window detected from the server or the model file",
        family: "Context window estimated from the model family (approximate)",
        unknown: "Context window unknown — no value recorded",
    }),
    summary: Object.freeze({
        manual: (params) => params.value + " tokens (manual)",
        auto: (params) => params.value + " tokens (detected)",
        family: (params) => "≈ " + params.value + " tokens (estimate)",
        unknown: () => "? context unknown",
        unknownSource: (params) => params.value + " tokens (? source)",
    }),
    detectStatus: Object.freeze({
        unauthorized: "Detection refused: the server rejected the credentials.",
        unreachable: "Detection impossible: the server is unreachable.",
        not_found: "No context value found for this model.",
        blocked: "Detection blocked: the target address is not allowed.",
        failed: "Detection failed.",
    }),
});

/* ── Normalisation / formats ─────────────────────────────────────────────── */

/**
 * Normalise une source serveur. Toute valeur absente/inconnue → "unknown".
 * @param {*} source
 * @returns {"manual"|"auto"|"family"|"unknown"}
 */
function normalizeContextSource(source) {
    const s = typeof source === "string" ? source.trim().toLowerCase() : "";
    return CONTEXT_SOURCES.indexOf(s) !== -1 ? s : "unknown";
}

/**
 * true si la valeur est un entier strictement positif exploitable.
 * Rejette null, undefined, "", NaN, 0, négatifs (et "0"/"-1" textuels).
 * @param {*} value
 * @returns {boolean}
 */
function hasContextLength(value) {
    if (value === null || value === undefined || value === "") return false;
    const n = Number(value);
    return Number.isFinite(n) && n > 0;
}

/**
 * Formate un entier avec séparateur de milliers (espace, indépendant de la
 * locale : rendu déterministe) : 64000 → "64 000". Valeur non numérique → "".
 * @param {*} value
 * @returns {string}
 */
function formatContextCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "";
    const digits = String(Math.abs(Math.trunc(n)));
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
    return (n < 0 ? "-" : "") + grouped;
}

/**
 * Décrit honnêtement une barre de contexte.
 * @param {number} estTokens estimation de tokens du fil (~chars/4).
 * @param {*} maxContext valeur de fenêtre (int|null|"" → inconnue).
 * @param {*} contextSource source serveur.
 * @returns {{tokens:number, max:number|null, source:string, known:boolean,
 *            estimated:boolean, unknown:boolean, ratio:number|null}}
 */
function formatContextBar(estTokens, maxContext, contextSource) {
    const known = hasContextLength(maxContext);
    const source = known ? normalizeContextSource(contextSource) : "unknown";
    const max = known ? Number(maxContext) : null;
    const tokensRaw = Number(estTokens);
    const tokens = Number.isFinite(tokensRaw) && tokensRaw > 0 ? Math.round(tokensRaw) : 0;
    return {
        tokens,
        max,
        source,
        known,
        // « estimé » = valeur déduite de la famille de modèles, donc approximative.
        estimated: known && source === "family",
        unknown: !known,
        // ratio seulement si la valeur est connue : sinon impossible (jamais inventé).
        ratio: known && max > 0 ? tokens / max : null,
    };
}

/**
 * Couleur de seuil cohérente. Ratio incalculable (null/NaN) → neutre : jamais
 * d'alerte rouge sur une valeur inventée.
 * @param {number|null} ratio
 * @param {{neutral?:string, warn?:string, danger?:string}} [colors]
 * @returns {string}
 */
function contextBarColor(ratio, colors) {
    const palette = { ...CONTEXT_COLORS, ...(colors || {}) };
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return palette.neutral;
    if (ratio > CONTEXT_DANGER_RATIO) return palette.danger;
    if (ratio > CONTEXT_WARN_RATIO) return palette.warn;
    return palette.neutral;
}

/* ── Libellés injectés ───────────────────────────────────────────────────── */

function mergeSection(defaults, provided) {
    const out = { ...defaults };
    if (provided && typeof provided === "object") {
        for (const key of Object.keys(defaults)) {
            const value = provided[key];
            if (value === undefined || value === null || value === "") continue;
            out[key] = value;
        }
    }
    return out;
}

function mergeLabels(labels) {
    const provided = labels && typeof labels === "object" ? labels : {};
    const out = {
        bar: typeof provided.bar === "function" ? provided.bar : DEFAULT_LABELS.bar,
        unknownTitle: typeof provided.unknownTitle === "function"
            ? provided.unknownTitle
            : () => DEFAULT_LABELS.unknownTitle,
        estimatedTitle: typeof provided.estimatedTitle === "function"
            ? provided.estimatedTitle
            : () => DEFAULT_LABELS.estimatedTitle,
        badge: mergeSection(DEFAULT_LABELS.badge, provided.badge),
        badgeTitle: mergeSection(DEFAULT_LABELS.badgeTitle, provided.badgeTitle),
        summary: mergeSection(DEFAULT_LABELS.summary, provided.summary),
        detectStatus: mergeSection(DEFAULT_LABELS.detectStatus, provided.detectStatus),
    };
    return out;
}

/** Appelle un libellé (fonction OU chaîne) : jamais d'exception, jamais vide. */
function callLabel(label, params, fallback) {
    try {
        const value = typeof label === "function" ? label(params) : label;
        if (value === null || value === undefined) return fallback || "";
        return String(value);
    } catch (e) {
        return fallback || "";
    }
}

/* ── Textes ──────────────────────────────────────────────────────────────── */

/**
 * Texte de la barre : `~1 200 tokens | 64 000 max`, `≈ 64 000` (estimation),
 * `?` (inconnu). Jamais de repli chiffré.
 * @param {{tokens:number, max:number|null, estimated:boolean, unknown:boolean}} info
 * @param {object} [labels]
 * @returns {string}
 */
function contextBarText(info, labels) {
    const L = mergeLabels(labels);
    const data = info || {};
    const maxLabel = data.unknown
        ? "?"
        : (data.estimated
            ? "≈ " + formatContextCount(data.max)
            : formatContextCount(data.max));
    return callLabel(L.bar, { tokens: Number(data.tokens) || 0, max: maxLabel },
        DEFAULT_LABELS.bar({ tokens: Number(data.tokens) || 0, max: maxLabel }));
}

/**
 * Applique le rendu (texte + couleur + infobulle + curseur) à un élément.
 * Aucune exception si l'élément est absent : la barre est un ornement.
 * @param {HTMLElement} el
 * @param {object} info résultat de formatContextBar.
 * @param {object} [labels]
 * @param {{colors?:object}} [opts]
 * @returns {boolean} true si un élément a été rendu.
 */
function applyContextBar(el, info, labels, opts) {
    if (!el || !el.style) return false;
    const L = mergeLabels(labels);
    const data = info || {};
    el.textContent = contextBarText(data, labels);
    el.style.color = data.unknown
        ? (opts && opts.colors && opts.colors.neutral) || CONTEXT_COLORS.neutral
        : contextBarColor(data.ratio, opts && opts.colors);
    const actionable = !!data.unknown || !!data.estimated;
    el.title = data.unknown
        ? callLabel(L.unknownTitle, {}, DEFAULT_LABELS.unknownTitle)
        : (data.estimated ? callLabel(L.estimatedTitle, {}, DEFAULT_LABELS.estimatedTitle) : "");
    el.style.cursor = actionable ? "pointer" : "default";
    return true;
}

/**
 * Emplacement de badge d'une source (l'hôte y associe son propre libellé/clé).
 * @param {*} source
 * @returns {"manual"|"auto"|"family"|"unknown"}
 */
function contextBadgeSlot(source) {
    return normalizeContextSource(source);
}

/**
 * Libellé court du badge de source.
 * @param {*} source
 * @param {object} [labels]
 * @returns {string}
 */
function contextBadgeText(source, labels) {
    const L = mergeLabels(labels);
    const slot = contextBadgeSlot(source);
    return callLabel(L.badge[slot], {}, DEFAULT_LABELS.badge[slot]);
}

/**
 * Infobulle du badge de source.
 * @param {*} source
 * @param {object} [labels]
 * @returns {string}
 */
function contextBadgeTitleText(source, labels) {
    const L = mergeLabels(labels);
    const slot = contextBadgeSlot(source);
    return callLabel(L.badgeTitle[slot], {}, DEFAULT_LABELS.badgeTitle[slot]);
}

/**
 * Résumé traduit d'une fenêtre de contexte (liste de presets) :
 * « 64 000 tokens (manual) », « 64 000 tokens (? source) » ou
 * « ? context unknown ». Une valeur chiffrée de source inconnue est signalée
 * comme telle : jamais assimilée à une source devinée.
 * @param {*} maxContext
 * @param {*} contextSource
 * @param {object} [labels]
 * @returns {string}
 */
function contextSummaryText(maxContext, contextSource, labels) {
    const L = mergeLabels(labels);
    const info = formatContextBar(0, maxContext, contextSource);
    if (info.unknown) return callLabel(L.summary.unknown, {}, DEFAULT_LABELS.summary.unknown());
    const params = { value: formatContextCount(info.max) };
    // Source RÉELLEMENT connue (manuel / détectée / estimée) : son libellé.
    // Une valeur chiffrée dont la source n'est pas identifiable est signalée
    // comme telle — jamais assimilée à une source devinée.
    const slot = (info.source === "manual" || info.source === "auto" || info.source === "family")
        ? info.source
        : "unknownSource";
    const label = L.summary[slot] || L.summary.unknownSource;
    const fallback = (DEFAULT_LABELS.summary[slot] || DEFAULT_LABELS.summary.unknownSource)(params);
    return callLabel(label, params, fallback);
}

/**
 * Message d'échec du bouton de détection selon le `status` renvoyé par le
 * serveur. `null` pour "ok" (succès : aucun message).
 * @param {*} status
 * @param {object} [labels]
 * @returns {string|null}
 */
function contextDetectStatusText(status, labels) {
    const key = String(status === null || status === undefined ? "" : status).trim().toLowerCase();
    if (key === "ok") return null;
    const L = mergeLabels(labels);
    // Les clés de `detectStatus` sont les STATUTS DU SERVEUR (snake_case) : un
    // statut inconnu retombe sur `failed`, jamais sur un message vide.
    const slot = Object.prototype.hasOwnProperty.call(DEFAULT_LABELS.detectStatus, key) && key !== "failed"
        ? key
        : "failed";
    const label = L.detectStatus[slot];
    return callLabel(label, {}, DEFAULT_LABELS.detectStatus[slot]);
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

/** API publique, agrégée pour les hôtes qui chargent le fichier en global. */
const HolafChatContextBar = Object.freeze({
    VERSION,
    CONTEXT_SOURCES,
    CONTEXT_WARN_RATIO,
    CONTEXT_DANGER_RATIO,
    CONTEXT_COLORS,
    DEFAULT_LABELS,
    normalizeContextSource,
    hasContextLength,
    formatContextCount,
    formatContextBar,
    contextBarColor,
    contextBarText,
    applyContextBar,
    contextBadgeSlot,
    contextBadgeText,
    contextBadgeTitleText,
    contextSummaryText,
    contextDetectStatusText,
    mergeLabels,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatContextBar = HolafChatContextBar;
}

export {
    VERSION,
    CONTEXT_SOURCES,
    CONTEXT_WARN_RATIO,
    CONTEXT_DANGER_RATIO,
    CONTEXT_COLORS,
    DEFAULT_LABELS,
    normalizeContextSource,
    hasContextLength,
    formatContextCount,
    formatContextBar,
    contextBarColor,
    contextBarText,
    applyContextBar,
    contextBadgeSlot,
    contextBadgeText,
    contextBadgeTitleText,
    contextSummaryText,
    contextDetectStatusText,
    mergeLabels,
    HolafChatContextBar,
};

export default HolafChatContextBar;

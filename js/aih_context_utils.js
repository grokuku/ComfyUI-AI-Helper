/*
 * Copyright (C) 2026 Holaf
 * AIH — Fenêtre de contexte LLM : ADAPTATEUR d'i18n.
 * ----------------------------------------------------------------------------
 * La LOGIQUE vit désormais dans la brique holaf `holaf-chat-contextbar`
 * (copie PINNÉE : js/vendor/holaf/holaf-chat-contextbar.js) : normalisation des
 * sources, formats de nombres, seuils de couleur, description honnête
 * (détecté / ≈ estimation / inconnu, JAMAIS de repli chiffré), badges et
 * résumés. Ce fichier ne garde QUE ce qui appartient au pack : ses CLÉS de
 * traduction et le contrat historique de ses appelants.
 *
 * Appelants (inchangés) :
 *   - l'onglet « AIH · Provider LLM » (js/aih_menu.js) : badge de source, champ
 *     manuel, message d'échec du bouton « Détecter », résumé dans la liste ;
 *   - la barre de contexte du chat Blobby (js/blobby_companion.js) : texte +
 *     coloration par seuil.
 *
 * Les fonctions de texte reçoivent le helper `t(key, params)` de l'appelant
 * (contrat d'origine) et le traduisent en libellés injectés pour la brique :
 * la brique ne connaît aucune clé i18n, le pack reste seul propriétaire de ses
 * traductions.
 */

import HolafChatContextBar, {
    CONTEXT_SOURCES,
    normalizeContextSource,
    hasContextLength,
    formatContextCount,
    formatContextBar,
    contextBarColor,
    contextBarText as brickBarText,
    applyContextBar as brickApplyContextBar,
    contextBadgeSlot,
    contextSummaryText as brickSummaryText,
    contextDetectStatusText as brickDetectStatusText,
} from "./vendor/holaf/holaf-chat-contextbar.js";

/* ── Clés i18n du pack (source unique de la traduction) ──────────────────── */

const BADGE_KEYS = {
    manual: "menu.ctxBadgeManual",
    auto: "menu.ctxBadgeAuto",
    family: "menu.ctxBadgeFamily",
    unknown: "menu.ctxBadgeUnknown",
};

const BADGE_TITLE_KEYS = {
    manual: "menu.ctxBadgeManualTitle",
    auto: "menu.ctxBadgeAutoTitle",
    family: "menu.ctxBadgeFamilyTitle",
    unknown: "menu.ctxBadgeUnknownTitle",
};

const SUMMARY_KEYS = {
    manual: "menu.ctxSummaryManual",
    auto: "menu.ctxSummaryAuto",
    family: "menu.ctxSummaryFamily",
    unknown: "menu.ctxSummaryUnknown",
    unknownSource: "menu.ctxSummaryUnknownSource",
};

const DETECT_KEYS = {
    unauthorized: "menu.ctxDetectUnauthorized",
    unreachable: "menu.ctxDetectUnreachable",
    not_found: "menu.ctxDetectNotFound",
    blocked: "menu.ctxDetectBlocked",
    failed: "menu.ctxDetectFailed",
};

/** Helper de traduction de secours (clé brute) quand l'appelant n'en fournit pas. */
function translator(t) {
    return typeof t === "function" ? t : (key) => key;
}

/** Table `slot → libellé` : chaque entrée est une fonction sans paramètre. */
function labelTable(keys, t) {
    const out = {};
    for (const slot of Object.keys(keys)) out[slot] = () => t(keys[slot]);
    return out;
}

/**
 * Libellés injectés dans la brique, construits à partir du `t` de l'appelant.
 * @param {(key:string, params?:object)=>string} t
 * @returns {object}
 */
function labelsFrom(t) {
    const tr = translator(t);
    return {
        bar: (params) => tr("bl.ctxBar", params),
        unknownTitle: () => tr("bl.ctxUnknownTitle"),
        estimatedTitle: () => tr("bl.ctxEstimatedTitle"),
        badge: labelTable(BADGE_KEYS, tr),
        badgeTitle: labelTable(BADGE_TITLE_KEYS, tr),
        summary: (() => {
            const out = {};
            for (const slot of Object.keys(SUMMARY_KEYS)) {
                out[slot] = (params) => tr(SUMMARY_KEYS[slot], params);
            }
            return out;
        })(),
        detectStatus: labelTable(DETECT_KEYS, tr),
    };
}

/* ── Ré-exports de la logique pure (aucune copie) ───────────────────────── */

export {
    CONTEXT_SOURCES,
    normalizeContextSource,
    hasContextLength,
    formatContextCount,
    formatContextBar,
    contextBarColor,
    contextBadgeSlot,
};

/* ── Textes (contrat historique : `t` passé par APPEL) ─────────────────── */

/**
 * Texte de la barre de contexte.
 * @param {object} info résultat de formatContextBar.
 * @param {(key:string, params?:object)=>string} t
 * @returns {string}
 */
export function contextBarText(info, t) {
    return brickBarText(info, labelsFrom(t));
}

/**
 * Applique le rendu (texte + couleur + infobulle + curseur) à un élément.
 * @param {HTMLElement} el
 * @param {object} info résultat de formatContextBar.
 * @param {(key:string, params?:object)=>string} t
 */
export function applyContextBar(el, info, t) {
    return brickApplyContextBar(el, info, labelsFrom(t));
}

/**
 * Résumé traduit d'un preset (« 64 000 tokens (manuel) », « ? contexte
 * inconnu »). Une source inconnue est signalée, jamais devinée.
 * @param {*} maxContext
 * @param {*} contextSource
 * @param {(key:string, params?:object)=>string} t
 * @returns {string}
 */
export function contextSummaryText(maxContext, contextSource, t) {
    return brickSummaryText(maxContext, contextSource, labelsFrom(t));
}

/**
 * Libellé du message d'échec du bouton « Détecter » (texte prêt à afficher).
 * `null` pour un succès.
 * @param {*} status
 * @param {(key:string, params?:object)=>string} t
 * @returns {string|null}
 */
export function contextDetectStatusText(status, t) {
    return brickDetectStatusText(status, labelsFrom(t));
}

/* ── Clés i18n (l'appelant traduit lui-même : contrat historique) ────────── */

/**
 * Clé i18n du badge de source.
 * @param {*} source
 * @returns {string}
 */
export function contextBadgeKey(source) {
    return BADGE_KEYS[contextBadgeSlot(source)];
}

/**
 * Clé i18n de l'infobulle du badge de source.
 * @param {*} source
 * @returns {string}
 */
export function contextBadgeTitleKey(source) {
    return BADGE_TITLE_KEYS[contextBadgeSlot(source)];
}

/**
 * Clé i18n du résumé de contexte dans la liste des presets.
 * @param {*} source
 * @returns {string}
 */
export function contextSummaryKey(source) {
    const slot = contextBadgeSlot(source);
    return slot === "unknown" ? SUMMARY_KEYS.unknown : SUMMARY_KEYS[slot];
}

/**
 * Clé i18n du message d'échec de détection selon le `status` serveur.
 * `null` pour "ok" (succès) — l'appelant n'affiche alors aucun message.
 * @param {*} status
 * @returns {string|null}
 */
export function contextDetectStatusKey(status) {
    const key = String(status === null || status === undefined ? "" : status).trim().toLowerCase();
    if (key === "ok") return null;
    // Statut inconnu : message d'échec générique (jamais une clé absente).
    return Object.prototype.hasOwnProperty.call(DETECT_KEYS, key) && key !== "failed"
        ? DETECT_KEYS[key]
        : DETECT_KEYS.failed;
}

/** Brique sous-jacente (inspection/tests : une seule implémentation). */
export { HolafChatContextBar };

/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatToolChip · version 0.2.0
 * ───────────────────────────────────────────────────────────────────────────
 * PASTILLES D'OUTILS d'un fil de chat. Deux étages, un seul fichier :
 *   1. CŒUR PUR (0.1.0, inchangé) : ce que la pastille AFFICHE (textes,
 *      regroupement ×N, libellé court, troncature) — aucun DOM, aucun CSS.
 *   2. PARTIE DOM (0.2.0, AJOUT) : la STRUCTURE de la pastille (icône, libellé,
 *      détail repliable, pliage/dépliage, clic/double-clic/clavier). Les classes
 *      sont INJECTÉES par l'hôte (aucune classe maison imposée) et le HTML
 *      produit est STRUCTURELLEMENT celui que l'hôte produisait : la brique ne
 *      décide pas de l'apparence, elle décide de l'ARBRE et de l'ÉTAT.
 *
 * Tout ce qui décide de ce qu'une pastille AFFICHE vit ici :
 *
 *   • regroupement d'une séquence d'appels en pastilles « ⚡ libellé ×N » —
 *     seuls des appels IDENTIQUES et CONSÉCUTIFS fusionnent (même libellé brut) :
 *     un libellé différent coupe le groupe, une entrée NON-ACTION coupe le
 *     groupe (un message du fil s'intercale), et une pastille portant un undo
 *     NE FUSIONNE JAMAIS (chaque mutation reste annulable séparément).
 *   • texte affiché de la pastille : `"⚡ libellé[ ×N]"` — le compteur
 *     n'apparaît qu'à partir de 2 appels (contrat de `textContent` figé par les
 *     hôtes qui le testent).
 *   • libellé COURT (2-3 mots) par outil, via une TABLE INJECTABLE avec repli
 *     sur le nom d'origine (jamais de chaîne vide).
 *   • nettoyage d'un libellé HISTORISÉ (préfixe `⚡`, suffixe `×N` déjà rendus).
 *   • troncature des arguments et du détail de résultat (max injectable).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LIBELLÉS (anglais par défaut, INJECTABLES — aucune clé i18n)
 * ─────────────────────────────────────────────────────────────────────────────
 *   labels = {
 *     actionCount: ({label, count}) => string,  // « ⚡ read_file ×3 »
 *     noArgs:        string,                    // arguments absents
 *     truncated:     string,                    // suffixe de troncature
 *   }
 *   Un libellé manquant, vide ou qui LÈVE retombe sur le défaut anglais.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * MODÈLE D'APPEL (entrée du regroupement)
 * ─────────────────────────────────────────────────────────────────────────────
 *   { label: string, count?: number, undo?: boolean }
 *   `undo` peut aussi être fourni par `undoId` / `undoRestored` (forme des
 *   pastilles d'un hôte) : la présence de l'un suffit à interdire la fusion.
 *   Toute autre valeur (null, undefined, "", { label: "" }) est une entrée
 *   NON-ACTION : elle n'apparaît pas dans le résultat et COUPE le groupe courant.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * STRUCTURE DOM PRODUITE (partie 2)
 * ─────────────────────────────────────────────────────────────────────────────
 *   <div class="hôte">                       ← element (créé par l'hôte)
 *     <span class="<icon>"></span>            ← span VIDE (glyphe par CSS),
 *                                              aria-hidden="true"
 *     <span class="<label>">⚡ lib[ ×N]</span>
 *     [<div class="<detail>">…</div>]         ← créé au PREMIER dépliage
 *     [<button>Annuler</button>]              ← extraButton, appartient à l'hôte
 *   </div>
 *   Attributs : data-action-label (libellé BRUT), data-short (résumé replié),
 *   data-action-count (×N, seulement ≥ 2), data-expanded ("1" déplié),
 *   aria-expanded, aria-label, role="button", tabindex="0".
 *   Le `textContent` de la pastille reste EXACTEMENT `chipText(...)` : le span
 *   d'icône est vide et le détail est ajouté en fin (masqué par CSS quand replié).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.2.0";

/** Glyphe de la pastille (préfixe du `textContent`). */
const ACTION_ICON = "⚡";

/** Compteur affiché à partir de ce nombre d'appels (1 = pas de « ×N »). */
const COUNT_MIN = 2;

/** Troncature par défaut quand `max` n'est pas fourni. */
const DEFAULT_CLIP_MAX = 2000;

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    actionCount: (params) => params.label + " ×" + params.count,
    noArgs: "no arguments",
    truncated: "… (truncated for display)",
});

/* ── Utilitaires internes ────────────────────────────────────────────────── */

/** Texte sûr (jamais "null"/"undefined"/"[object Object]"). */
function toText(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    try { return String(value); } catch (e) { return ""; }
}

/** Résout un libellé injecté : fonction (appelée), chaîne, sinon défaut. */
function callLabel(label, params, fallback) {
    if (typeof label === "function") {
        try {
            const out = label(params);
            if (typeof out === "string" && out !== "") return out;
        } catch (e) { /* libellé d'hôte défaillant → défaut anglais */ }
        return fallback;
    }
    if (typeof label === "string" && label !== "") return label;
    return fallback;
}

/** Entier ≥ 1 (défaut `fallback`, lui-même ramené à 1 au besoin). */
function normalizeCount(value, fallback) {
    const n = parseInt(value, 10);
    if (isFinite(n) && n >= 1) return n;
    const f = parseInt(fallback, 10);
    return (isFinite(f) && f >= 1) ? f : 1;
}

/* ── Pastille : undo, libellé brut, texte, libellé court ─────────────────── */

/**
 * true si la pastille/décrivain porte un UNDO (fusion interdite).
 * Accepte `undo`, `undoId`, `undoRestored`, `undoDead` (formes d'hôte).
 * @param {*} entry
 * @returns {boolean}
 */
function hasUndo(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (entry.undo === true) return true;
    if (entry.undoId !== undefined && entry.undoId !== null && entry.undoId !== "") return true;
    if (entry.undoRestored === true) return true;
    return entry.undoDead === true;
}

/**
 * Nettoie un libellé HISTORISÉ : retire le préfixe `⚡` (les historiques
 * antérieurs au regroupement stockaient le rendu) et un `×N` déjà rendu
 * (le compteur est persisté à part). `×1` est conservé (ce n'est pas un
 * compteur rendu).
 * @param {*} saved
 * @returns {string}
 */
function rawLabel(saved) {
    let s = toText(saved).replace(/^\s*⚡\s*/u, "");
    s = s.replace(/\s+×\s*(\d+)\s*$/u, (m, n) => (parseInt(n, 10) >= COUNT_MIN ? "" : m));
    return s;
}

/**
 * Texte d'une pastille : `"⚡ libellé"`, plus `" ×N"` à partir de 2 appels.
 * @param {*} label libellé BRUT (sans ⚡ ni ×N)
 * @param {*} [count]
 * @param {object} [labels]
 * @returns {string}
 */
function chipText(label, count, labels) {
    const L = (labels && typeof labels === "object") ? labels : {};
    const base = ACTION_ICON + " " + toText(label);
    const n = normalizeCount(count, 1);
    if (n < COUNT_MIN) return base;
    const fallback = DEFAULT_LABELS.actionCount({ label: base, count: n });
    return callLabel(L.actionCount, { label: base, count: n }, fallback);
}

/**
 * Libellé COURT d'un outil (2-3 mots) via une TABLE injectable.
 * `table` peut être un objet (`{ read_file: "read" }`) ou une fonction
 * `(name) => string`. Valeur absente, vide ou non-chaîne → le NOM D'ORIGINE
 * (jamais de chaîne vide : une pastille sans nom serait un bouton muet).
 * @param {*} name nom technique de l'outil (ou libellé d'action)
 * @param {object|Function} [table]
 * @returns {string}
 */
function shortToolLabel(name, table) {
    const raw = toText(name).trim();
    if (!raw) return "";
    let value;
    try {
        if (typeof table === "function") value = table(raw);
        else if (table && typeof table === "object") value = table[raw];
    } catch (e) { value = undefined; }
    const short = toText(value).trim();
    return short || raw;
}

/* ── Arguments / détail : texte lisible + troncature ─────────────────────── */

/**
 * Texte d'arguments lisible : objet (ou chaîne JSON) re-sérialisé en JSON
 * indenté, jamais « [object Object] ». Absent/vide → `labels.noArgs`.
 * @param {*} args
 * @param {object} [labels]
 * @returns {string}
 */
function argsText(args, labels) {
    const L = (labels && typeof labels === "object") ? labels : {};
    const empty = callLabel(L.noArgs, {}, DEFAULT_LABELS.noArgs);
    if (typeof args === "string") {
        const s = args.trim();
        if (!s) return empty;
        try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return s; }
    }
    if (args && typeof args === "object") {
        try { return JSON.stringify(args, null, 2); } catch (e) { return toText(args); }
    }
    return empty;
}

/**
 * Tronque un texte pour l'AFFICHAGE. `max` non numérique ou ≤ 0 → défaut.
 * Le texte rendu ne dépasse jamais `max` + suffixe.
 * @param {*} value
 * @param {number} [max]
 * @param {object} [labels]
 * @returns {string}
 */
function clipText(value, max, labels) {
    const L = (labels && typeof labels === "object") ? labels : {};
    const s = toText(value);
    const limit = (typeof max === "number" && max > 0) ? Math.floor(max) : DEFAULT_CLIP_MAX;
    if (s.length <= limit) return s;
    const suffix = "\n" + callLabel(L.truncated, {}, DEFAULT_LABELS.truncated);
    return s.slice(0, limit) + suffix;
}

/**
 * Arguments d'un appel : texte lisible PUIS troncature (`max` injectable).
 * @param {*} args
 * @param {number} [max]
 * @param {object} [labels]
 * @returns {string}
 */
function clipArgs(args, max, labels) {
    return clipText(argsText(args, labels), max, labels);
}

/**
 * Détail de RÉSULTAT d'un appel : troncature seule (`max` injectable).
 * @param {*} value
 * @param {number} [max]
 * @param {object} [labels]
 * @returns {string}
 */
function clipDetail(value, max, labels) {
    return clipText(value, max, labels);
}

/* ── Regroupement ────────────────────────────────────────────────────────── */

/**
 * Normalise une entrée en appel fusionnable, ou `null` si ce n'est PAS une
 * action (entrée absente ou libellé vide) : une telle entrée coupe le groupe.
 * @param {*} entry
 * @returns {{label: string, count: number, undo: boolean}|null}
 */
function normalizeCall(entry) {
    if (!entry || typeof entry !== "object") return null;
    // `rawLabel` conserve la valeur PERSISTÉE telle quelle ; le regroupement,
    // lui, compare sur un libellé NORMALISÉ (un libellé blanc n'est pas une action).
    const label = rawLabel(entry.label !== undefined ? entry.label : entry.text).trim();
    if (label === "") return null;
    return { label: label, count: normalizeCount(entry.count, 1), undo: hasUndo(entry) };
}

/**
 * Deux appels peuvent-ils fusionner ? Même libellé BRUT, aucun undo.
 * @param {*} prev
 * @param {*} next
 * @returns {boolean}
 */
function canMerge(prev, next) {
    const a = normalizeCall(prev);
    const b = normalizeCall(next);
    if (!a || !b) return false;
    if (a.undo || b.undo) return false;
    return a.label === b.label;
}

/**
 * Fusionne deux appels (compteurs ADDITIONNÉS, l'undo reste false : deux
 * pastilles sans undo ne peuvent fusionner).
 * @param {*} prev
 * @param {*} next
 * @returns {{label: string, count: number, undo: boolean}|null}
 */
function mergeCalls(prev, next) {
    if (!canMerge(prev, next)) return normalizeCall(prev);
    const a = normalizeCall(prev);
    const b = normalizeCall(next);
    return { label: a.label, count: a.count + b.count, undo: false };
}

/**
 * Réduit une SÉQUENCE d'entrées en pastilles regroupées. Seuls les appels
 * identiques CONSÉCUTIFS fusionnent ; une entrée non-action coupe le groupe
 * (la même action qui réapparaît plus tard repart sur une NOUVELLE pastille,
 * aucun total agrégé à distance) ; une pastille à undo reste SEULE.
 * @param {Array} entries
 * @returns {Array<{label: string, count: number, undo: boolean, from: number, to: number}>}
 *   `from`/`to` = indices des entrées d'origine couvertes (bornes incluses).
 */
function groupToolCalls(entries) {
    const out = [];
    if (!Array.isArray(entries)) return out;
    for (let i = 0; i < entries.length; i++) {
        const call = normalizeCall(entries[i]);
        if (!call) continue; // entrée non-action : le groupe courant est clos
        const last = out.length ? out[out.length - 1] : null;
        if (last && last.to === i - 1 && !last.undo && !call.undo && last.label === call.label) {
            last.count += call.count;
            last.to = i;
            continue;
        }
        out.push({ label: call.label, count: call.count, undo: call.undo, from: i, to: i });
    }
    return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * PARTIE 2 — DOM DE LA PASTILLE
 * ───────────────────────────────────────────────────────────────────────────
 * Choix de conception : l'hôte POSSÈDE son élément (couleurs, dataset, classe
 * de conteneur) ; la brique possède ses ENFANTS (icône, libellé, détail) et son
 * ÉTAT (replié/déplié + attributs). Les classes des enfants sont injectables
 * (`classNames`) : par défaut des classes neutres, jamais des classes d'hôte.
 * Aucun CSS, aucun innerHTML : tout le contenu variable passe par textContent.
 * ═════════════════════════════════════════════════════════════════════════ */

/** Classes par défaut des enfants (surchargables une par rôle). */
const DEFAULT_CLASS_NAMES = Object.freeze({
    icon: "holaf-tool-chip__icon",
    label: "holaf-tool-chip__label",
    detail: "holaf-tool-chip__detail",
});

/** Métriques par défaut (l'hôte peut les remplacer : ce ne sont que des styles). */
const EXPANDED_STYLE = Object.freeze({ padding: "6px 10px", lineHeight: "1.4" });
const COLLAPSED_STYLE = Object.freeze({ padding: "3px 6px", lineHeight: "1" });

/** Contrôleurs par élément (état de pastille), sans fuite mémoire. */
const chipControllers = (typeof WeakMap !== "undefined") ? new WeakMap() : null;

/** Résout les classes injectées (vide → défaut, jamais `undefined`). */
function resolveClassNames(classNames) {
    const c = (classNames && typeof classNames === "object") ? classNames : {};
    const out = {};
    Object.keys(DEFAULT_CLASS_NAMES).forEach((key) => {
        const value = c[key];
        out[key] = (typeof value === "string" && value !== "") ? value : DEFAULT_CLASS_NAMES[key];
    });
    return out;
}

/** Applique un dictionnaire de styles en ligne (aucune règle CSS ici). */
function applyStyles(el, style) {
    if (!el || !el.style || !style || typeof style !== "object") return;
    Object.keys(style).forEach((key) => {
        const value = style[key];
        if (value === undefined || value === null) return;
        try { el.style[key] = String(value); } catch (e) { /* propriété inconnue */ }
    });
}

/** true si `node` porte la classe `name` (aucun sélecteur, donc aucun risque). */
function hasClass(node, name) {
    if (!node || !name) return false;
    if (node.classList && typeof node.classList.contains === "function") {
        return node.classList.contains(name);
    }
    const cn = (node.className === undefined || node.className === null) ? "" : String(node.className);
    return cn.split(/\s+/).indexOf(name) !== -1;
}

/** Premier ENFANT direct portant la classe `name` (pas de querySelector). */
function findPart(el, name) {
    if (!el || !el.children) return null;
    for (let i = 0; i < el.children.length; i++) {
        if (hasClass(el.children[i], name)) return el.children[i];
    }
    return null;
}

/** Document propriétaire (ou document courant) d'un nœud. */
function documentOf(el) {
    if (el && el.ownerDocument) return el.ownerDocument;
    return (typeof document !== "undefined") ? document : null;
}

/**
 * Garantit la présence du span d'icône (VIDE) puis du span de libellé, dans cet
 * ordre, en TÊTE de la pastille. Idempotent : ne recrée jamais un span existant.
 * @param {Element} el
 * @param {object} [opts] `{classNames}`
 * @returns {{icon: Element|null, label: Element|null}}
 */
function ensureChipParts(el, opts) {
    const names = resolveClassNames(opts && opts.classNames);
    const doc = documentOf(el);
    if (!el || !doc) return { icon: null, label: null };
    let icon = findPart(el, names.icon);
    if (!icon) {
        icon = doc.createElement("span");
        icon.className = names.icon;
        icon.setAttribute("aria-hidden", "true");
        el.insertBefore(icon, el.firstChild);
    }
    let label = findPart(el, names.label);
    if (!label) {
        label = doc.createElement("span");
        label.className = names.label;
        el.insertBefore(label, icon.nextSibling);
    }
    return { icon: icon, label: label };
}

/**
 * Applique libellé + compteur + résumé court à une pastille EXISTANTE, sans
 * recréer de nœud (mise à jour LIVE d'un compteur ×N, restauration d'historique).
 *
 * Écrit : `data-action-label` (libellé BRUT, sans ⚡ ni ×N), `data-short`
 * (résumé replié), `data-action-count` (seulement ≥ 2), le `textContent` du
 * span de libellé et l'`aria-label` de la pastille.
 *
 * @param {Element} el pastille
 * @param {*} label libellé BRUT
 * @param {*} [count] nombre d'appels du groupe
 * @param {object} [opts] `{classNames, labels, short, shortSource}`
 * @returns {string} texte affiché (`chipText`)
 */
function applyChipLabel(el, label, count, opts) {
    if (!el) return "";
    const o = opts || {};
    const L = (o.labels && typeof o.labels === "object") ? o.labels : {};
    const raw = (label === undefined || label === null) ? "" : String(label);
    const n = normalizeCount(count, 1);
    // Résumé 2-3 mots : valeur imposée, sinon table injectée sur la SOURCE
    // (nom technique de l'outil), sinon sur le libellé brut. Jamais vide tant
    // que le libellé ne l'est pas (une pastille sans nom serait un bouton muet).
    let short;
    if (typeof o.short === "string") short = o.short;
    else {
        const source = (o.shortSource === undefined || o.shortSource === null || o.shortSource === "")
            ? raw : o.shortSource;
        short = shortToolLabel(source, L.shortLabel);
    }
    if (el.dataset) {
        el.dataset.actionLabel = raw;
        if (short) el.dataset.short = short;
        else delete el.dataset.short;
        if (n >= COUNT_MIN) el.dataset.actionCount = String(n);
        else delete el.dataset.actionCount;
    }
    const parts = ensureChipParts(el, o);
    const text = chipText(raw, n, L);
    if (parts.label) parts.label.textContent = text;
    el.setAttribute("aria-label", text);
    const ctrl = chipControllers ? chipControllers.get(el) : null;
    if (ctrl) ctrl._remember(raw, n, short);
    return text;
}

/**
 * Met à jour une pastille après FUSION d'un appel identique (compteur ×N).
 * Conserve le résumé court déjà rendu (aucune re-dérivation) et réutilise les
 * options (classes, libellés) enregistrées à la création de la pastille.
 * @param {Element} el
 * @param {*} label libellé BRUT fusionné
 * @param {*} count compteur fusionné
 * @param {object} [opts] surcharge ponctuelle
 * @returns {string} texte affiché
 */
function applyChipMerged(el, label, count, opts) {
    if (!el) return "";
    const ctrl = getToolChip(el);
    const base = (ctrl && ctrl.options) ? ctrl.options : {};
    const merged = Object.assign({}, base, opts || {});
    const keep = (el.dataset && el.dataset.short) ? el.dataset.short : "";
    if (keep) merged.short = keep;
    return applyChipLabel(el, label, count, merged);
}

/**
 * POSE l'état de pliage (l'état de référence est l'attribut `data-expanded` sur
 * la pastille : rien d'autre à resynchroniser, aucun re-render).
 * @param {Element} el
 * @param {*} expanded
 * @param {object} [opts] `{expandedStyle, collapsedStyle}`
 * @returns {boolean} état appliqué
 */
function setChipExpanded(el, expanded, opts) {
    if (!el) return false;
    const o = opts || {};
    const on = !!expanded;
    if (on) el.setAttribute("data-expanded", "1");
    else el.removeAttribute("data-expanded");
    el.setAttribute("aria-expanded", on ? "true" : "false");
    applyStyles(el, on ? (o.expandedStyle || EXPANDED_STYLE) : (o.collapsedStyle || COLLAPSED_STYLE));
    return on;
}

/**
 * true si la pastille est dépliée (attribut `data-expanded="1"`).
 * @param {Element} el
 * @returns {boolean}
 */
function isChipExpanded(el) {
    return !!(el && el.getAttribute && el.getAttribute("data-expanded") === "1");
}

/**
 * Crée (ou retrouve) le bloc de détail d'une pastille et y écrit `text` en
 * `textContent` (données NON FIABLES : jamais de HTML). Idempotent par défaut :
 * un détail déjà construit est rendu TEL QUEL (contrat de l'hôte : le détail
 * n'est rempli qu'UNE fois, aucun coût pendant le stream). `opts.replace` permet
 * de réécrire un détail existant.
 * @param {Element} el pastille
 * @param {*} text texte du détail
 * @param {object} [opts] `{classNames, replace}`
 * @returns {Element|null} bloc de détail
 */
function fillChipDetail(el, text, opts) {
    if (!el) return null;
    const o = opts || {};
    const names = resolveClassNames(o.classNames);
    const body = toText(text);
    let detail = findPart(el, names.detail);
    if (detail) {
        if (o.replace) detail.textContent = body;
        return detail;
    }
    const doc = documentOf(el);
    if (!doc) return null;
    detail = doc.createElement("div");
    detail.className = names.detail;
    detail.textContent = body;
    el.appendChild(detail);
    return detail;
}

/**
 * Vrai si l'événement vient d'un contrôle INTERACTIF imbriqué (bouton
 * « Annuler » de l'hôte) : la pastille ne doit alors ni se plier ni se déplier.
 * @param {Element} el pastille
 * @param {Event} ev
 * @returns {boolean}
 */
function ignoresChipEvent(el, ev) {
    if (!ev || !ev.target || ev.target === el) return false;
    const target = ev.target;
    if (target.closest) {
        const btn = target.closest("button");
        if (btn && btn !== el) return true;
    }
    return false;
}

/** Propriété (non sérialisée) du compteur de clics, pour le double-clic réel. */
const CLICK_COUNTER = "__holafChipClicks";

/**
 * Contrôleur d'une pastille (état + API impérative).
 * @param {Element} el
 * @param {object} options `{classNames, labels, expandedStyle, collapsedStyle, onDetail, onToggle}`
 * @returns {object}
 */
function makeController(el, options) {
    const o = options || {};
    const state = {
        label: (el.dataset && el.dataset.actionLabel !== undefined) ? el.dataset.actionLabel : "",
        count: 1,
        short: (el.dataset && el.dataset.short) ? el.dataset.short : "",
    };
    const ctrl = {
        element: el,
        options: o,
        getElement() { return ctrl.element; },
        /** État courant `{label, count, short}`. */
        getState() { return { label: state.label, count: state.count, short: state.short }; },
        _remember(label, count, short) {
            state.label = label;
            state.count = count;
            state.short = short;
        },
        /** Applique un libellé (+ compteur) sans recréer de nœud. */
        setLabel(label, count, opts) {
            const next = (count === undefined || count === null) ? state.count : count;
            return applyChipLabel(ctrl.element, label, next, Object.assign({}, o, opts || {}));
        },
        /** Change le seul compteur ×N (libellé inchangé). */
        setCount(count) {
            return ctrl.setLabel(state.label, count);
        },
        /** Construit le détail au premier besoin (via `onDetail`) puis l'écrit. */
        renderDetail() {
            const detail = findPart(ctrl.element, resolveClassNames(o.classNames).detail);
            if (detail) return detail;
            let text = "";
            if (typeof o.onDetail === "function") {
                try { text = o.onDetail(ctrl.element); } catch (e) { text = ""; }
            }
            return fillChipDetail(ctrl.element, text, o);
        },
        /** Écrit (ou remplace) le détail SANS passer par `onDetail`. */
        setDetail(text) {
            return fillChipDetail(ctrl.element, text, Object.assign({}, o, { replace: true }));
        },
        /** Déplie / replie (construit le détail au premier dépliage). */
        setExpanded(expanded) {
            const on = !!expanded;
            if (on) ctrl.renderDetail();
            return setChipExpanded(ctrl.element, on, o);
        },
        /** Bascule déplier/replier. */
        toggle() {
            return ctrl.setExpanded(!isChipExpanded(ctrl.element));
        },
        /** true si déplié. */
        isExpanded() { return isChipExpanded(ctrl.element); },
        /** Détache les écouteurs et oublie le contrôleur. */
        destroy() {
            if (chipControllers) chipControllers.delete(ctrl.element);
            if (ctrl.element && ctrl.element.__holafChipDestroy) ctrl.element.__holafChipDestroy();
        },
    };
    return ctrl;
}

/**
 * Récupère (ou crée) le contrôleur d'une pastille.
 * @param {Element} el
 * @param {object} [options]
 * @returns {object|null}
 */
function getToolChip(el, options) {
    if (!el) return null;
    let ctrl = chipControllers ? chipControllers.get(el) : null;
    if (!ctrl && options !== false) {
        ctrl = makeController(el, options || {});
        if (chipControllers) chipControllers.set(el, ctrl);
    }
    return ctrl;
}

/**
 * Câble une pastille : role/tabindex, état REPLIÉ par défaut, puis SIMPLE CLIC
 * (bascule), DOUBLE-CLIC (les deux clics ont déjà basculé : le `dblclick` réel
 * est neutralisé, un `dblclick` SYNTHÉTIQUE seul reste traité) et CLAVIER
 * (Entrée / Espace). Idempotent (`data-chip-wired`), les boutons imbriqués de
 * l'hôte gardent leurs propres gestes.
 * @param {Element} el pastille
 * @param {object} [options] `{classNames, labels, onDetail, onToggle, expanded}`
 * @returns {object|null} contrôleur
 */
function wireToolChip(el, options) {
    if (!el) return null;
    const o = options || {};
    const ctrl = getToolChip(el, o);
    if (!ctrl) return null;
    if (el.dataset && el.dataset.chipWired === "1") return ctrl;
    if (el.dataset) el.dataset.chipWired = "1";
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    setChipExpanded(el, o.expanded === true, o);
    el[CLICK_COUNTER] = 0;
    const toggle = () => {
        if (typeof o.onToggle === "function") return o.onToggle(ctrl.element, ctrl);
        return ctrl.toggle();
    };
    const onClick = (ev) => {
        if (ignoresChipEvent(ctrl.element, ev)) return;
        ctrl.element[CLICK_COUNTER] = (ctrl.element[CLICK_COUNTER] || 0) + 1;
        toggle();
    };
    const onDblClick = (ev) => {
        if (ignoresChipEvent(ctrl.element, ev)) return;
        if (ev.preventDefault) ev.preventDefault();
        // Vrai double-clic : les 2 `click` ont déjà basculé (retour à l'état
        // initial) → on ne re-bascule pas une 3ᵉ fois.
        if ((ctrl.element[CLICK_COUNTER] || 0) > 0) { ctrl.element[CLICK_COUNTER] = 0; return; }
        toggle();
    };
    const onKeyDown = (ev) => {
        if (!ev || (ev.target && ev.target !== ctrl.element)) return; // clavier d'un contrôle imbriqué
        if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
            if (ev.preventDefault) ev.preventDefault();
            toggle();
        }
    };
    el.addEventListener("click", onClick);
    el.addEventListener("dblclick", onDblClick);
    el.addEventListener("keydown", onKeyDown);
    el.__holafChipDestroy = () => {
        el.removeEventListener("click", onClick);
        el.removeEventListener("dblclick", onDblClick);
        el.removeEventListener("keydown", onKeyDown);
        if (el.dataset) delete el.dataset.chipWired;
    };
    return ctrl;
}

/**
 * Bascule une pastille (déplie en construisant le détail, ou replie).
 * @param {Element} el
 * @param {object} [opts] `{classNames, onDetail, expandedStyle, collapsedStyle}`
 * @returns {boolean} nouvel état (true = déplié)
 */
function toggleToolChip(el, opts) {
    const ctrl = getToolChip(el, opts || {});
    if (!ctrl) return false;
    return ctrl.toggle();
}

/**
 * Crée une pastille complète (arbre + état + câblage) et retourne son
 * contrôleur. L'hôte fournit la classe, le dataset et les styles de SON
 * élément : la brique ne produit que la structure interne.
 * @param {object} options
 *   `{doc?, tagName?, className?, dataset?, style?, call?, labels?, classNames?,
 *     short?, shortSource?, title?, extraButton?, onDetail?, onToggle?, expanded?}`
 * @returns {object|null} contrôleur `{element, setLabel, setCount, setExpanded,
 *   setDetail, renderDetail, toggle, isExpanded, getElement, getState, destroy}`
 */
function createToolChip(options) {
    const o = options || {};
    const doc = o.doc || documentOf(null);
    if (!doc || typeof doc.createElement !== "function") return null;
    const el = doc.createElement(o.tagName || "div");
    if (o.className) el.className = o.className;
    if (o.dataset && typeof o.dataset === "object" && el.dataset) {
        Object.keys(o.dataset).forEach((key) => {
            const value = o.dataset[key];
            if (value === undefined || value === null) return;
            el.dataset[key] = String(value);
        });
    }
    applyStyles(el, o.style);
    const call = (o.call && typeof o.call === "object") ? o.call : {};
    const label = rawLabel(call.label !== undefined ? call.label : call.text);
    const count = normalizeCount(call.count, 1);
    applyChipLabel(el, label, count, {
        classNames: o.classNames,
        labels: o.labels,
        short: o.short,
        shortSource: (call.shortSource !== undefined) ? call.shortSource : o.shortSource,
    });
    if (o.title !== undefined && o.title !== null) el.title = toText(o.title);
    const extra = (typeof o.extraButton === "function") ? o.extraButton(el) : o.extraButton;
    if (extra && extra.nodeType) el.appendChild(extra);
    const ctrl = wireToolChip(el, {
        classNames: o.classNames,
        labels: o.labels,
        expandedStyle: o.expandedStyle,
        collapsedStyle: o.collapsedStyle,
        onDetail: o.onDetail,
        onToggle: o.onToggle,
        expanded: o.expanded === true,
    });
    return ctrl;
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

const HolafChatToolChip = Object.freeze({
    VERSION,
    ACTION_ICON,
    COUNT_MIN,
    DEFAULT_CLIP_MAX,
    DEFAULT_LABELS,
    DEFAULT_CLASS_NAMES,
    EXPANDED_STYLE,
    COLLAPSED_STYLE,
    normalizeCount,
    hasUndo,
    rawLabel,
    chipText,
    shortToolLabel,
    argsText,
    clipText,
    clipArgs,
    clipDetail,
    normalizeCall,
    canMerge,
    mergeCalls,
    groupToolCalls,
    // Partie DOM (0.2.0)
    resolveClassNames,
    ensureChipParts,
    applyChipLabel,
    applyChipMerged,
    setChipExpanded,
    isChipExpanded,
    fillChipDetail,
    ignoresChipEvent,
    wireToolChip,
    toggleToolChip,
    createToolChip,
    getToolChip,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatToolChip = HolafChatToolChip;
}

export {
    VERSION,
    ACTION_ICON,
    COUNT_MIN,
    DEFAULT_CLIP_MAX,
    DEFAULT_LABELS,
    DEFAULT_CLASS_NAMES,
    EXPANDED_STYLE,
    COLLAPSED_STYLE,
    normalizeCount,
    hasUndo,
    rawLabel,
    chipText,
    shortToolLabel,
    argsText,
    clipText,
    clipArgs,
    clipDetail,
    normalizeCall,
    canMerge,
    mergeCalls,
    groupToolCalls,
    // Partie DOM (0.2.0)
    resolveClassNames,
    ensureChipParts,
    applyChipLabel,
    applyChipMerged,
    setChipExpanded,
    isChipExpanded,
    fillChipDetail,
    ignoresChipEvent,
    wireToolChip,
    toggleToolChip,
    createToolChip,
    getToolChip,
    HolafChatToolChip,
};

export default HolafChatToolChip;

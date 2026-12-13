/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatStatusLine · version 0.1.0
 * ───────────────────────────────────────────────────────────────────────────
 * BARRE D'ACTIVITÉ d'un fil de chat : points animés + libellé d'activité
 * (zone live `role="status"`) + un SLOT COMPTEUR libre à droite. Un fichier,
 * zéro dépendance, aucun accès réseau.
 *
 * Ce que la brique apporte à `chatturn` : les libellés d'activité
 * PARAMÉTRÉS (`analysing{turn}`, `executing{count}`, `toolRunning{name}`) —
 * `chatturn` ne connaît que des phases, pas les tours d'outils ni les
 * compteurs. Ici la résolution est explicite : `activityText(key, params)`.
 *
 * DEUX invariants portés par la brique (contrats d'hôte) :
 *   1. La barre elle-même n'est JAMAIS masquée par la brique : seule la
 *      classe `.on` (points + libellé) bascule. Un hôte qui garde le slot
 *      compteur lisible au repos n'a donc rien à faire. `applyStatusLine`
 *      ne touche JAMAIS `style.display`.
 *   2. Le rendu est DÉDOUBLONNÉ PAR TEXTE : un hôte qui pousse un libellé à
 *      chaque jeton (`thinking` puis `generating` rendent le même texte) ne
 *      réécrit ni le nœud ni l'ARIA. `applyStatusLine` renvoie `true` seulement
 *      quand quelque chose a changé — l'hôte peut conditionner sa publication
 *      (fenêtre déportée) à ce booléen.
 *
 * Libellés : ANGLAIS par défaut, INJECTABLES (aucune clé i18n). Une valeur
 * manquante, vide ou qui LÈVE retombe sur le défaut anglais ; aucune fonction
 * n'est jamais rendue telle quelle (`String(fn)` banni de l'affichage).
 *
 * CSS : scopé `.holaf-chat-statusline*`, exposé par `getCss()`, injectable
 * (`injectStyles`, `nonce`). Un hôte qui possède DÉJÀ son style passe ses
 * propres classes (`classNames`) et n'injecte rien : la brique ne pose alors
 * que la structure et l'ARIA (`applyStatusLine` retrouve le libellé par sa
 * classe connue, sinon par `[role="status"]`).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Phases d'activité connues (clés des libellés paramétrés). */
const ACTIVITY_KEYS = Object.freeze([
    "thinking",
    "analysing",
    "generating",
    "executing",
    "toolRunning",
    "aborting",
]);

/** Classes par défaut (surchargables par l'hôte). */
const DEFAULT_CLASSES = Object.freeze({
    root: "holaf-chat-statusline",
    dots: "holaf-chat-statusline__dots",
    label: "holaf-chat-statusline__label",
    counter: "holaf-chat-statusline__counter",
});

/** Classe d'état « en activité » (points + libellé visibles). */
const ACTIVE_CLASS = "on";

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    thinking: () => "Thinking…",
    analysing: (params) => (params.turn ? "Analysing results (turn " + params.turn + ")…" : "Analysing results…"),
    generating: () => "Generating…",
    executing: (params) => "Executing " + params.count + " command(s)…",
    toolRunning: (params) => "Running tool " + params.name + "…",
    aborting: () => "Aborting…",
    sendActive: "⏹ Stop",
    sendIdle: "➤",
    sendActiveTitle: "Abort the current turn",
    sendIdleTitle: "Send message",
});

/* ── Libellés ────────────────────────────────────────────────────────────── */

function mergeLabels(labels) {
    const L = (labels && typeof labels === "object") ? labels : {};
    const wrap = (value) => {
        if (typeof value === "function") return value;
        const s = (typeof value === "string") ? value : "";
        return () => s;
    };
    const out = {};
    Object.keys(DEFAULT_LABELS).forEach((key) => {
        const value = L[key];
        if (typeof value === "function") out[key] = value;
        else if (typeof value === "string" && value !== "") out[key] = () => value;
        else out[key] = wrap(DEFAULT_LABELS[key]);
    });
    return out;
}

/**
 * Résout un libellé d'activité PARAMÉTRÉ. Clé inconnue → "" (l'hôte efface),
 * jamais la clé brute ni une fonction sérialisée.
 * @param {string} key `thinking|analysing|generating|executing|toolRunning|aborting`
 * @param {object} [params] `{turn, count, name}`
 * @param {object} [labels]
 * @returns {string}
 */
function activityText(key, params, labels) {
    const L = mergeLabels(labels);
    const slot = ACTIVITY_KEYS.indexOf(key) !== -1 ? key : null;
    if (!slot) return "";
    const p = {};
    if (params && typeof params === "object") {
        Object.keys(params).forEach((k) => { p[k] = params[k]; });
    }
    if (slot === "executing") {
        const n = parseInt(p.count, 10);
        p.count = (isFinite(n) && n >= 0) ? n : 0;
    }
    if (slot === "toolRunning") {
        p.name = (p.name === null || p.name === undefined) ? "" : String(p.name);
    }
    try {
        const out = L[slot](p);
        return (typeof out === "string") ? out : "";
    } catch (e) {
        // Libellé d'hôte défaillant : repli sur le défaut ANGLAIS (jamais de
        // barre muette silencieuse).
        try {
            const fb = DEFAULT_LABELS[slot](p);
            return (typeof fb === "string") ? fb : "";
        } catch (e2) {
            return "";
        }
    }
}

/**
 * État visuel du bouton d'envoi : ➤ au repos, ⏹ Stop pendant un tour.
 * @param {boolean} active
 * @param {object} [labels]
 * @returns {{glyph: string, title: string, danger: boolean, active: boolean}}
 */
function sendButtonState(active, labels) {
    const L = mergeLabels(labels);
    const on = !!active;
    return {
        active: on,
        glyph: on ? L.sendActive() : L.sendIdle(),
        title: on ? L.sendActiveTitle() : L.sendIdleTitle(),
        danger: on,
    };
}

/* ── DOM : création / rendu dédoublonné ──────────────────────────────────── */

function createDots(doc, classNames) {
    const dots = doc.createElement("span");
    dots.className = classNames.dots;
    for (let i = 0; i < 3; i++) dots.appendChild(doc.createElement("i"));
    return dots;
}

function createLabel(doc, classNames) {
    const label = doc.createElement("span");
    label.className = classNames.label;
    // Zone LIVE : seuls les points et le libellé sont annoncés, jamais le slot
    // compteur (l'hôte l'y ajoute). `aria-hidden` au repos : rien à annoncer.
    label.setAttribute("role", "status");
    label.setAttribute("aria-live", "polite");
    label.setAttribute("aria-hidden", "true");
    return label;
}

function resolveClassNames(opts) {
    const o = (opts && typeof opts === "object" && opts.classNames) || {};
    return {
        root: o.root || DEFAULT_CLASSES.root,
        dots: o.dots || DEFAULT_CLASSES.dots,
        label: o.label || DEFAULT_CLASSES.label,
        counter: o.counter || DEFAULT_CLASSES.counter,
    };
}

/** Retrouve le nœud libellé d'une barre (classe connue, puis `[role=status]`). */
function findLabel(el, classNames) {
    if (!el || typeof el.querySelector !== "function") return null;
    const cn = classNames || DEFAULT_CLASSES;
    return el.querySelector("." + cn.label) || el.querySelector('[role="status"]');
}

/**
 * Crée une barre d'activité (points animés, libellé live, slot compteur) et
 * l'insère si `mount` est fourni.
 * @param {object} [opts] `{doc, classNames, labels, mount, before, counter, className, id, withCounter}`
 * @returns {{el: Element, dots: Element, label: Element, counter: Element,
 *   set: Function, setText: Function, clear: Function, isActive: Function,
 *   destroy: Function}}
 */
function createStatusLine(opts) {
    const o = opts || {};
    const doc = o.doc || (typeof document !== "undefined" ? document : null);
    if (!doc) throw new TypeError("createStatusLine: no document available");
    const classNames = resolveClassNames(o);
    const el = doc.createElement("div");
    el.className = o.className || classNames.root;
    if (o.id) el.id = String(o.id);
    const dots = createDots(doc, classNames);
    const label = createLabel(doc, classNames);
    el.appendChild(dots);
    el.appendChild(label);
    // Slot compteur : un hôte qui place DÉJÀ son propre compteur ailleurs (et
    // veut un DOM identique à l'ancien) passe `withCounter: false`.
    const counter = (o.withCounter === false) ? null : doc.createElement("span");
    if (counter) {
        counter.className = classNames.counter;
        el.appendChild(counter);
        if (o.counter && counter.appendChild) counter.appendChild(o.counter);
    }

    const mount = o.mount || null;
    if (mount && typeof mount.insertBefore === "function") {
        if (o.before) mount.insertBefore(el, o.before);
        else mount.appendChild(el);
    }

    let lastText = null;
    const setText = (text) => {
        lastText = (text === null || text === undefined) ? null : String(text);
        const changed = applyStatusLine(el, lastText, { classNames: classNames });
        return changed;
    };
    return {
        el,
        dots,
        label,
        counter,
        setText,
        set: (key, params) => setText(activityText(key, params, o.labels)),
        clear: () => setText(null),
        isActive: () => el.classList.contains(ACTIVE_CLASS),
        destroy: () => { if (el.parentNode) el.parentNode.removeChild(el); },
    };
}

/**
 * Applique un libellé à une barre EXISTANTE : texte + `aria-hidden` + classe
 * d'état. Ne touche JAMAIS `style.display`. Rend `false` (sans aucune écriture)
 * quand l'état rendu est déjà le bon — l'hôte peut s'en servir de garde avant
 * republication.
 * @param {Element} el barre d'activité
 * @param {*} text libellé (`null`/`''` = repos : points + libellé masqués)
 * @param {object} [opts] `{classNames, activeClass}`
 * @returns {boolean} true si le DOM a changé
 */
function applyStatusLine(el, text, opts) {
    if (!el) return false;
    const o = opts || {};
    const classNames = resolveClassNames(o);
    const activeClass = o.activeClass || ACTIVE_CLASS;
    const label = findLabel(el, classNames);
    const nextOn = (text !== null && text !== undefined && String(text) !== "");
    const nextText = nextOn ? String(text) : "";
    const nextHidden = nextOn ? null : "true";
    const prevOn = !!(el.classList && el.classList.contains(activeClass));
    const prevText = label ? (label.textContent || "") : "";
    const prevHidden = label && label.getAttribute ? label.getAttribute("aria-hidden") : null;
    if (prevOn === nextOn && prevText === nextText && prevHidden === nextHidden) return false;
    if (label) {
        if (prevText !== nextText) label.textContent = nextText;
        if (nextHidden === null) label.removeAttribute("aria-hidden");
        else label.setAttribute("aria-hidden", nextHidden);
    }
    if (el.classList) {
        if (nextOn) el.classList.add(activeClass);
        else el.classList.remove(activeClass);
    }
    return true;
}

/* ── CSS scopé ───────────────────────────────────────────────────────────── */

const CSS = `
.holaf-chat-statusline {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 11px;
    color: var(--holaf-chat-statusline-text, #9aa0a6);
}
.holaf-chat-statusline__dots { display: none; gap: 3px; flex-shrink: 0; }
.holaf-chat-statusline.on .holaf-chat-statusline__dots { display: inline-flex; }
.holaf-chat-statusline__dots i {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: currentColor;
    animation: holaf-chat-statusline-pulse 1s infinite ease-in-out;
}
.holaf-chat-statusline__dots i:nth-child(2) { animation-delay: .15s; }
.holaf-chat-statusline__dots i:nth-child(3) { animation-delay: .3s; }
.holaf-chat-statusline__label {
    display: none;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.holaf-chat-statusline.on .holaf-chat-statusline__label { display: block; }
.holaf-chat-statusline__counter { margin-left: auto; flex-shrink: 0; }
@keyframes holaf-chat-statusline-pulse {
    0%, 100% { opacity: .25; transform: scale(.8); }
    50% { opacity: 1; transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
    .holaf-chat-statusline__dots i { animation: none; opacity: .8; }
}
`;

let styleNonce = null;
let injectStylesGlobal = true;

function normalizeNonce(value) {
    if (value === null || value === undefined || value === "") return null;
    return String(value);
}

function setStyleNonce(nonce) {
    styleNonce = normalizeNonce(nonce);
}

/** `configure({injectStyles, nonce})` — réglage global des prochaines barres. */
function configure(opts) {
    const o = opts || {};
    if (o.injectStyles !== undefined) injectStylesGlobal = o.injectStyles !== false;
    if (o.nonce !== undefined) setStyleNonce(o.nonce);
}

function getCss() {
    return CSS;
}

/** Injecte la feuille UNE SEULE fois dans le document (idempotent, nonce CSP). */
function ensureCss(doc, nonce, classNames) {
    const d = doc || (typeof document !== "undefined" ? document : null);
    if (!d || typeof d.createElement !== "function") return null;
    const cn = resolveClassNames({ classNames: classNames });
    const id = "holaf-chat-statusline-css";
    if (d.getElementById && d.getElementById(id)) return d.getElementById(id);
    const style = d.createElement("style");
    style.id = id;
    const n = normalizeNonce(nonce) || styleNonce;
    if (n) style.setAttribute("nonce", n);
    style.textContent = CSS;
    const host = d.head || d.documentElement || d.body;
    if (host && host.appendChild) host.appendChild(style);
    void cn;
    return style;
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

const HolafChatStatusLine = Object.freeze({
    VERSION,
    ACTIVITY_KEYS,
    DEFAULT_CLASSES,
    ACTIVE_CLASS,
    DEFAULT_LABELS,
    mergeLabels,
    activityText,
    sendButtonState,
    createStatusLine,
    applyStatusLine,
    findLabel,
    getCss,
    ensureCss,
    setStyleNonce,
    configure,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatStatusLine = HolafChatStatusLine;
}

export {
    VERSION,
    ACTIVITY_KEYS,
    DEFAULT_CLASSES,
    ACTIVE_CLASS,
    DEFAULT_LABELS,
    mergeLabels,
    activityText,
    sendButtonState,
    createStatusLine,
    applyStatusLine,
    findLabel,
    getCss,
    ensureCss,
    setStyleNonce,
    configure,
    HolafChatStatusLine,
};

export default HolafChatStatusLine;

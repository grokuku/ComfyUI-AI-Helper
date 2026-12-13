/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatError · version 0.1.0
 * ───────────────────────────────────────────────────────────────────────────
 * ERREURS DE CHAT : normalisation d'un code, description typée et rendu d'une
 * CARTE en HTML STRING sûr. Un fichier, zéro dépendance, zéro DOM requis.
 *
 * Codes CANONIQUES (contrat gelé) :
 *   stream_idle    le flux s'est tu (silence dépassé)          → retryable
 *   stream_network erreur réseau / flux interrompu             → retryable
 *   http_error     le serveur a répondu un statut d'erreur     → retryable
 *   llm_error      le backend a signalé une erreur de génération → retryable
 *   turn_aborted   abandon VOLONTAIRE de l'utilisateur        → NON retryable
 *   unknown        tout autre code (jamais perdu : le code brut reste exposé)
 *
 * Règle : un code INCONNU n'est jamais assimilé à une erreur réessayable ni à
 * une erreur fatale — il est signalé comme inconnu (`kind`, `code` bruts
 * conservés) et décrit par le message réel remonté par l'hôte.
 *
 * SÛRETÉ du rendu : le titre, le message et le libellé d'action sont ÉCHAPPÉS
 * (& < > " '), aucun attribut ne vient du texte d'erreur, aucune balise n'est
 * prise dans les données. `renderErrorCard` ne produit que les balises écrites
 * ici. Le bouton d'action est DÉSACTIVÉ par défaut (`disabled`) : l'hôte doit
 * l'activer explicitement (`action: { enabled: true }`).
 *
 * Libellés : ANGLAIS par défaut, INJECTABLES (aucune clé i18n).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Codes canoniques reconnus. */
const ERROR_CODES = Object.freeze([
    "stream_idle",
    "stream_network",
    "http_error",
    "llm_error",
    "turn_aborted",
    "unknown",
]);

/** Alias fréquents → code canonique (aucun alias ne crée de code nouveau). */
const CODE_ALIASES = Object.freeze({
    idle: "stream_idle",
    stream_timeout: "stream_idle",
    llm_idle_timeout: "stream_idle",
    timeout: "stream_idle",
    network: "stream_network",
    network_error: "stream_network",
    stream_error: "stream_network",
    http: "http_error",
    llm: "llm_error",
    turn_error: "llm_error",
    aborted: "turn_aborted",
    abort: "turn_aborted",
});

/** Nature et réessayabilité par code canonique. */
const CODE_KINDS = Object.freeze({
    stream_idle: Object.freeze({ kind: "idle", retryable: true }),
    stream_network: Object.freeze({ kind: "network", retryable: true }),
    http_error: Object.freeze({ kind: "http", retryable: true }),
    llm_error: Object.freeze({ kind: "llm", retryable: true }),
    turn_aborted: Object.freeze({ kind: "aborted", retryable: false }),
    unknown: Object.freeze({ kind: "unknown", retryable: false }),
});

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    title: Object.freeze({
        stream_idle: "No response from the model",
        stream_network: "Connection lost",
        http_error: "Server error",
        llm_error: "Generation failed",
        turn_aborted: "Turn aborted",
        unknown: "Unexpected error",
    }),
    message: Object.freeze({
        stream_idle: () => "The model stopped sending data.",
        stream_network: () => "The stream was interrupted.",
        http_error: (params) => (params.status ? "The server answered HTTP " + params.status + "." : "The server answered an error."),
        llm_error: () => "The model reported an error.",
        turn_aborted: () => "The turn was aborted.",
        unknown: () => "An unexpected error occurred.",
    }),
    retry: "Retry",
});

/* ── Utilitaires ─────────────────────────────────────────────────────────── */

function toText(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    try { return String(value); } catch (e) { return ""; }
}

/**
 * Échappe un texte pour insertion dans du HTML (contenu ET attribut) :
 * & < > " ' . Aucune donnée d'erreur ne peut donc ouvrir une balise, fermer un
 * attribut ou injecter un handler.
 * @param {*} value
 * @returns {string}
 */
function escapeHtml(value) {
    return toText(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Code canonique d'une erreur : code brut connu ou alias → code canonique,
 * tout le reste → "unknown" (le code BRUT reste exposé par `describeError`).
 * @param {*} code
 * @returns {string}
 */
function normalizeCode(code) {
    const raw = toText(code).trim().toLowerCase();
    if (!raw) return "unknown";
    if (ERROR_CODES.indexOf(raw) !== -1) return raw;
    const alias = CODE_ALIASES[raw];
    return (alias && ERROR_CODES.indexOf(alias) !== -1) ? alias : "unknown";
}

/**
 * Message affichable d'une erreur : corps serveur (`data.error`) puis message
 * local, sinon "". Ne lève jamais et ne sérialise jamais un objet en
 * « [object Object] ».
 * @param {*} err
 * @returns {string}
 */
function errorMessage(err) {
    if (!err) return "";
    if (typeof err === "string") return err;
    const data = err.data;
    if (data && typeof data === "object" && data.error !== null && data.error !== undefined && data.error !== "") {
        return toText(data.error);
    }
    if (err.message !== null && err.message !== undefined) return toText(err.message);
    return "";
}

function pickLabel(value, params, fallback) {
    if (typeof value === "function") {
        try {
            const out = value(params);
            if (typeof out === "string" && out !== "") return out;
        } catch (e) { /* repli défaut */ }
        return fallback;
    }
    if (typeof value === "string" && value !== "") return value;
    return fallback;
}

/**
 * Description typée d'une erreur de chat.
 * @param {*} err erreur (objet `{code, message, data}` ou chaîne)
 * @param {object} [labels] mapping injecté `{title:{code}, message:{code}, retry}`
 * @returns {{code: string, rawCode: string, kind: string, title: string,
 *   message: string, retryable: boolean, status: (number|string|null)}}
 */
function describeError(err, labels) {
    const L = (labels && typeof labels === "object") ? labels : {};
    const titles = (L.title && typeof L.title === "object") ? L.title : {};
    const messages = (L.message && typeof L.message === "object") ? L.message : {};
    const rawCode = toText(err && typeof err === "object" ? err.code : toText(err)).trim();
    const code = normalizeCode(rawCode);
    const kind = CODE_KINDS[code] || CODE_KINDS.unknown;
    const status = (err && typeof err === "object" && err.status !== undefined && err.status !== null) ? err.status : null;
    const params = { code: code, rawCode: rawCode, kind: kind.kind, status: status, message: errorMessage(err) };
    const titleDefault = DEFAULT_LABELS.title[code] || DEFAULT_LABELS.title.unknown;
    const messageDefault = (DEFAULT_LABELS.message[code] || DEFAULT_LABELS.message.unknown)(params);
    let message = pickLabel(messages[code], params, messageDefault);
    // Le message RÉEL remonté par l'hôte prime sur le message générique (il
    // porte le statut HTTP, le seuil d'inactivité, la panne exacte) — mais
    // seulement pour un code identifié : pour "unknown" il EST le message.
    const real = params.message;
    if (real !== "") message = real;
    return {
        code: code,
        rawCode: rawCode,
        kind: kind.kind,
        title: pickLabel(titles[code], params, titleDefault),
        message: message,
        retryable: kind.retryable,
        status: status,
    };
}

/* ── Rendu HTML string ───────────────────────────────────────────────────── */

/**
 * Carte d'erreur en HTML STRING sûr (tout est échappé).
 * @param {*} err
 * @param {object} [opts]
 *   labels  : `{title:{...}, message:{...}, retry}` (défauts anglais)
 *   action  : `false` = aucun bouton ; `{label?, enabled?, attribute?}` —
 *             `enabled` FAUX par défaut (bouton rendu mais `disabled`).
 *   className / id / attrs : surcharge de la racine (valeurs échappées).
 * @returns {string}
 */
function renderErrorCard(err, opts) {
    const o = (opts && typeof opts === "object") ? opts : {};
    const info = describeError(err, o.labels);
    const extra = toText(o.className).trim();
    const classes = "holaf-chat-error" + (extra ? " " + extra : "");
    const idAttr = toText(o.id) ? ' id="' + escapeHtml(o.id) + '"' : "";
    const action = (o.action === false) ? null : (o.action && typeof o.action === "object" ? o.action : {});
    let actionsHtml = "";
    if (action) {
        const label = (action.labels && typeof action.labels === "object" && action.labels.retry)
            ? action.labels.retry
            : ((o.labels && typeof o.labels === "object" && o.labels.retry) ? o.labels.retry : DEFAULT_LABELS.retry);
        const labelText = pickLabel(label, {}, DEFAULT_LABELS.retry);
        const enabled = action.enabled === true && info.retryable === true;
        const attr = escapeHtml(toText(action.attribute) || "data-holaf-chat-error-action");
        actionsHtml = '<div class="holaf-chat-error__actions">'
            + '<button type="button" class="holaf-chat-error__retry" ' + attr + '="retry"'
            + (enabled ? "" : " disabled")
            + ">" + escapeHtml(action.label !== undefined ? action.label : labelText) + "</button>"
            + "</div>";
    }
    return '<div class="' + escapeHtml(classes) + '" role="alert" data-error-code="' + escapeHtml(info.code) + '"'
        + ' data-error-kind="' + escapeHtml(info.kind) + '"' + idAttr + ">"
        + '<div class="holaf-chat-error__title">' + escapeHtml(info.title) + "</div>"
        + '<div class="holaf-chat-error__message">' + escapeHtml(info.message) + "</div>"
        + actionsHtml
        + "</div>";
}

/* ── CSS scopé (optionnel : l'hôte peut fournir le sien) ─────────────────── */

const CSS = `
.holaf-chat-error {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 10px;
    border: 1px solid var(--holaf-chat-error-border, #7f1d1d);
    border-radius: 6px;
    background: var(--holaf-chat-error-bg, rgba(127, 29, 29, 0.12));
    color: var(--holaf-chat-error-text, #fca5a5);
    font-size: 12px;
    line-height: 1.4;
}
.holaf-chat-error__title { font-weight: 600; }
.holaf-chat-error__message { white-space: pre-wrap; word-break: break-word; }
.holaf-chat-error__actions { display: flex; gap: 6px; margin-top: 2px; }
.holaf-chat-error__retry {
    font: inherit;
    padding: 2px 8px;
    border-radius: 4px;
    border: 1px solid currentColor;
    background: transparent;
    color: inherit;
    cursor: pointer;
}
.holaf-chat-error__retry[disabled] { opacity: .5; cursor: default; }
`;

let styleNonce = null;

function setStyleNonce(nonce) {
    styleNonce = (nonce === null || nonce === undefined || nonce === "") ? null : String(nonce);
}

function getCss() {
    return CSS;
}

/** Injecte la feuille UNE SEULE fois dans le document (idempotent, nonce CSP). */
function ensureCss(doc, nonce) {
    const d = doc || (typeof document !== "undefined" ? document : null);
    if (!d || typeof d.createElement !== "function") return null;
    const id = "holaf-chat-error-css";
    if (d.getElementById && d.getElementById(id)) return d.getElementById(id);
    const style = d.createElement("style");
    style.id = id;
    const n = (nonce === null || nonce === undefined || nonce === "") ? styleNonce : String(nonce);
    if (n) style.setAttribute("nonce", n);
    style.textContent = CSS;
    const host = d.head || d.documentElement || d.body;
    if (host && host.appendChild) host.appendChild(style);
    return style;
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

const HolafChatError = Object.freeze({
    VERSION,
    ERROR_CODES,
    CODE_ALIASES,
    CODE_KINDS,
    DEFAULT_LABELS,
    escapeHtml,
    normalizeCode,
    errorMessage,
    describeError,
    renderErrorCard,
    getCss,
    ensureCss,
    setStyleNonce,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatError = HolafChatError;
}

export {
    VERSION,
    ERROR_CODES,
    CODE_ALIASES,
    CODE_KINDS,
    DEFAULT_LABELS,
    escapeHtml,
    normalizeCode,
    errorMessage,
    describeError,
    renderErrorCard,
    getCss,
    ensureCss,
    setStyleNonce,
    HolafChatError,
};

export default HolafChatError;

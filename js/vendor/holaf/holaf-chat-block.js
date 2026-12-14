/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatBlock · version 0.1.0
 * ───────────────────────────────────────────────────────────────────────────
 * BLOCS NON TEXTUELS d'un fil de chat : IMAGE, FICHIER, CAPTURE D'ÉCRAN,
 * ACCUSÉ DE RÉCEPTION. Un seul fichier, zéro dépendance, aucun réseau.
 *
 *   • CŒUR PUR : `categorizeAttachment(file|meta)` → image|pdf|audio|video|
 *     text|other (le MIME prime, l'extension dépannage) et `formatBytes(bytes,
 *     locale)` → « 1,2 Mo » / « 1.2 MB » (1 Ko = 1024 o, une décimale).
 *   • RENDU DOM : chaque bloc est un élément construit par la brique, classé
 *     par `classNames` INJECTÉ et rempli en `textContent` — aucun innerHTML,
 *     aucune donnée d'hôte ne peut ouvrir une balise.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE LA BRIQUE NE FAIT PAS (assumé)
 * ─────────────────────────────────────────────────────────────────────────────
 *   • AUCUNE visionneuse (lightbox) : le bloc expose `onOpen` et l'hôte y
 *     branche ce qu'il veut (HolafLightbox, navigation, rien du tout).
 *   • AUCUN téléchargement : le bloc pose un lien `<a download>` vers `href`
 *     (défaut : la source de l'image). Aucun octet n'est lu ni écrit ici.
 *   • AUCUN envoi / upload : la brique REND ce que l'hôte lui donne.
 *   • AUCUNE persistance, aucune clé i18n : les libellés sont injectés en
 *     ANGLAIS par défaut.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LIBELLÉS (anglais par défaut, INJECTABLES)
 * ─────────────────────────────────────────────────────────────────────────────
 *   labels = {
 *     download:     "Download",            // lien de téléchargement
 *     open:         "Open",                // nom accessible du bouton d'ouverture
 *     imageFailed:  "Image unavailable",   // vignette en erreur (placeholder)
 *     sizeUnknown:  "Unknown size",        // taille absente d'un fichier
 *     nameFallback: "file",                // nom d'un fichier sans nom
 *     ack:          "Done",                // texte d'accusé par défaut
 *     screenshot:   "Screenshot",          // nom d'une capture sans `name`
 *   }
 *   Une valeur absente, vide ou non-chaîne retombe sur le défaut anglais.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CSS (optionnel, scopé)
 * ─────────────────────────────────────────────────────────────────────────────
 *   getCss() / ensureCss(doc, nonce) / configure({injectStyles, nonce}).
 *   Les blocs sont lisibles SANS la feuille (l'hôte qui a déjà son style pose
 *   `injectStyles: false` et fournit ses propres `classNames`).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Catégories canoniques d'une pièce jointe. */
const CATEGORIES = Object.freeze(["image", "pdf", "audio", "video", "text", "other"]);

/** Unités d'octets par langue (1 Ko = 1024 o). */
const BYTE_UNITS = Object.freeze({
    en: Object.freeze(["B", "KB", "MB", "GB", "TB", "PB"]),
    fr: Object.freeze(["o", "Ko", "Mo", "Go", "To", "Po"]),
});

/** Extensions considérées comme du TEXTE (l'extension dépanne un MIME absent). */
const TEXT_EXTENSIONS = Object.freeze([
    "txt", "md", "markdown", "json", "csv", "tsv", "log", "xml", "yml", "yaml",
    "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "sh",
    "ini", "cfg", "toml", "sql",
]);

/** Glyphe court par catégorie (texte, aucune icône externe). */
const CATEGORY_GLYPHS = Object.freeze({
    image: "IMG",
    pdf: "PDF",
    audio: "AUD",
    video: "VID",
    text: "TXT",
    other: "FILE",
});

/** Classes par défaut (surchargables une par rôle). */
const DEFAULT_CLASS_NAMES = Object.freeze({
    root: "holaf-chat-block",
    image: "holaf-chat-block--image",
    file: "holaf-chat-block--file",
    ack: "holaf-chat-block--ack",
    screenshot: "holaf-chat-block--screenshot",
    failed: "holaf-chat-block--failed",
    open: "holaf-chat-block__open",
    thumb: "holaf-chat-block__thumb",
    placeholder: "holaf-chat-block__placeholder",
    caption: "holaf-chat-block__caption",
    name: "holaf-chat-block__name",
    size: "holaf-chat-block__size",
    url: "holaf-chat-block__url",
    download: "holaf-chat-block__download",
    icon: "holaf-chat-block__icon",
    body: "holaf-chat-block__body",
    ackText: "holaf-chat-block__ack-text",
});

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    download: "Download",
    open: "Open",
    imageFailed: "Image unavailable",
    sizeUnknown: "Unknown size",
    nameFallback: "file",
    ack: "Done",
    screenshot: "Screenshot",
});

/* ═══════════════════════════════════════════════════════════════════════════
 * CŒUR PUR
 * ═════════════════════════════════════════════════════════════════════════ */

/** Texte sûr (jamais "null"/"undefined"/"[object Object]"). */
function toText(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    try { return String(value); } catch (e) { return ""; }
}

/** Libellé injecté : chaîne non vide, sinon défaut anglais. */
function labelText(labels, key) {
    const fallback = DEFAULT_LABELS[key] || "";
    const value = (labels && typeof labels === "object") ? labels[key] : undefined;
    if (typeof value !== "string") return fallback;
    return value === "" ? fallback : value;
}

/** Extension en minuscules d'un nom de fichier ("" si absente). */
function extensionOf(name) {
    const base = toText(name);
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot === base.length - 1) return "";
    return base.slice(dot + 1).toLowerCase();
}

/**
 * MIME et nom d'une pièce jointe, quelle que soit sa forme :
 * `File`/`Blob` ({type, name}), objet nu ({mime|type, name|filename}).
 * @param {*} attachment
 * @returns {{mime: string, name: string, size: number}}
 */
function attachmentMeta(attachment) {
    const a = (attachment && typeof attachment === "object") ? attachment : {};
    const mime = toText(a.mime !== undefined ? a.mime : a.type).toLowerCase();
    let name = toText(a.name !== undefined ? a.name : a.filename);
    if (!name && typeof a.fileName === "string") name = a.fileName;
    let size = parseInt(a.size, 10);
    if (!isFinite(size) || size < 0) size = 0;
    return { mime: mime, name: name, size: size };
}

/**
 * Catégorie d'affichage d'une pièce jointe : `image|pdf|audio|video|text|other`.
 *
 * RÈGLES (mêmes que la brique HolafChatComposer, sauf `other` au lieu de
 * `file` — aucune importation croisée, la table est recopiée volontairement) :
 *   1. `image/`, `audio/`, `video/` du MIME ;
 *   2. `application/pdf` (ou extension `pdf`) ;
 *   3. `text/*`, ou un MIME `*+json` (suffixe structuré) ;
 *   4. l'EXTENSION pour le texte (un fichier sans type reste lisible) ;
 *   5. tout le reste → `other`.
 *
 * @param {*} attachment File/Blob ou objet `{mime|type, name|filename}`
 * @returns {string} catégorie
 */
function categorizeAttachment(attachment) {
    const meta = attachmentMeta(attachment);
    const type = meta.mime;
    const ext = extensionOf(meta.name);
    if (type.indexOf("image/") === 0) return "image";
    if (type.indexOf("audio/") === 0) return "audio";
    if (type.indexOf("video/") === 0) return "video";
    if (type === "application/pdf" || ext === "pdf") return "pdf";
    if (type.indexOf("text/") === 0) return "text";
    if (type.indexOf("+") !== -1 && type.indexOf("json") !== -1) return "text";
    if (TEXT_EXTENSIONS.indexOf(ext) !== -1) return "text";
    return "other";
}

/** Langue d'unités à utiliser (`fr*` → o/Ko/Mo, tout le reste → B/KB/MB). */
function unitFamily(locale) {
    const tag = toText(locale).toLowerCase();
    return tag.indexOf("fr") === 0 ? "fr" : "en";
}

/**
 * Taille lisible : `formatBytes(1234567, "fr")` → `"1,2 Mo"`,
 * `formatBytes(1234567, "en")` → `"1.2 MB"`.
 *
 * 1 Ko = 1024 o, unité la plus haute tenable, UNE décimale au-delà de l'octet
 * (trailing `,0`/`.0` supprimé). Une valeur absente, non numérique ou négative
 * vaut 0 octet ; les octets eux-mêmes sont arrondis (`1.6` → `2 B`).
 *
 * @param {*} bytes nombre d'octets
 * @param {string} [locale] `"fr"`, `"fr-FR"`, `"en-US"`… (défaut : `"en"`)
 * @returns {string}
 */
function formatBytes(bytes, locale) {
    const family = unitFamily(locale);
    const units = BYTE_UNITS[family];
    const separator = family === "fr" ? "," : ".";
    let value = Number(bytes);
    if (!isFinite(value) || value < 0) value = 0;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value = value / 1024;
        index++;
    }
    if (index === 0) return Math.round(value) + " " + units[0];
    const rounded = Math.round(value * 10) / 10;
    const text = (Math.round(rounded) === rounded)
        ? String(Math.round(rounded))
        : String(rounded).replace(".", separator);
    return text + " " + units[index];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * DOM — utilitaires
 * ═════════════════════════════════════════════════════════════════════════ */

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

/** Document propriétaire (ou document courant) d'un nœud. */
function documentOf(el) {
    if (el && el.ownerDocument) return el.ownerDocument;
    return (typeof document !== "undefined") ? document : null;
}

/** Crée un élément avec classe + texte sûr (jamais d'innerHTML). */
function make(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = toText(text);
    return el;
}

/** Ajoute les classes d'un nom multiple (`"a b"`). */
function addClasses(el, names) {
    if (!el || !el.classList || !names) return;
    toText(names).split(/\s+/).forEach((name) => { if (name) el.classList.add(name); });
}

/** Appelle `onOpen` sans jamais casser le rendu (un hôte qui lève est ignoré). */
function callOpen(onOpen, payload) {
    if (typeof onOpen !== "function") return false;
    try { onOpen(payload); return true; } catch (e) { return false; }
}

/** Lien de téléchargement (href par défaut : la source). */
function makeDownload(doc, names, labels, href, name) {
    const link = make(doc, "a", names.download, labelText(labels, "download"));
    if (href) {
        link.setAttribute("href", href);
        link.setAttribute("download", name ? toText(name) : "");
    } else {
        // Pas de source : le lien est ANNONCÉ mais inerte (jamais un 404 muet).
        link.setAttribute("aria-disabled", "true");
    }
    return link;
}

/**
 * Injecte la feuille UNE fois pour un bloc (idempotent). `injectStyles: false`
 * par appel, ou `configure({injectStyles:false})` en global, la désactive pour
 * un hôte qui a déjà son propre style.
 * @param {object} [opts] options du bloc
 * @param {Document} doc
 * @returns {Element|null} l'élément <style> (ou null si désactivé)
 */
function maybeInjectStyles(opts, doc) {
    const o = opts || {};
    if (o.injectStyles === false) return null;
    if (!injectStylesGlobal) return null;
    return ensureCss(doc, o.nonce);
}

/** Premier ENFANT ayant ce nom de balise (pas de sélecteur construit). */
function findChildTag(el, tagName) {
    if (!el || !el.children) return null;
    const wanted = String(tagName).toUpperCase();
    for (let i = 0; i < el.children.length; i++) {
        const child = el.children[i];
        if (child.tagName && child.tagName.toUpperCase() === wanted) return child;
    }
    return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * DOM — blocs
 * ═════════════════════════════════════════════════════════════════════════ */

/**
 * BLOC IMAGE : vignette cliquable + téléchargement + placeholder d'erreur.
 *
 * ```
 * <figure class="holaf-chat-block holaf-chat-block--image">
 *   <button class="…__open" type="button" aria-label="Open <name>"><img …></button>
 *   <figcaption class="…__caption">
 *     <span class="…__name">…</span><a class="…__download" download>Download</a>
 *   </figcaption>
 * </figure>
 * ```
 * L'image est `loading="lazy"` + `decoding="async"`. En cas d'erreur de
 * chargement, elle est REMPLACÉE par un placeholder (`…__placeholder`,
 * classe `…--failed` sur la racine) qui dit `labels.imageFailed` : aucune
 * vignette cassée, aucun texte trompeur.
 *
 * @param {object} options `{src, alt, name, href?, labels?, classNames?, doc?, onOpen?}`
 * @returns {Element|null}
 */
function createImageBlock(options) {
    const o = options || {};
    const doc = o.doc || documentOf(null);
    if (!doc || typeof doc.createElement !== "function") return null;
    const names = resolveClassNames(o.classNames);
    const labels = o.labels || {};
    const src = toText(o.src);
    const name = toText(o.name);
    const alt = (o.alt !== undefined && o.alt !== null && o.alt !== "") ? toText(o.alt) : name;
    maybeInjectStyles(o, doc);

    const root = make(doc, "figure", names.root);
    addClasses(root, names.image);

    const open = make(doc, "button", names.open);
    open.setAttribute("type", "button");
    open.setAttribute("aria-label", labelText(labels, "open") + (name ? " " + name : ""));
    if (!src) open.setAttribute("aria-disabled", "true");

    const img = make(doc, "img", names.thumb);
    if (src) img.setAttribute("src", src);
    img.setAttribute("alt", alt);
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
    open.appendChild(img);

    // Erreur de chargement : placeholder explicite, l'image est retirée du
    // document (aucune icône cassée, aucun texte trompeur).
    const fail = () => {
        if (!img.parentNode) return;
        const placeholder = make(doc, "span", names.placeholder, labelText(labels, "imageFailed"));
        img.parentNode.insertBefore(placeholder, img);
        img.parentNode.removeChild(img);
        addClasses(root, names.failed);
        root.setAttribute("data-failed", "1");
    };
    img.addEventListener("error", fail);

    open.addEventListener("click", (ev) => {
        if (ev && ev.preventDefault) ev.preventDefault();
        callOpen(o.onOpen, { type: "image", src: src, name: name, element: root, event: ev });
    });

    const caption = make(doc, "figcaption", names.caption);
    caption.appendChild(make(doc, "span", names.name, name));
    caption.appendChild(makeDownload(doc, names, labels, o.href !== undefined ? o.href : src, name));

    root.appendChild(open);
    root.appendChild(caption);
    return root;
}

/**
 * BLOC FICHIER : carte (icône de catégorie + nom + taille + téléchargement).
 *
 * ```
 * <div class="holaf-chat-block holaf-chat-block--file" data-category="pdf">
 *   <span class="…__icon" aria-hidden="true">PDF</span>
 *   <span class="…__body"><span class="…__name">a.pdf</span>
 *     <span class="…__size">1.2 MB</span></span>
 *   <a class="…__download" download>Download</a>
 * </div>
 * ```
 * @param {object} options `{name, size, mime?, href?, labels?, classNames?, locale?, doc?, onOpen?}`
 * @returns {Element|null}
 */
function createFileBlock(options) {
    const o = options || {};
    const doc = o.doc || documentOf(null);
    if (!doc || typeof doc.createElement !== "function") return null;
    const names = resolveClassNames(o.classNames);
    const labels = o.labels || {};
    const name = toText(o.name);
    const category = categorizeAttachment({ mime: o.mime, name: name });
    const hasSize = (o.size !== undefined && o.size !== null && isFinite(Number(o.size)) && Number(o.size) >= 0);
    maybeInjectStyles(o, doc);

    const root = make(doc, "div", names.root);
    addClasses(root, names.file);
    root.setAttribute("data-category", category);

    const icon = make(doc, "span", names.icon, CATEGORY_GLYPHS[category] || CATEGORY_GLYPHS.other);
    icon.setAttribute("aria-hidden", "true");

    const body = make(doc, "span", names.body);
    body.appendChild(make(doc, "span", names.name, name || labelText(labels, "nameFallback")));
    body.appendChild(make(doc, "span", names.size,
        hasSize ? formatBytes(Number(o.size), o.locale) : labelText(labels, "sizeUnknown")));

    root.appendChild(icon);
    root.appendChild(body);
    root.appendChild(makeDownload(doc, names, labels, o.href, name));

    if (typeof o.onOpen === "function") {
        root.addEventListener("click", (ev) => {
            if (ev && ev.target && ev.target.tagName === "A") return; // le lien garde son geste
            callOpen(o.onOpen, { type: "file", name: name, mime: toText(o.mime), category: category, element: root, event: ev });
        });
    }
    return root;
}

/**
 * BLOC ACCUSÉ : bulle discrète (role=`note`) portant un texte court.
 * @param {object} options `{text?, labels?, classNames?, doc?}`
 * @returns {Element|null}
 */
function createAckBlock(options) {
    const o = options || {};
    const doc = o.doc || documentOf(null);
    if (!doc || typeof doc.createElement !== "function") return null;
    const names = resolveClassNames(o.classNames);
    const labels = o.labels || {};
    const text = (o.text === undefined || o.text === null || toText(o.text) === "")
        ? labelText(labels, "ack") : toText(o.text);
    maybeInjectStyles(o, doc);
    const root = make(doc, "div", names.root);
    addClasses(root, names.ack);
    root.setAttribute("role", "note");
    root.appendChild(make(doc, "span", names.ackText, text));
    return root;
}

/**
 * BLOC CAPTURE D'ÉCRAN : une image + l'URL de la page d'origine.
 * `name` par défaut : `labels.screenshot`. L'ouverture est déléguée à `onOpen`.
 * @param {object} options `{src, url?, name?, labels?, classNames?, doc?, onOpen?}`
 * @returns {Element|null}
 */
function createScreenshotBlock(options) {
    const o = options || {};
    const names = resolveClassNames(o.classNames);
    const labels = o.labels || {};
    const name = (o.name !== undefined && o.name !== null && toText(o.name) !== "")
        ? toText(o.name) : labelText(labels, "screenshot");
    const root = createImageBlock(Object.assign({}, o, { name: name }));
    if (!root) return null;
    addClasses(root, names.screenshot);
    root.setAttribute("data-block", "screenshot");
    const url = toText(o.url);
    if (url) {
        const urlEl = make(root.ownerDocument, "span", names.url, url);
        const caption = findChildTag(root, "figcaption");
        if (caption) caption.appendChild(urlEl);
        else root.appendChild(urlEl);
        root.setAttribute("data-url", url);
    }
    return root;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * CSS (optionnel, scopé)
 * ═════════════════════════════════════════════════════════════════════════ */

const CSS = `
.holaf-chat-block {
    --holaf-chat-block-radius: 8px;
    --holaf-chat-block-border: #3a3a40;
    --holaf-chat-block-bg: #1e1e22;
    --holaf-chat-block-fg: #e2e8f0;
    --holaf-chat-block-muted: #98a2b3;
    --holaf-chat-block-accent: #86efac;
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 0;
    color: var(--holaf-chat-block-fg);
    font-size: 12px;
    line-height: 1.4;
}
.holaf-chat-block--image,
.holaf-chat-block--screenshot {
    flex-direction: column;
    align-items: flex-start;
    max-width: 320px;
}
.holaf-chat-block__open {
    padding: 0;
    border: 1px solid var(--holaf-chat-block-border);
    border-radius: var(--holaf-chat-block-radius);
    background: var(--holaf-chat-block-bg);
    cursor: pointer;
    overflow: hidden;
    display: block;
    max-width: 100%;
}
.holaf-chat-block__thumb {
    display: block;
    max-width: 100%;
    max-height: 220px;
    object-fit: contain;
}
.holaf-chat-block__placeholder {
    display: block;
    padding: 18px 12px;
    color: var(--holaf-chat-block-muted);
    font-size: 11px;
    text-align: center;
}
.holaf-chat-block__caption {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    margin-top: 4px;
    color: var(--holaf-chat-block-muted);
    font-size: 11px;
    word-break: break-word;
}
.holaf-chat-block__name { color: var(--holaf-chat-block-fg); }
.holaf-chat-block__url { font-style: italic; word-break: break-all; }
.holaf-chat-block__download { color: var(--holaf-chat-block-accent); text-decoration: none; }
.holaf-chat-block__download:hover { text-decoration: underline; }
.holaf-chat-block__download[aria-disabled="true"] {
    color: var(--holaf-chat-block-muted);
    pointer-events: none;
}
.holaf-chat-block--file {
    padding: 6px 10px;
    border: 1px solid var(--holaf-chat-block-border);
    border-radius: var(--holaf-chat-block-radius);
    background: var(--holaf-chat-block-bg);
}
.holaf-chat-block__icon {
    flex: 0 0 auto;
    padding: 2px 5px;
    border: 1px solid var(--holaf-chat-block-border);
    border-radius: 4px;
    font-size: 9px;
    letter-spacing: 0.04em;
    color: var(--holaf-chat-block-muted);
}
.holaf-chat-block__body { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; }
.holaf-chat-block__size { color: var(--holaf-chat-block-muted); font-size: 11px; }
.holaf-chat-block--ack {
    align-self: center;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    color: var(--holaf-chat-block-muted);
    font-size: 11px;
}
`;

let styleNonce = null;
let injectStylesGlobal = true;

function normalizeNonce(value) {
    if (value === null || value === undefined || value === "") return null;
    return String(value);
}

/** `configure({injectStyles, nonce})` — réglage global des prochains blocs. */
function configure(opts) {
    const o = opts || {};
    if (o.injectStyles !== undefined) injectStylesGlobal = o.injectStyles !== false;
    if (o.nonce !== undefined) setStyleNonce(o.nonce);
}

/** Fixe le nonce CSP des feuilles injectées. */
function setStyleNonce(nonce) {
    styleNonce = normalizeNonce(nonce);
}

/** Feuille de style de la brique (string, aucun effet de bord). */
function getCss() {
    return CSS;
}

/** Injecte la feuille UNE SEULE fois (idempotent, nonce CSP). */
function ensureCss(doc, nonce) {
    const d = doc || (typeof document !== "undefined" ? document : null);
    if (!d || typeof d.createElement !== "function") return null;
    const id = "holaf-chat-block-css";
    if (typeof d.getElementById === "function") {
        const found = d.getElementById(id);
        if (found) return found;
    }
    const style = d.createElement("style");
    style.id = id;
    const n = normalizeNonce(nonce) || styleNonce;
    if (n) style.setAttribute("nonce", n);
    style.textContent = CSS;
    const host = d.head || d.documentElement || d.body;
    if (host && host.appendChild) host.appendChild(style);
    return style;
}

/** true si les blocs doivent injecter la feuille (réglage global). */
function injectStylesEnabled() {
    return injectStylesGlobal;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Exposition
 * ═════════════════════════════════════════════════════════════════════════ */

const HolafChatBlock = Object.freeze({
    VERSION,
    CATEGORIES,
    BYTE_UNITS,
    TEXT_EXTENSIONS,
    CATEGORY_GLYPHS,
    DEFAULT_CLASS_NAMES,
    DEFAULT_LABELS,
    attachmentMeta,
    categorizeAttachment,
    formatBytes,
    createImageBlock,
    createFileBlock,
    createAckBlock,
    createScreenshotBlock,
    getCss,
    ensureCss,
    configure,
    setStyleNonce,
    injectStylesEnabled,
    resolveClassNames,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatBlock = HolafChatBlock;
}

export {
    VERSION,
    CATEGORIES,
    BYTE_UNITS,
    TEXT_EXTENSIONS,
    CATEGORY_GLYPHS,
    DEFAULT_CLASS_NAMES,
    DEFAULT_LABELS,
    attachmentMeta,
    categorizeAttachment,
    formatBytes,
    createImageBlock,
    createFileBlock,
    createAckBlock,
    createScreenshotBlock,
    getCss,
    ensureCss,
    configure,
    setStyleNonce,
    injectStylesEnabled,
    resolveClassNames,
    HolafChatBlock,
};

export default HolafChatBlock;

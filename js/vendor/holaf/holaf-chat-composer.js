/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatComposer · version 0.1.0
 * ───────────────────────────────────────────────────────────────────────────
 * ZONE DE SAISIE d'un chat : textarea auto-redimensionnée (1…N lignes) +
 * bouton unique ➤/⏹ + tray de pièces jointes. Un fichier, zéro dépendance,
 * aucun accès réseau, aucune clé i18n (libellés ANGLAIS par défaut, injectés).
 *
 * DEUX contrats clavier portés par la brique (uniformisation des trois chats) :
 *   1. `resolveSubmitKey(ev, opts)` — CŒUR PUR, testable sans DOM : rend
 *      `'submit' | 'newline' | 'ignore'` et fixe la règle commune
 *        Entrée            → submit
 *        Maj+Entrée        → newline
 *        Ctrl/Méta+Entrée  → submit (commodité)
 *        Échap             → ignore (la décision appartient à l'hôte)
 *        composition IME   → ignore TOUJOURS (jamais d'envoi pendant une
 *                            composition, y compris le keyCode 229 de Safari
 *                            et le keydown qui suit `compositionend`)
 *        Ctrl+Alt+Entrée   → ignore (AltGr = composition de caractère)
 *   2. Le composer n'utilise AUCUN `<form>` : un seul chemin d'envoi (keydown
 *      + clic partagent la même fonction `submit()`), donc aucun double envoi
 *      possible entre « touche Entrée » et « soumission de formulaire ».
 *
 * PIÈCES JOINTES : la brique ne transporte RIEN. Avec `uploadFile`, elle suit
 * l'état (uploading → done | error) fourni par l'hôte ; SANS `uploadFile`, la
 * sélection reste LOCALE (`status: 'done'`, aucun octet envoyé) et c'est
 * `getAttachments()` que l'hôte interroge. Un hôte sans endpoint d'upload
 * passe `attachments: false` plutôt que d'exposer une fausse promesse.
 *
 * BOUTON : sémantique IDENTIQUE à `sendButtonState` de la brique
 * `HolafChatStatusLine` (➤ au repos, ⏹ Stop pendant un tour, gravité danger).
 * La logique est DUPLIQUÉE ici volontairement : aucune brique n'importe une
 * autre brique. `setBusy(true)` bascule glyphe, titre, aria-label et classe
 * d'arrêt ; le clic devient alors « stop » (`onStop`).
 *
 * CSS : scopé `.holaf-chat-composer*`, exposé par `getCss()`, injectable
 * (`injectStyles: false` par appel, `configure({nonce})`). Variables
 * `--holaf-chat-composer-*` sur la racine — jamais sur `:root`.
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Classes par défaut (surchargables par l'hôte, une par rôle). */
const DEFAULT_CLASSES = Object.freeze({
    root: "holaf-chat-composer",
    tray: "holaf-chat-composer__tray",
    chip: "holaf-chat-composer__chip",
    chipUploading: "holaf-chat-composer__chip--uploading",
    chipError: "holaf-chat-composer__chip--error",
    thumb: "holaf-chat-composer__thumb",
    kind: "holaf-chat-composer__kind",
    name: "holaf-chat-composer__name",
    status: "holaf-chat-composer__status",
    remove: "holaf-chat-composer__remove",
    row: "holaf-chat-composer__row",
    attach: "holaf-chat-composer__attach",
    input: "holaf-chat-composer__input",
    send: "holaf-chat-composer__send",
    sendStop: "holaf-chat-composer__send--stop",
    file: "holaf-chat-composer__file",
    notice: "holaf-chat-composer__notice",
});

/** Catégories canoniques d'une pièce jointe (vignette / icône du tray). */
const CATEGORIES = Object.freeze(["image", "pdf", "audio", "video", "text", "file"]);

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    sendTitle: "Send message",
    stopTitle: "Stop",
    sendGlyph: "➤",
    stopGlyph: "⏹ Stop",
    attach: "Attach file",
    remove: "Remove",
    uploading: "Uploading…",
    uploadFailed: "Upload failed",
    tooManyFiles: "Too many files",
    fileTooLarge: "File too large",
});

/** Bornes par défaut du composer. */
const DEFAULTS = Object.freeze({
    minRows: 1,
    maxRows: 6,
    maxFiles: 10,
    maxFileSize: 25 * 1024 * 1024,
    noticeMs: 4000,
});

/* ── Libellés ────────────────────────────────────────────────────────────── */

function mergeLabels(labels) {
    const L = (labels && typeof labels === "object") ? labels : {};
    const out = {};
    Object.keys(DEFAULT_LABELS).forEach((key) => {
        const value = L[key];
        if (typeof value === "function") { out[key] = value; return; }
        if (typeof value === "string" && value !== "") { out[key] = () => value; return; }
        const fallback = DEFAULT_LABELS[key];
        out[key] = () => fallback;
    });
    return out;
}

/** Résout un libellé sans jamais laisser passer `String(fn)` ni `undefined`. */
function labelText(L, key) {
    const defaults = DEFAULT_LABELS[key] || "";
    try {
        const out = L && typeof L[key] === "function" ? L[key]() : defaults;
        if (typeof out !== "string") return defaults;
        return out === "" ? defaults : out;
    } catch (e) {
        return defaults;
    }
}

/* ── Cœur PUR : décision clavier ─────────────────────────────────────────── */

/**
 * Décide du SORT d'une frappe dans une zone de saisie de chat.
 * Aucune dépendance au DOM : `ev` est n'importe quel objet portant les champs
 * d'un KeyboardEvent (`{key, shiftKey, ctrlKey, metaKey, altKey, isComposing}`).
 *
 * @param {object} ev touche (champs d'un KeyboardEvent)
 * @param {object} [opts] `{submitOnEnter, newlineOnShift, submitOnCtrlMeta,
 *   composing, justEndedComposition}`
 * @returns {"submit"|"newline"|"ignore"}
 */
function resolveSubmitKey(ev, opts) {
    const e = (ev && typeof ev === "object") ? ev : {};
    const o = (opts && typeof opts === "object") ? opts : {};
    const key = (e.key === undefined || e.key === null) ? "" : String(e.key);
    // Composition IME : jamais d'envoi, ni pendant (`isComposing`), ni sur le
    // keydown qui termine la composition (Safari : keyCode 229 + `compositionend`
    // qui précède la touche).
    const composing = e.isComposing === true || e.keyCode === 229
        || o.composing === true || o.justEndedComposition === true;
    if (composing) return "ignore";
    if (key === "Escape" || key === "Esc") return "ignore";
    if (key !== "Enter" && key !== "NumpadEnter") return "ignore";
    const shift = !!e.shiftKey;
    const ctrl = !!e.ctrlKey;
    const meta = !!e.metaKey;
    const alt = !!e.altKey;
    // Ctrl+Alt = AltGr sur beaucoup de dispositions : composition de caractère,
    // donc jamais un envoi.
    if (ctrl && alt) return "ignore";
    if (o.submitOnEnter === false) return "newline";
    if (shift && o.newlineOnShift !== false) return "newline";
    if (ctrl || meta) return (o.submitOnCtrlMeta === false) ? "ignore" : "submit";
    return "submit";
}

/**
 * État visuel du bouton d'envoi — MÊME sémantique que `sendButtonState` de
 * `HolafChatStatusLine` (➤ au repos, ⏹ Stop pendant un tour, `danger`).
 * @param {boolean} active
 * @param {object} [labels]
 * @returns {{active: boolean, glyph: string, title: string, danger: boolean}}
 */
function sendButtonState(active, labels) {
    const L = mergeLabels(labels);
    const on = !!active;
    return {
        active: on,
        glyph: on ? labelText(L, "stopGlyph") : labelText(L, "sendGlyph"),
        title: on ? labelText(L, "stopTitle") : labelText(L, "sendTitle"),
        danger: on,
    };
}

/* ── Pièces jointes : catégorie (pure) ───────────────────────────────────── */

const TEXT_EXTENSIONS = Object.freeze([
    "txt", "md", "markdown", "json", "csv", "tsv", "log", "xml", "yml", "yaml",
    "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "sh",
    "ini", "cfg", "toml", "sql",
]);

function extensionOf(name) {
    const base = String(name === undefined || name === null ? "" : name);
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot === base.length - 1) return "";
    return base.slice(dot + 1).toLowerCase();
}

/**
 * Catégorie d'affichage d'un fichier — `image|pdf|audio|video|text|file`.
 * Le MIME prime, l'extension dépannage (fichiers sans type).
 * @param {string} mime
 * @param {string} [name]
 * @returns {string}
 */
function categorizeFile(mime, name) {
    const type = String(mime === undefined || mime === null ? "" : mime).toLowerCase();
    const ext = extensionOf(name);
    if (type.indexOf("image/") === 0) return "image";
    if (type.indexOf("audio/") === 0) return "audio";
    if (type.indexOf("video/") === 0) return "video";
    if (type === "application/pdf" || ext === "pdf") return "pdf";
    if (type.indexOf("text/") === 0) return "text";
    if (type.indexOf("+") !== -1 && type.indexOf("json") !== -1) return "text";
    if (TEXT_EXTENSIONS.indexOf(ext) !== -1) return "text";
    return "file";
}

/** Libellé court d'une catégorie (pastille du tray, aucune icône externe). */
function categoryLabel(category) {
    switch (category) {
        case "image": return "IMG";
        case "pdf": return "PDF";
        case "audio": return "AUD";
        case "video": return "VID";
        case "text": return "TXT";
        default: return "FILE";
    }
}

/* ── Utilitaires internes ────────────────────────────────────────────────── */

function resolveClassNames(opts) {
    const o = (opts && typeof opts === "object" && opts.classNames) || {};
    const out = {};
    Object.keys(DEFAULT_CLASSES).forEach((key) => {
        const value = o[key];
        out[key] = (typeof value === "string" && value !== "") ? value : DEFAULT_CLASSES[key];
    });
    return out;
}

function setClasses(el, names, on) {
    if (!el || !el.classList) return;
    String(names).split(/\s+/).forEach((name) => {
        if (!name) return;
        if (on) el.classList.add(name);
        else el.classList.remove(name);
    });
}

function clampInt(value, min, max, fallback) {
    const n = parseInt(value, 10);
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function normalizeFileList(list) {
    const out = [];
    if (!list) return out;
    if (typeof list.length === "number") {
        for (let i = 0; i < list.length; i++) {
            if (list[i]) out.push(list[i]);
        }
        return out;
    }
    if (typeof list === "object" && list !== null) out.push(list);
    return out;
}

let attachmentSeed = 0;

function makeId() {
    attachmentSeed += 1;
    return "att" + attachmentSeed;
}

/**
 * Normalise un fichier (File, Blob ou objet nu) en pièce jointe de la brique.
 * @param {object} file
 * @param {string} id
 * @returns {object}
 */
function normalizeAttachment(file, id) {
    const f = (file && typeof file === "object") ? file : {};
    const name = (typeof f.name === "string" && f.name !== "") ? f.name : "file";
    const type = (typeof f.type === "string") ? f.type : "";
    const size = (typeof f.size === "number" && isFinite(f.size) && f.size >= 0) ? f.size : 0;
    return {
        id: id,
        name: name,
        size: size,
        type: type,
        category: categorizeFile(type, name),
        status: "done",
        remoteId: null,
        error: null,
        file: file || null,
    };
}

/* ── DOM ─────────────────────────────────────────────────────────────────── */

function paperclipIcon(doc) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const path = doc.createElementNS(NS, "path");
    path.setAttribute(
        "d",
        "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66"
        + "l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
    );
    svg.appendChild(path);
    return svg;
}

/**
 * Crée une zone de saisie de chat (textarea auto-dimensionnée, bouton unique
 * ➤/⏹, tray de pièces jointes) et la monte dans `mount`.
 *
 * @param {object} options
 *   @param {Element} [options.mount] hôte (appendChild) ; sinon l'hôte prend `element`
 *   @param {object} [options.labels] libellés injectés (défauts anglais)
 *   @param {string} [options.placeholder]
 *   @param {number} [options.maxLength] 0/absent = illimité
 *   @param {boolean|object} [options.attachments] `false` = aucun tray
 *   @param {number} [options.maxFiles] plafond de fichiers (défaut 10)
 *   @param {number} [options.maxFileSize] plafond par fichier en octets
 *   @param {number} [options.minRows] / [options.maxRows] bornes de hauteur
 *   @param {Function} [options.onSubmit] `(text, attachments)` ; rendre `false`
 *     conserve le texte (l'hôte décide ; une exception est traitée pareil)
 *   @param {Function} [options.onStop] appelé quand le bouton est cliqué en ⏹
 *   @param {Function} [options.uploadFile] `(file) => Promise`, optionnel
 *   @param {object} [options.classNames] classes par rôle
 *   @param {string} [options.sendClass] classes ajoutées au bouton d'envoi
 *   @param {string} [options.sendId] id du bouton d'envoi
 *   @param {string} [options.inputClass] classes ajoutées au textarea
 *   @param {boolean} [options.injectStyles] défaut true
 *   @param {object} [options.doc] document hôte
 * @returns {object} handle
 */
function createComposer(options) {
    const o = (options && typeof options === "object") ? options : {};
    const doc = o.doc || (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.createElement !== "function") {
        throw new TypeError("createComposer: no document available");
    }
    const cn = resolveClassNames(o);
    let labels = mergeLabels(o.labels);

    const minRows = clampInt(o.minRows, 1, 20, DEFAULTS.minRows);
    const maxRows = Math.max(minRows, clampInt(o.maxRows, 1, 40, DEFAULTS.maxRows));
    const maxFiles = clampInt(o.maxFiles, 1, 200, DEFAULTS.maxFiles);
    const maxFileSize = (o.maxFileSize === false || o.maxFileSize === null)
        ? null
        : (() => {
            const n = Number(o.maxFileSize);
            return (isFinite(n) && n > 0) ? n : DEFAULTS.maxFileSize;
        })();
    const maxLength = (() => {
        const n = parseInt(o.maxLength, 10);
        return (isFinite(n) && n > 0) ? n : 0;
    })();
    const allowAttachments = o.attachments !== false;
    const noticeMs = clampInt(o.noticeMs, 0, 60000, DEFAULTS.noticeMs);
    const uploadFile = (typeof o.uploadFile === "function") ? o.uploadFile : null;

    const root = doc.createElement("div");
    root.className = cn.root;

    const tray = doc.createElement("div");
    tray.className = cn.tray;
    tray.setAttribute("role", "list");
    tray.hidden = true;

    const row = doc.createElement("div");
    row.className = cn.row;

    let attachBtn = null;
    let fileInput = null;
    if (allowAttachments) {
        attachBtn = doc.createElement("button");
        attachBtn.type = "button";
        attachBtn.className = cn.attach;
        attachBtn.setAttribute("aria-label", labelText(labels, "attach"));
        attachBtn.title = labelText(labels, "attach");
        attachBtn.appendChild(paperclipIcon(doc));
        fileInput = doc.createElement("input");
        fileInput.type = "file";
        fileInput.multiple = true;
        fileInput.className = cn.file;
        fileInput.tabIndex = -1;
        fileInput.setAttribute("aria-hidden", "true");
        fileInput.style.display = "none";
    }

    const input = doc.createElement("textarea");
    input.className = cn.input;
    setClasses(input, o.inputClass || "", true);
    input.rows = minRows;
    input.setAttribute("aria-label", o.placeholder ? String(o.placeholder) : labelText(labels, "sendTitle"));
    input.placeholder = (o.placeholder === undefined || o.placeholder === null) ? "" : String(o.placeholder);
    if (maxLength) input.maxLength = maxLength;

    const sendBtn = doc.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = cn.send;
    setClasses(sendBtn, o.sendClass || "", true);
    if (o.sendId) sendBtn.id = String(o.sendId);

    const noticeEl = doc.createElement("div");
    noticeEl.className = cn.notice;
    noticeEl.setAttribute("role", "status");
    noticeEl.setAttribute("aria-live", "polite");

    if (attachBtn) row.appendChild(attachBtn);
    row.appendChild(input);
    row.appendChild(sendBtn);
    if (allowAttachments) root.appendChild(tray);
    root.appendChild(row);
    if (fileInput) root.appendChild(fileInput);
    root.appendChild(noticeEl);

    if (o.mount && typeof o.mount.appendChild === "function") o.mount.appendChild(root);

    let items = [];
    let busy = false;
    let destroyed = false;
    let composing = false;
    let justEndedComposition = false;
    let noticeTimer = null;
    let compositionTimer = null;
    const uploading = {};

    /* ── Notice (messages du tray) ──────────────────────────────────────── */
    function notify(text, ms) {
        if (!noticeEl) return;
        noticeEl.textContent = (text === undefined || text === null) ? "" : String(text);
        if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
        const delay = (ms === undefined) ? noticeMs : Number(ms);
        if (noticeEl.textContent && isFinite(delay) && delay > 0) {
            noticeTimer = setTimeout(() => { noticeTimer = null; noticeEl.textContent = ""; }, delay);
        }
    }

    /* ── Hauteur auto-bornée ────────────────────────────────────────────── */
    function lineMetrics() {
        const win = doc.defaultView || (typeof window !== "undefined" ? window : null);
        let fontSize = 12;
        let lineHeight = 0;
        let extra = 12;
        try {
            const cs = win && typeof win.getComputedStyle === "function" ? win.getComputedStyle(input) : null;
            if (cs) {
                const fs = parseFloat(cs.fontSize);
                if (isFinite(fs) && fs > 0) fontSize = fs;
                const lh = parseFloat(cs.lineHeight);
                lineHeight = (isFinite(lh) && lh > 0) ? lh : fontSize * 1.4;
                const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
                extra = (isFinite(pad) && pad > 0) ? pad : 12;
            } else {
                lineHeight = fontSize * 1.4;
            }
        } catch (e) {
            lineHeight = fontSize * 1.4;
        }
        return { lineHeight: lineHeight, extra: extra };
    }

    function grow() {
        if (destroyed) return;
        const m = lineMetrics();
        const min = Math.round(m.lineHeight * minRows + m.extra);
        const max = Math.round(m.lineHeight * maxRows + m.extra);
        // Aucune mesure de rendu en environnement sans layout (jsdom) : on
        // laisse la hauteur CSS et on ne casse rien.
        const scroll = Number(input.scrollHeight);
        input.style.height = "";
        input.style.minHeight = min + "px";
        input.style.maxHeight = max + "px";
        if (!isFinite(scroll) || scroll <= 0) return;
        input.style.height = Math.max(min, Math.min(scroll, max)) + "px";
        input.style.overflowY = (scroll > max + 1) ? "auto" : "hidden";
    }

    /* ── Tray de pièces jointes ─────────────────────────────────────────── */
    function thumbFor(item) {
        if (item.category === "image" && item.preview) {
            const img = doc.createElement("img");
            img.className = cn.thumb;
            img.src = String(item.preview);
            img.alt = "";
            img.setAttribute("width", "18");
            img.setAttribute("height", "18");
            return img;
        }
        const kind = doc.createElement("span");
        kind.className = cn.kind;
        kind.textContent = categoryLabel(item.category);
        kind.setAttribute("aria-hidden", "true");
        return kind;
    }

    function renderTray() {
        if (destroyed) return;
        while (tray.firstChild) tray.removeChild(tray.firstChild);
        tray.hidden = items.length === 0;
        if (!attachBtn) return;
        attachBtn.setAttribute("data-count", String(items.length));
        items.forEach((item) => {
            const chip = doc.createElement("div");
            chip.className = cn.chip;
            if (item.status === "uploading") setClasses(chip, cn.chipUploading, true);
            if (item.status === "error") setClasses(chip, cn.chipError, true);
            chip.setAttribute("role", "listitem");
            chip.setAttribute("data-attachment-id", item.id);
            chip.setAttribute("data-status", item.status);
            chip.appendChild(thumbFor(item));

            const name = doc.createElement("span");
            name.className = cn.name;
            name.textContent = item.name;
            chip.appendChild(name);

            if (item.status === "uploading" || item.status === "error") {
                const status = doc.createElement("span");
                status.className = cn.status;
                const text = (item.status === "uploading")
                    ? labelText(labels, "uploading")
                    : (item.error || labelText(labels, "uploadFailed"));
                status.textContent = (item.status === "uploading") ? "…" : "!";
                status.title = text;
                status.setAttribute("aria-label", text);
                chip.appendChild(status);
            }

            const remove = doc.createElement("button");
            remove.type = "button";
            remove.className = cn.remove;
            remove.textContent = "×";
            remove.title = labelText(labels, "remove");
            remove.setAttribute("aria-label", labelText(labels, "remove") + " " + item.name);
            remove.setAttribute("data-remove-id", item.id);
            chip.appendChild(remove);

            tray.appendChild(chip);
        });
    }

    function getAttachments() {
        return items.map((item) => {
            const copy = {};
            Object.keys(item).forEach((key) => { copy[key] = item[key]; });
            return copy;
        });
    }

    function removeAttachment(id) {
        const key = (id === undefined || id === null) ? "" : String(id);
        const before = items.length;
        items = items.filter((item) => item.id !== key);
        if (items.length === before) return false;
        delete uploading[key];
        renderTray();
        return true;
    }

    function startUpload(item, file) {
        if (!uploadFile) { item.status = "done"; return; }
        item.status = "uploading";
        let promise = null;
        try { promise = uploadFile(file); }
        catch (err) { promise = Promise.reject(err); }
        uploading[item.id] = true;
        Promise.resolve(promise).then((result) => {
            if (destroyed || !uploading[item.id]) return;
            delete uploading[item.id];
            item.status = "done";
            item.remoteId = (result && typeof result === "object")
                ? (result.id === undefined ? null : result.id)
                : (result === undefined ? null : result);
            if (result && typeof result === "object" && typeof result.preview === "string") {
                item.preview = result.preview;
            }
            renderTray();
        }).catch((err) => {
            if (destroyed || !uploading[item.id]) return;
            delete uploading[item.id];
            item.status = "error";
            item.error = (err && err.message) ? String(err.message) : labelText(labels, "uploadFailed");
            renderTray();
            notify(item.error);
        });
    }

    /**
     * Ajoute des fichiers (File, FileList ou tableau) en respectant les
     * plafonds. Rend la liste des pièces jointes RÉELLEMENT acceptées.
     * @param {*} list
     * @returns {object[]}
     */
    function addFiles(list) {
        if (!allowAttachments || destroyed) return [];
        const files = normalizeFileList(list);
        const accepted = [];
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            if (items.length >= maxFiles) {
                notify(labelText(labels, "tooManyFiles") + " (" + maxFiles + ")");
                break;
            }
            const size = (file && typeof file.size === "number") ? file.size : 0;
            if (maxFileSize && size > maxFileSize) {
                notify(labelText(labels, "fileTooLarge") + ": " + String((file && file.name) || ""));
                continue;
            }
            const item = normalizeAttachment(file, makeId());
            if (item.category === "image" && file && typeof URL !== "undefined"
                && typeof URL.createObjectURL === "function" && typeof file === "object"
                && typeof file.slice === "function") {
                try { item.preview = URL.createObjectURL(file); } catch (e) { item.preview = null; }
            }
            items.push(item);
            accepted.push(item);
            startUpload(item, file);
        }
        renderTray();
        return accepted;
    }

    /* ── Bouton d'envoi (➤ / ⏹) ─────────────────────────────────────────── */
    function applyButton() {
        const state = sendButtonState(busy, labels);
        sendBtn.textContent = state.glyph;
        sendBtn.title = state.title;
        sendBtn.setAttribute("aria-label", state.title);
        sendBtn.setAttribute("aria-pressed", busy ? "true" : "false");
        setClasses(sendBtn, cn.sendStop, state.danger);
        sendBtn.setAttribute("data-busy", busy ? "1" : "0");
    }

    /**
     * Bascule l'état du bouton : `true` = ⏹ Stop (le clic appelle `onStop`).
     * @param {boolean} active
     * @returns {boolean} l'état appliqué
     */
    function setBusy(active) {
        busy = !!active;
        applyButton();
        return busy;
    }

    /* ── Nouvelle ligne explicite (Maj+Entrée) ──────────────────────────── */
    // Insertion MAISON plutôt que le comportement par défaut du navigateur :
    // la décision `newline` de `resolveSubmitKey` produit alors EXACTEMENT le
    // même résultat dans tous les moteurs (y compris sans layout, comme jsdom)
    // et le curseur se retrouve après le saut de ligne. Contrepartie assumée et
    // documentée : ce saut de ligne n'entre pas dans la pile d'annulation native.
    function insertNewline() {
        const value = String(input.value === undefined || input.value === null ? "" : input.value);
        if (maxLength && value.length >= maxLength) return false;
        const start = Number(input.selectionStart);
        const end = Number(input.selectionEnd);
        const from = isFinite(start) ? start : value.length;
        const to = isFinite(end) ? end : value.length;
        if (typeof input.setRangeText === "function") {
            input.setRangeText("\n", from, to, "end");
        } else {
            input.value = value.slice(0, from) + "\n" + value.slice(to);
        }
        const EventCtor = (typeof Event !== "undefined") ? Event : null;
        if (EventCtor) {
            try { input.dispatchEvent(new EventCtor("input", { bubbles: true })); return true; }
            catch (e) { /* repli : redimensionnement direct */ }
        }
        grow();
        return true;
    }

    /* ── Envoi ──────────────────────────────────────────────────────────── */
    function clear() {
        input.value = "";
        Object.keys(uploading).forEach((key) => { delete uploading[key]; });
        items.forEach((item) => {
            if (item.preview && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
                try { URL.revokeObjectURL(item.preview); } catch (e) { /* ignore */ }
            }
        });
        items = [];
        renderTray();
        grow();
        return true;
    }

    /**
     * Envoie le contenu courant. Retour `false` de `onSubmit` (ou exception)
     * ⇒ le texte est CONSERVÉ. Le composer n'ajoute jamais le message.
     * @returns {boolean} true si le contenu a été remis à zéro
     */
    function submit() {
        if (destroyed) return false;
        const text = String(input.value === undefined || input.value === null ? "" : input.value).trim();
        const atts = getAttachments();
        let accepted = true;
        if (typeof o.onSubmit === "function") {
            try {
                accepted = o.onSubmit(text, atts) !== false;
            } catch (e) {
                accepted = false;   // hôte défaillant : on ne perd PAS la saisie
            }
        }
        if (!accepted) return false;
        clear();
        return true;
    }

    function stop() {
        if (typeof o.onStop !== "function") return false;
        try { o.onStop(); } catch (e) { return false; }
        return true;
    }

    /** Clic sur le bouton : ⏹ (tour en cours) ou ➤ (envoi). */
    function onButtonClick(ev) {
        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (busy) return stop();
        return submit();
    }

    /* ── Écouteurs ──────────────────────────────────────────────────────── */
    const onKeyDown = (ev) => {
        if (!ev) return;
        const action = resolveSubmitKey(ev, {
            composing: composing,
            justEndedComposition: justEndedComposition,
        });
        if (action === "submit") {
            if (typeof ev.preventDefault === "function") ev.preventDefault();
            submit();
            return;
        }
        if (action === "newline") {
            if (typeof ev.preventDefault === "function") ev.preventDefault();
            insertNewline();
        }
    };
    const onCompositionStart = () => { composing = true; };
    const onCompositionEnd = () => {
        composing = false;
        // Le keydown qui TERMINE une composition (Safari) suit `compositionend`
        // dans le même tour : on l'ignore, sans avaler la frappe suivante.
        justEndedComposition = true;
        if (compositionTimer) clearTimeout(compositionTimer);
        compositionTimer = setTimeout(() => { compositionTimer = null; justEndedComposition = false; }, 0);
    };
    const onInputEvent = () => { grow(); };
    const onPaste = (ev) => {
        if (!allowAttachments || !ev || !ev.clipboardData) return;
        const data = ev.clipboardData;
        const files = [];
        if (data.items && typeof data.items.length === "number") {
            for (let i = 0; i < data.items.length; i++) {
                const item = data.items[i];
                if (item && item.kind === "file" && typeof item.getAsFile === "function") {
                    const file = item.getAsFile();
                    if (file) files.push(file);
                }
            }
        }
        if (files.length) addFiles(files);
    };
    const onDragOver = (ev) => {
        if (!allowAttachments || !ev) return;
        if (typeof ev.preventDefault === "function") ev.preventDefault();
    };
    const onDrop = (ev) => {
        if (!allowAttachments || !ev) return;
        if (typeof ev.preventDefault === "function") ev.preventDefault();
        const dt = ev.dataTransfer;
        if (dt && dt.files) addFiles(dt.files);
    };
    const onTrayClick = (ev) => {
        const target = ev && ev.target;
        const id = (target && typeof target.getAttribute === "function")
            ? target.getAttribute("data-remove-id") : null;
        if (id) removeAttachment(id);
    };
    const onAttachClick = () => {
        if (!fileInput) return;
        if (typeof fileInput.click === "function") fileInput.click();
    };
    const onFileChange = () => {
        if (!fileInput) return;
        const files = fileInput.files;
        addFiles(files);
        try { fileInput.value = ""; } catch (e) { /* ignore */ }
    };

    input.addEventListener("keydown", onKeyDown);
    input.addEventListener("compositionstart", onCompositionStart);
    input.addEventListener("compositionend", onCompositionEnd);
    input.addEventListener("input", onInputEvent);
    input.addEventListener("paste", onPaste);
    root.addEventListener("dragover", onDragOver);
    root.addEventListener("drop", onDrop);
    // `onclick` (propriété) : un hôte ou un banc peut invoquer le geste sans
    // passer par le DOM (compatibilité avec les harnais existants de Blobby).
    sendBtn.onclick = onButtonClick;
    if (attachBtn) {
        attachBtn.onclick = onAttachClick;
        tray.addEventListener("click", onTrayClick);
        fileInput.addEventListener("change", onFileChange);
    }

    grow();
    applyButton();
    renderTray();
    if (o.injectStyles !== false && injectStylesGlobal) ensureCss(doc, null);

    return {
        element: root,
        input: input,
        button: sendBtn,
        tray: tray,
        attachButton: attachBtn,
        getText: () => String(input.value === undefined || input.value === null ? "" : input.value),
        setText: (text) => {
            input.value = (text === undefined || text === null) ? "" : String(text);
            grow();
            return input.value;
        },
        clear: clear,
        focus: () => { try { input.focus(); } catch (e) { /* ignore */ } },
        setBusy: setBusy,
        setPlaceholder: (text) => {
            input.placeholder = (text === undefined || text === null) ? "" : String(text);
        },
        setLabels: (next) => {
            labels = mergeLabels(next);
            applyButton();
            if (attachBtn) {
                attachBtn.setAttribute("aria-label", labelText(labels, "attach"));
                attachBtn.title = labelText(labels, "attach");
            }
            renderTray();
        },
        addFiles: addFiles,
        removeAttachment: removeAttachment,
        getAttachments: getAttachments,
        submit: submit,
        isBusy: () => busy,
        destroy: () => {
            if (destroyed) return;
            destroyed = true;
            if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
            if (compositionTimer) { clearTimeout(compositionTimer); compositionTimer = null; }
            if (typeof input.removeEventListener === "function") {
                input.removeEventListener("keydown", onKeyDown);
                input.removeEventListener("compositionstart", onCompositionStart);
                input.removeEventListener("compositionend", onCompositionEnd);
                input.removeEventListener("input", onInputEvent);
                input.removeEventListener("paste", onPaste);
            }
            if (typeof root.removeEventListener === "function") {
                root.removeEventListener("dragover", onDragOver);
                root.removeEventListener("drop", onDrop);
            }
            sendBtn.onclick = null;
            if (attachBtn) {
                attachBtn.onclick = null;
                if (typeof tray.removeEventListener === "function") tray.removeEventListener("click", onTrayClick);
                if (typeof fileInput.removeEventListener === "function") fileInput.removeEventListener("change", onFileChange);
            }
            items.forEach((item) => {
                if (item.preview && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
                    try { URL.revokeObjectURL(item.preview); } catch (e) { /* ignore */ }
                }
            });
            items = [];
            if (root.parentNode) root.parentNode.removeChild(root);
        },
    };
}

/* ── CSS scopé ───────────────────────────────────────────────────────────── */

const CSS = `
.holaf-chat-composer {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    width: 100%;
    box-sizing: border-box;
    font: inherit;
}
.holaf-chat-composer__tray {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
}
.holaf-chat-composer__tray[hidden] { display: none; }
.holaf-chat-composer__chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 190px;
    padding: 3px 6px;
    border-radius: 6px;
    border: 1px solid var(--holaf-chat-composer-chip-border, #4b5563);
    background: var(--holaf-chat-composer-chip-bg, #22232a);
    color: var(--holaf-chat-composer-text, #e2e8f0);
    font-size: 11px;
    line-height: 1.2;
}
.holaf-chat-composer__chip--uploading { opacity: .75; border-style: dashed; }
.holaf-chat-composer__chip--error {
    border-color: var(--holaf-chat-composer-error, #f87171);
    background: var(--holaf-chat-composer-error-bg, rgba(248, 113, 113, .12));
}
.holaf-chat-composer__thumb {
    width: 18px;
    height: 18px;
    object-fit: cover;
    border-radius: 3px;
    flex-shrink: 0;
}
.holaf-chat-composer__kind {
    flex-shrink: 0;
    font-size: 9px;
    font-weight: 700;
    letter-spacing: .04em;
    padding: 2px 3px;
    border-radius: 3px;
    background: var(--holaf-chat-composer-kind-bg, rgba(255, 255, 255, .10));
    color: var(--holaf-chat-composer-kind-text, #cbd5e1);
}
.holaf-chat-composer__name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.holaf-chat-composer__status {
    flex-shrink: 0;
    color: var(--holaf-chat-composer-muted, #94a3b8);
    font-variant-numeric: tabular-nums;
}
.holaf-chat-composer__chip--error .holaf-chat-composer__status {
    color: var(--holaf-chat-composer-error, #f87171);
}
.holaf-chat-composer__remove {
    flex-shrink: 0;
    border: 0;
    background: transparent;
    color: inherit;
    opacity: .65;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    padding: 0 1px;
}
.holaf-chat-composer__remove:hover,
.holaf-chat-composer__remove:focus-visible { opacity: 1; }
.holaf-chat-composer__row {
    display: flex;
    align-items: flex-end;
    gap: 6px;
    min-width: 0;
}
.holaf-chat-composer__attach {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    box-sizing: border-box;
    border-radius: 6px;
    border: 1px solid var(--holaf-chat-composer-border, #555);
    background: var(--holaf-chat-composer-field-bg, #1a1a1e);
    color: var(--holaf-chat-composer-muted, #94a3b8);
    cursor: pointer;
}
/* Centrage du trombone SANS justify-content (aucune règle de la feuille ne
   doit aligner horizontalement un contenu : contrat des feuilles d'hôte). */
.holaf-chat-composer__attach > svg { margin: auto; }
.holaf-chat-composer__attach:hover { color: var(--holaf-chat-composer-text, #e2e8f0); }
.holaf-chat-composer__input {
    flex: 1 1 auto;
    min-width: 0;
    resize: none;
    box-sizing: border-box;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid var(--holaf-chat-composer-border, #555);
    background: var(--holaf-chat-composer-field-bg, #1a1a1e);
    color: var(--holaf-chat-composer-text, #e2e8f0);
    font-family: inherit;
    font-size: 12px;
    line-height: 1.4;
    outline: none;
    /* auto par défaut : un hôte qui RÉPLIQUE le champ (fenêtre déportée de
       Blobby) n'a pas de mesure de hauteur, le texte reste atteignable. Le
       composer, lui, fixe hidden/auto après mesure dans grow(). */
    overflow-y: auto;
}
.holaf-chat-composer__input:focus {
    border-color: var(--holaf-chat-composer-accent, var(--aih-accent, #D8700D));
}
.holaf-chat-composer__send {
    flex: 0 0 auto;
    padding: 6px 12px;
    border-radius: 6px;
    border: none;
    background: var(--holaf-chat-composer-accent, var(--aih-accent, #D8700D));
    color: #fff;
    cursor: pointer;
    font-size: 14px;
    font-weight: 600;
    line-height: 1.2;
}
.holaf-chat-composer__send--stop {
    background: var(--holaf-chat-composer-stop-bg, #b91c1c);
}
.holaf-chat-composer__notice {
    font-size: 11px;
    color: var(--holaf-chat-composer-error, #f87171);
    min-height: 0;
}
.holaf-chat-composer__notice:empty { display: none; }
.holaf-chat-composer__file { display: none; }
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

/** `configure({injectStyles, nonce})` — réglage global des prochains composers. */
function configure(opts) {
    const o = opts || {};
    if (o.injectStyles !== undefined) injectStylesGlobal = o.injectStyles !== false;
    if (o.nonce !== undefined) setStyleNonce(o.nonce);
}

function getCss() {
    return CSS;
}

/** Injecte la feuille UNE SEULE fois dans le document (idempotent, nonce CSP). */
function ensureCss(doc, nonce) {
    const d = doc || (typeof document !== "undefined" ? document : null);
    if (!d || typeof d.createElement !== "function") return null;
    const id = "holaf-chat-composer-css";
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

/* ── Exposition ──────────────────────────────────────────────────────────── */

const HolafChatComposer = Object.freeze({
    VERSION,
    DEFAULT_CLASSES,
    DEFAULT_LABELS,
    DEFAULTS,
    CATEGORIES,
    mergeLabels,
    labelText,
    resolveSubmitKey,
    sendButtonState,
    categorizeFile,
    categoryLabel,
    normalizeAttachment,
    createComposer,
    getCss,
    ensureCss,
    setStyleNonce,
    configure,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatComposer = HolafChatComposer;
}

export {
    VERSION,
    DEFAULT_CLASSES,
    DEFAULT_LABELS,
    DEFAULTS,
    CATEGORIES,
    mergeLabels,
    labelText,
    resolveSubmitKey,
    sendButtonState,
    categorizeFile,
    categoryLabel,
    normalizeAttachment,
    createComposer,
    getCss,
    ensureCss,
    setStyleNonce,
    configure,
    HolafChatComposer,
};

export default HolafChatComposer;

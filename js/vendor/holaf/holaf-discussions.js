/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafDiscussions · version 0.1.0
 * ─────────────────────────────────────────────────────────────────────────────
 * DISCUSSIONS (plusieurs conversations) : INDEX PUR + LISTE DOM. Un fichier,
 * zéro dépendance, aucun accès réseau. Portage du modèle « sessions » de Yuki
 * (une entrée = {id, title, updatedAt, messageCount}, épinglage, renommage
 * avec doublons refusés) en store LOCAL sérialisable.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. PARTIE PURE (aucun DOM — testable en Node nu)
 * ─────────────────────────────────────────────────────────────────────────────
 *   createIndex()                       → { activeId: null, items: [] }
 *   makeId(now?)                       → identifiant unique (horodatage + random)
 *   deriveTitle(text, maxLen?)         → titre = texte du 1er message utilisateur
 *                                        tronqué (JAMAIS de génération : l'hôte
 *                                        fournit le texte, la brique ne fait que
 *                                        nettoyer/tronquer). "" si vide.
 *   addDiscussion(index, opts)         → ajoute {id,title,msgs,...}, applique
 *                                        enforceLimits (politique d'éviction :
 *                                        JAMAIS la discussion active, puis les
 *                                        moins épinglées, puis les plus anciennes)
 *   removeDiscussion(index, id)        → retire ; si c'était l'active → activeId=null
 *   renameDiscussion(index, id, title) → {ok, error} ; doublon (comparaison
 *                                        insensible à la casse/espaces) REFUSÉ
 *   touchDiscussion(index, id, {now, messageCount}) → met à jour
 *   setActive(index, id)               → bool (id inconnu → false, index inchangé)
 *   getActive(index)                   → item|null
 *   sortIndex(index)                   → NOUVEAU tableau : épinglées d'abord,
 *                                        puis updatedAt DESC (tie-break id DESC)
 *   enforceLimits(index, {maxDiscussions=20, maxMessages=50}) →
 *                                        {evicted:[ids], trimmed:[ids]} —
 *                                       _msgs_ de chaque discussion bornés aux
 *                                        N DERNIERS, cap du NOMBRE de discussions
 *                                        (politique d'éviction documentée ci-dessus)
 *   serialize(index) / deserialize(raw)→ copie JSON sûre / normalisation aveugle
 *                                        (n'importe quoi → index vide sain)
 *   migrateLegacy(legacy, opts)        → {index, migrated} — l'hôte FOURNIT le
 *                                        format legacy via opts.readMessages()
 *                                        (tableau de messages) et opts.title
 *                                        (titre dérivé). Sans messages → index
 *                                        vide, migrated=false.
 *
 *   Politique de rétention (documentée, figée) :
 *     - `maxMessages` par discussion : les N DERNIERS messages sont gardés
 *       (`slice(-N)`), les plus anciens perdus — la discussion reste utilisable.
 *     - `maxDiscussions` : à saturation, l'éviction refuse d'abord la discussion
 *       ACTIVE, puis les non-épinglées les plus anciennes (updatedAt), puis les
 *       épinglées les plus anciennes. Le cap ne descend jamais sous 1.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. COUCHE LISTE DOM
 * ─────────────────────────────────────────────────────────────────────────────
 *   createDiscussionList({ container, labels?, onSelect, onNew, onRename,
 *       onPin, onDelete, onDeleteAll, injectStyles?, nonce? })
 *     → { render(index), getEl(), destroy() }
 *
 *   - `render(index)` repeint la liste (épinglées d'abord, actives marquées,
 *     état vide rendu si aucune discussion).
 *   - Clic / Entrée sur une ligne → onSelect(id). Fleches ↑/↓ : navigation
 *     clavier entre lignes.
 *   - Bouton ⋮ par ligne → menu contextuel : Renommer, Épingler/Dépingler,
 *     Supprimer. « Nouvelle discussion » et « Tout effacer » en pied de panneau.
 *   - CSS : classes scopées `.holaf-discussions-*`, `getCss()` expose la feuille
 *     complète (CSP stricte : `injectStyles: false`), nonce posé sur <style>.
 *   - LABELS injectés, défauts ANGLAIS, aucune clé i18n dans la brique :
 *     labels = { panelTitle, new, empty, rename, pin, unpin, remove, removeAll,
 *       messageCount({count})→string, formatAge(ts)→string,
 *       activeTitle, pinnedTitle, removeAllTitle }
 *
 *   RÈGLE D'INTÉGRATION : le conteneur de la liste doit vivre EN FRÈRE du fil
 *   (jamais enfant direct de la zone de messages d'un chat qui publie ses
 *   enfants — ex. fenêtre miroir), sinon la liste y est publiée sans sa feuille
 *   de style.
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Cap par défaut du NOMBRE de discussions (rétention bornée). */
const DEFAULT_MAX_DISCUSSIONS = 20;
/** Cap par défaut de messages PAR discussion (les N derniers sont gardés). */
const DEFAULT_MAX_MESSAGES = 50;
/** Longueur par défaut d'un titre dérivé. */
const DEFAULT_TITLE_MAX = 60;

/* ── Identifiants ────────────────────────────────────────────────────────── */

let _idCounter = 0;

/**
 * Identifiant unique : horodatage base36 + compteur + aléa (collision quasi
 * impossible en usage local ; aucune dépendance crypto).
 * @param {number} [now]
 * @returns {string}
 */
function makeId(now) {
    _idCounter = (_idCounter + 1) % 46656; // base36 sur 3 chiffres
    const time = Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
    return "d" + time.toString(36) + _idCounter.toString(36).padStart(3, "0")
        + Math.floor(Math.random() * 1296).toString(36).padStart(2, "0");
}

/* ── Titre dérivé (pur) ──────────────────────────────────────────────────── */

/**
 * Titre dérivé du texte du premier message utilisateur : espaces normalisés,
 * troncature propre (« … »), jamais de génération ni de traduction.
 * @param {*} text
 * @param {number} [maxLen]
 * @returns {string} "" si le texte est vide/après-nettoyage.
 */
function deriveTitle(text, maxLen) {
    const max = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0
        ? Math.floor(Number(maxLen)) : DEFAULT_TITLE_MAX;
    let s = typeof text === "string" ? text : "";
    // Les messages persistés peuvent être du HTML (rendu) : on retire les
    // balises AVANT de tronquer, pour ne pas couper une entité en deux.
    s = s.replace(/<[^>]*>/g, " ").replace(/&[a-zA-Z0-9#]+;/g, " ").replace(/\s+/g, " ").trim();
    if (!s) return "";
    if (s.length <= max) return s;
    return s.slice(0, Math.max(1, max - 1)).replace(/\s+\S*$/, "") + "…";
}

/* ── Index : création / normalisation ────────────────────────────────────── */

function _toPlainMsgs(msgs) {
    return Array.isArray(msgs) ? msgs.slice() : [];
}

function _normalizeItem(raw, fallbackId) {
    const item = raw && typeof raw === "object" ? raw : {};
    const msgs = _toPlainMsgs(item.msgs);
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
        id: typeof item.id === "string" && item.id ? item.id : (fallbackId || makeId()),
        title: typeof item.title === "string" ? item.title : "",
        createdAt: num(item.createdAt, 0),
        updatedAt: num(item.updatedAt, 0),
        pinned: !!item.pinned,
        messageCount: num(item.messageCount, msgs.length),
        msgs: msgs,
    };
}

/**
 * Index vide sain.
 * @returns {{activeId:string|null, items:Array}}
 */
function createIndex() {
    return { activeId: null, items: [] };
}

/**
 * Normalise aveuglément une valeur persistée en index : tout ce qui n'est pas
 * un objet exploitable devient un index vide (jamais d'exception).
 * @param {*} raw
 * @returns {{activeId:string|null, items:Array}}
 */
function deserialize(raw) {
    const out = createIndex();
    if (!raw || typeof raw !== "object") return out;
    const items = Array.isArray(raw.items) ? raw.items : [];
    out.items = items.map((it, i) => _normalizeItem(it, makeId(Date.now() + i)));
    if (typeof raw.activeId === "string"
        && out.items.some((it) => it.id === raw.activeId)) {
        out.activeId = raw.activeId;
    }
    return out;
}

/**
 * Copie JSON sûre (sérialisable telle quelle dans les réglages de l'hôte).
 * @param {{activeId:*, items:Array}} index
 * @returns {{activeId:string|null, items:Array}}
 */
function serialize(index) {
    const src = index && typeof index === "object" ? index : createIndex();
    return {
        activeId: typeof src.activeId === "string" ? src.activeId : null,
        items: (Array.isArray(src.items) ? src.items : []).map((it) => {
            const n = _normalizeItem(it);
            return {
                id: n.id, title: n.title, createdAt: n.createdAt,
                updatedAt: n.updatedAt, pinned: n.pinned,
                messageCount: n.messageCount, msgs: n.msgs.slice(),
            };
        }),
    };
}

/* ── Opérations sur l'index (mutantes, l'index est RETOURNÉ) ─────────────── */

function _findItem(index, id) {
    const items = index && Array.isArray(index.items) ? index.items : [];
    for (let i = 0; i < items.length; i += 1) if (items[i].id === id) return items[i];
    return null;
}

/**
 * Ajoute une discussion et borne le nombre total (politique d'éviction :
 * active protégée, puis non-épinglées les plus anciennes, puis épinglées).
 * @param {{activeId:string|null, items:Array}} index
 * @param {{id?:string, title?:string, now?:number, msgs?:Array}} [opts]
 * @returns {{index:object, item:object}}
 */
function addDiscussion(index, opts) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    const o = opts && typeof opts === "object" ? opts : {};
    const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
    const msgs = _toPlainMsgs(o.msgs);
    const item = {
        id: typeof o.id === "string" && o.id ? o.id : makeId(now),
        title: typeof o.title === "string" ? o.title : "",
        createdAt: now,
        updatedAt: now,
        pinned: false,
        messageCount: msgs.length,
        msgs: msgs,
    };
    src.items.push(item);
    enforceLimits(src);
    return { index: src, item: item };
}

/**
 * Retire une discussion. Si c'était l'active, activeId devient null (l'hôte
 * choisit la suivante).
 * @param {object} index
 * @param {string} id
 * @returns {object} index
 */
function removeDiscussion(index, id) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    src.items = src.items.filter((it) => it.id !== id);
    if (src.activeId === id) src.activeId = null;
    return src;
}

function _normKey(title) {
    return String(title === null || title === undefined ? "" : title)
        .replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Renomme une discussion. Un doublon (autres discussions, comparaison
 * insensible à la casse et aux espaces) est REFUSÉ.
 * @param {object} index
 * @param {string} id
 * @param {string} title
 * @param {{allowEmpty?:boolean}} [opts]
 * @returns {{ok:boolean, error:string|null}}
 */
function renameDiscussion(index, id, title, opts) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    const item = _findItem(src, id);
    if (!item) return { ok: false, error: "not_found" };
    const next = String(title === null || title === undefined ? "" : title).trim();
    if (!next && !(opts && opts.allowEmpty)) return { ok: false, error: "empty" };
    const key = _normKey(next);
    const dup = src.items.some((it) => it.id !== id && key !== "" && _normKey(it.title) === key);
    if (dup) return { ok: false, error: "duplicate" };
    item.title = next;
    return { ok: true, error: null };
}

/**
 * Met à jour updatedAt / messageCount d'une discussion.
 * @param {object} index
 * @param {string} id
 * @param {{now?:number, messageCount?:number}} [patch]
 * @returns {object|null} l'item ou null si introuvable.
 */
function touchDiscussion(index, id, patch) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    const item = _findItem(src, id);
    if (!item) return null;
    const p = patch && typeof patch === "object" ? patch : {};
    if (Number.isFinite(Number(p.now))) item.updatedAt = Number(p.now);
    if (Number.isFinite(Number(p.messageCount))) item.messageCount = Number(p.messageCount);
    return item;
}

/**
 * Désigne la discussion active (id connu obligatoire).
 * @param {object} index
 * @param {string} id
 * @returns {boolean} false si l'id est inconnu (index inchangé).
 */
function setActive(index, id) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    if (!_findItem(src, id)) return false;
    src.activeId = id;
    return true;
}

/**
 * @param {object} index
 * @returns {object|null}
 */
function getActive(index) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    if (!src.activeId) return null;
    return _findItem(src, src.activeId);
}

/**
 * Ordre d'affichage : épinglées d'abord, puis updatedAt DESC (tie-break : id
 * DESC, déterministe). NOUVEAU tableau — l'index n'est pas réordonné sur disque.
 * @param {object} index
 * @returns {Array}
 */
function sortIndex(index) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    return src.items.slice().sort((a, b) => {
        const pa = a.pinned ? 1 : 0;
        const pb = b.pinned ? 1 : 0;
        if (pa !== pb) return pb - pa;
        if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
        return String(b.id) > String(a.id) ? 1 : (String(b.id) < String(a.id) ? -1 : 0);
    });
}

/**
 * Rétention : borne les messages de CHAQUE discussion (N derniers) et le nombre
 * de discussions (politique d'éviction documentée en tête de fichier).
 * @param {object} index
 * @param {{maxDiscussions?:number, maxMessages?:number}} [limits]
 * @returns {{evicted:string[], trimmed:string[]}}
 */
function enforceLimits(index, limits) {
    const src = index && Array.isArray(index.items) ? index : createIndex();
    const L = limits && typeof limits === "object" ? limits : {};
    const maxMessages = Number.isFinite(Number(L.maxMessages)) && Number(L.maxMessages) > 0
        ? Math.floor(Number(L.maxMessages)) : DEFAULT_MAX_MESSAGES;
    let maxDiscussions = Number.isFinite(Number(L.maxDiscussions)) && Number(L.maxDiscussions) > 0
        ? Math.floor(Number(L.maxDiscussions)) : DEFAULT_MAX_DISCUSSIONS;
    if (maxDiscussions < 1) maxDiscussions = 1;

    // 1) Tronque les messages de chaque discussion.
    const trimmed = [];
    for (const item of src.items) {
        if (item.msgs.length > maxMessages) {
            item.msgs = item.msgs.slice(-maxMessages);
            trimmed.push(item.id);
        }
        item.messageCount = item.msgs.length;
    }

    // 2) Sature le nombre de discussions : candidates = toutes SAUF l'active,
    //    triées non-épinglées d'abord puis par updatedAt ASC (les plus vieilles
    //    partent en premier). Si l'active est la seule survivante et que le cap
    //    est inférieur, elle peut partir aussi (cap minimal garanti à 1).
    const evicted = [];
    while (src.items.length > maxDiscussions) {
        let pool = src.items.filter((it) => it.id !== src.activeId);
        if (!pool.length) pool = src.items.slice();
        pool.sort((a, b) => {
            const pa = a.pinned ? 1 : 0;
            const pb = b.pinned ? 1 : 0;
            if (pa !== pb) return pa - pb; // non épinglée d'abord
            return a.updatedAt - b.updatedAt; // plus vieille d'abord
        });
        const victim = pool[0];
        src.items = src.items.filter((it) => it.id !== victim.id);
        if (src.activeId === victim.id) src.activeId = null;
        evicted.push(victim.id);
    }
    return { evicted: evicted, trimmed: trimmed };
}

/**
 * Migration depuis un format legacy fourni par l'HÔTE (la brique ne connaît
 * aucun schéma persisté : l'hôte lit son propre stockage et fournit le tableau
 * de messages + le titre dérivé). Sans messages → index vide, migrated=false.
 * @param {*} _legacy valeur legacy quelconque (transmise à opts.readMessages)
 * @param {{readMessages:function():Array, title?:string, now?:number,
 *          id?:string}} opts
 * @returns {{index:object, migrated:boolean}}
 */
function migrateLegacy(_legacy, opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const read = typeof o.readMessages === "function" ? o.readMessages : function () { return []; };
    let msgs = [];
    try { msgs = _toPlainMsgs(read()); } catch (e) { msgs = []; }
    const out = createIndex();
    if (!msgs.length) return { index: out, migrated: false };
    const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
    const res = addDiscussion(out, {
        id: typeof o.id === "string" && o.id ? o.id : undefined,
        title: typeof o.title === "string" ? o.title : "",
        now: now,
        msgs: msgs,
    });
    out.activeId = res.item.id;
    return { index: out, migrated: true };
}

/* ── Libellés injectés ───────────────────────────────────────────────────── */

/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    panelTitle: "Conversations",
    new: "New conversation",
    empty: "No conversation yet",
    rename: "Rename",
    pin: "Pin",
    unpin: "Unpin",
    remove: "Delete",
    removeAll: "Delete all",
    messageCount: (params) => params.count + " messages",
    formatAge: (params) => params.ts ? new Date(params.ts).toLocaleString() : "",
    activeTitle: "Active conversation",
    pinnedTitle: "Pinned",
    removeAllTitle: "Delete every conversation",
});

function mergeDiscLabels(labels) {
    const provided = labels && typeof labels === "object" ? labels : {};
    const out = {};
    for (const key of Object.keys(DEFAULT_LABELS)) {
        out[key] = provided[key] === undefined || provided[key] === null
            ? DEFAULT_LABELS[key] : provided[key];
    }
    return out;
}

function callDiscLabel(label, params, fallback) {
    try {
        const value = typeof label === "function" ? label(params) : label;
        if (value === null || value === undefined) return fallback || "";
        return String(value);
    } catch (e) {
        return fallback || "";
    }
}

/* ── CSS scopé ───────────────────────────────────────────────────────────── */

const STYLE_ID = "holaf-discussions-css";

function getCss() {
    return [
        ".holaf-discussions-panel { display: flex; flex-direction: column; height: 100%; background: #1b1b1f; color: #e2e8f0; font-size: 12px; }",
        ".holaf-discussions-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-bottom: 1px solid #2c2c33; }",
        ".holaf-discussions-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
        ".holaf-discussions-new { background: #2a2a31; color: #e2e8f0; border: 1px solid #3a3a44; border-radius: 6px; cursor: pointer; padding: 2px 8px; font-size: 11px; }",
        ".holaf-discussions-new:hover { background: #34343d; }",
        ".holaf-discussions-list { flex: 1; overflow-y: auto; min-height: 0; }",
        ".holaf-discussions-empty { padding: 16px 10px; color: #888; text-align: center; }",
        ".holaf-discussions-row { display: flex; align-items: center; gap: 6px; padding: 7px 8px; margin: 4px 6px; border-radius: 8px; border: 1px solid transparent; cursor: pointer; }",
        ".holaf-discussions-row:hover { background: #26262d; }",
        ".holaf-discussions-row.is-active { background: #263041; border-color: #3b82f6; }",
        ".holaf-discussions-row:focus { outline: 1px solid #3b82f6; outline-offset: -1px; }",
        ".holaf-discussions-main { flex: 1; min-width: 0; }",
        ".holaf-discussions-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
        ".holaf-discussions-meta { display: block; color: #888; font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
        ".holaf-discussions-pin { flex-shrink: 0; font-size: 10px; }",
        ".holaf-discussions-menu-btn { flex-shrink: 0; background: none; border: none; color: #888; cursor: pointer; font-size: 12px; padding: 2px 4px; }",
        ".holaf-discussions-menu-btn:hover { color: #fff; }",
        ".holaf-discussions-menu { position: absolute; z-index: 30; background: #26262d; border: 1px solid #3a3a44; border-radius: 8px; box-shadow: 0 6px 18px rgba(0,0,0,.45); padding: 4px; min-width: 130px; }",
        ".holaf-discussions-menu button { display: block; width: 100%; text-align: left; background: none; border: none; color: #e2e8f0; padding: 5px 8px; border-radius: 6px; cursor: pointer; font-size: 11px; }",
        ".holaf-discussions-menu button:hover { background: #34343d; }",
        ".holaf-discussions-foot { display: flex; justify-content: flex-end; padding: 6px 8px; border-top: 1px solid #2c2c33; }",
        ".holaf-discussions-removeall { background: none; border: none; color: #f87171; cursor: pointer; font-size: 11px; }",
    ].join("\n");
}

let _nonce = "";
function setStyleNonce(value) {
    _nonce = typeof value === "string" ? value : "";
}

function _injectDiscStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    if (_nonce) style.setAttribute("nonce", _nonce);
    style.textContent = getCss();
    document.head.appendChild(style);
}

/* ── Liste DOM ───────────────────────────────────────────────────────────── */

/**
 * Monte la liste des discussions dans `container`.
 * @param {{container:HTMLElement, labels?:object,
 *          onSelect?:(id:string)=>void, onNew?:()=>void,
 *          onRename?:(id:string)=>void, onPin?:(id:string)=>void,
 *          onDelete?:(id:string)=>void, onDeleteAll?:()=>void,
 *          injectStyles?:boolean, nonce?:string}} opts
 * @returns {{render:(index:object)=>void, getEl:()=>HTMLElement, destroy:()=>void}}
 */
function createDiscussionList(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const container = o.container;
    const labels = mergeDiscLabels(o.labels);
    if (!container || !container.style) {
        return { render: function () {}, getEl: function () { return null; }, destroy: function () {} };
    }
    if (o.injectStyles !== false) _injectDiscStyles();

    container.classList.add("holaf-discussions-panel");
    container.style.position = container.style.position || "relative";

    const head = document.createElement("div");
    head.className = "holaf-discussions-head";
    const titleEl = document.createElement("span");
    titleEl.className = "holaf-discussions-title";
    titleEl.textContent = callDiscLabel(labels.panelTitle, {}, DEFAULT_LABELS.panelTitle);
    const newBtn = document.createElement("button");
    newBtn.type = "button";
    newBtn.className = "holaf-discussions-new";
    newBtn.textContent = "+ " + callDiscLabel(labels.new, {}, DEFAULT_LABELS.new);
    newBtn.addEventListener("click", (ev) => { ev.stopPropagation(); if (o.onNew) o.onNew(); });
    head.appendChild(titleEl);
    head.appendChild(newBtn);

    const listEl = document.createElement("div");
    listEl.className = "holaf-discussions-list";

    const foot = document.createElement("div");
    foot.className = "holaf-discussions-foot";
    const removeAllBtn = document.createElement("button");
    removeAllBtn.type = "button";
    removeAllBtn.className = "holaf-discussions-removeall";
    removeAllBtn.textContent = callDiscLabel(labels.removeAll, {}, DEFAULT_LABELS.removeAll);
    removeAllBtn.title = callDiscLabel(labels.removeAllTitle, {}, DEFAULT_LABELS.removeAllTitle);
    removeAllBtn.addEventListener("click", (ev) => { ev.stopPropagation(); if (o.onDeleteAll) o.onDeleteAll(); });
    foot.appendChild(removeAllBtn);

    container.appendChild(head);
    container.appendChild(listEl);
    container.appendChild(foot);

    let openMenu = null;
    let lastIndex = o.injectStyles === false ? null : null;

    function closeMenu() {
        if (openMenu && openMenu.parentNode) openMenu.parentNode.removeChild(openMenu);
        openMenu = null;
    }

    function openMenuFor(row, item) {
        closeMenu();
        const menu = document.createElement("div");
        menu.className = "holaf-discussions-menu";
        const entries = [
            { text: callDiscLabel(labels.rename, {}, DEFAULT_LABELS.rename), fn: () => o.onRename && o.onRename(item.id) },
            { text: item.pinned
                ? callDiscLabel(labels.unpin, {}, DEFAULT_LABELS.unpin)
                : callDiscLabel(labels.pin, {}, DEFAULT_LABELS.pin), fn: () => o.onPin && o.onPin(item.id) },
            { text: callDiscLabel(labels.remove, {}, DEFAULT_LABELS.remove), fn: () => o.onDelete && o.onDelete(item.id) },
        ];
        entries.forEach((e) => {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = e.text;
            b.addEventListener("click", (ev) => { ev.stopPropagation(); closeMenu(); e.fn(); });
            menu.appendChild(b);
        });
        // Positionne sous la ligne (le panneau est `position: relative`).
        menu.style.top = (row.offsetTop + row.offsetHeight) + "px";
        menu.style.right = "8px";
        container.appendChild(menu);
        openMenu = menu;
    }

    function rowsFocusable() {
        return Array.prototype.slice.call(listEl.querySelectorAll(".holaf-discussions-row"));
    }

    function render(index) {
        closeMenu();
        const src = index && Array.isArray(index.items) ? index : createIndex();
        const ordered = sortIndex(src);
        listEl.textContent = "";
        if (!ordered.length) {
            const empty = document.createElement("div");
            empty.className = "holaf-discussions-empty";
            empty.textContent = callDiscLabel(labels.empty, {}, DEFAULT_LABELS.empty);
            listEl.appendChild(empty);
            return;
        }
        ordered.forEach((item, i) => {
            const row = document.createElement("div");
            row.className = "holaf-discussions-row" + (item.id === src.activeId ? " is-active" : "");
            row.setAttribute("role", "button");
            row.setAttribute("tabindex", i === 0 ? "0" : "-1");
            if (item.id === src.activeId) row.title = callDiscLabel(labels.activeTitle, {}, DEFAULT_LABELS.activeTitle);
            const main = document.createElement("div");
            main.className = "holaf-discussions-main";
            const name = document.createElement("span");
            name.className = "holaf-discussions-name";
            name.textContent = item.title || "";
            const meta = document.createElement("span");
            meta.className = "holaf-discussions-meta";
            meta.textContent = callDiscLabel(labels.messageCount, { count: item.messageCount },
                DEFAULT_LABELS.messageCount({ count: item.messageCount }))
                + (item.updatedAt ? " · " + callDiscLabel(labels.formatAge, { ts: item.updatedAt }, "") : "");
            main.appendChild(name);
            main.appendChild(meta);
            row.appendChild(main);
            if (item.pinned) {
                const pin = document.createElement("span");
                pin.className = "holaf-discussions-pin";
                pin.textContent = "📌";
                pin.title = callDiscLabel(labels.pinnedTitle, {}, DEFAULT_LABELS.pinnedTitle);
                row.appendChild(pin);
            }
            const menuBtn = document.createElement("button");
            menuBtn.type = "button";
            menuBtn.className = "holaf-discussions-menu-btn";
            menuBtn.textContent = "⋮";
            menuBtn.setAttribute("aria-label", "⋮");
            menuBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                if (openMenu && openMenu.dataset.forId === item.id) { closeMenu(); return; }
                openMenuFor(row, item);
                if (openMenu) openMenu.dataset.forId = item.id;
            });
            row.appendChild(menuBtn);
            row.addEventListener("click", () => { if (o.onSelect) o.onSelect(item.id); });
            row.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    if (o.onSelect) o.onSelect(item.id);
                } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                    ev.preventDefault();
                    const rows = rowsFocusable();
                    const next = rows.indexOf(row) + (ev.key === "ArrowDown" ? 1 : -1);
                    if (rows[next]) {
                        rows.forEach((r) => r.setAttribute("tabindex", "-1"));
                        rows[next].setAttribute("tabindex", "0");
                        rows[next].focus();
                    }
                } else if (ev.key === "Escape") {
                    closeMenu();
                }
            });
            listEl.appendChild(row);
        });
    }

    function destroy() {
        closeMenu();
        container.textContent = "";
        container.classList.remove("holaf-discussions-panel");
    }

    return { render: render, getEl: function () { return container; }, destroy: destroy };
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

const HolafDiscussions = Object.freeze({
    VERSION,
    DEFAULT_MAX_DISCUSSIONS,
    DEFAULT_MAX_MESSAGES,
    DEFAULT_TITLE_MAX,
    DEFAULT_LABELS,
    makeId,
    deriveTitle,
    createIndex,
    deserialize,
    serialize,
    addDiscussion,
    removeDiscussion,
    renameDiscussion,
    touchDiscussion,
    setActive,
    getActive,
    sortIndex,
    enforceLimits,
    migrateLegacy,
    createDiscussionList,
    getCss,
    setStyleNonce,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafDiscussions = HolafDiscussions;
}

export {
    VERSION,
    DEFAULT_MAX_DISCUSSIONS,
    DEFAULT_MAX_MESSAGES,
    DEFAULT_TITLE_MAX,
    DEFAULT_LABELS,
    makeId,
    deriveTitle,
    createIndex,
    deserialize,
    serialize,
    addDiscussion,
    removeDiscussion,
    renameDiscussion,
    touchDiscussion,
    setActive,
    getActive,
    sortIndex,
    enforceLimits,
    migrateLegacy,
    createDiscussionList,
    getCss,
    setStyleNonce,
    HolafDiscussions,
};

export default HolafDiscussions;
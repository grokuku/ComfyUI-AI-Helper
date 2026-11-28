/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf UI — Brique HolafGallery · version 0.1.0
 * ─────────────────────────────────────────────────────────────────────────────
 * LE CONTRAT COMMUN d'une galerie média, gelé sous forme de code PUR :
 * schéma d'item canonique, matrice de capacités, vocabulaire de filtres/tri et
 * dispatch d'action null-safe.
 *
 * ZÉRO DOM, zéro CSS, zéro transport, zéro dépendance : la brique ne lit ni
 * n'écrit aucun élément, ne construit aucune URL et n'appelle aucun réseau.
 * Elle ne connaît QUE des objets JavaScript — testable en Node pur.
 * (Seule concession au pattern du kit : l'exposition globale `window.HolafGallery`
 *  gardée par `typeof window !== "undefined"`, cf. § « Exposition » en fin de
 *  fichier — aucun accès DOM.)
 *
 * À QUOI ÇA SERT
 *   Les briques d'affichage (collection, thumbcache, virtualgrid, lightbox,
 *   infopane) sont DÉJÀ partagées entre les hôtes ; ce qui divergeait, c'est le
 *   CONTRAT : chaque hôte nommait les champs, les filtres et les actions à sa
 *   façon, et l'UI se branchait sur `if (source === 'remote')`. La règle ici est
 *   inverse : l'UI dérive TOUT des capacités, jamais de l'identité de la source.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. SCHÉMA D'ITEM CANONIQUE (`ITEM_FIELDS`)
 * ─────────────────────────────────────────────────────────────────────────────
 *   path_canon      clé OPAQUE et stable : chemin local, ou "srv:<id>" côté
 *                   serveur. C'est l'unique identité de l'item (sélection,
 *                   dataset, lightbox, delta, collection).
 *   server_id       identifiant serveur (entier) ou null en local.
 *   filename        nom de fichier AVEC extension (chaîne, jamais null).
 *   subfolder       sous-dossier relatif ("" = racine).
 *   format          extension en MAJUSCULES ("PNG", "MP4", "WAV"), "" si inconnue.
 *   mtime           date de modification en SECONDES epoch (number, 0 si inconnue).
 *   size_bytes      taille en octets (number, 0 si inconnue).
 *   kind            "image" | "video" | "audio" | "" (inconnu).
 *   is_trashed      booléen (corbeille).
 *   status          "complete" | "trashed" (état serveur, "" si la source n'en a
 *                   pas). `is_trashed` et `status` sont cohérents par construction.
 *   favorite        booléen (drapeau unique « à exposer »).
 *   tags            tableau de chaînes (jamais null).
 *   has_prompt      booléen.
 *   has_workflow    booléen.
 *   created_at      chaîne ISO ("" si la source n'en fournit pas — le local n'a
 *                   que `mtime`).
 *   width / height  entiers ou null (ABSENTS des listes paginées : dispo via
 *                   /metadata seulement).
 *   duration_ms     entier ou null (vidéo/audio, si la source le fournit).
 *   codec           chaîne ou null.
 *   source_id       "local" | "remote" | "online" (d'où vient l'item).
 *   has_edit_file   booléen — HORS contrat minimal, conservé pour le pack
 *                   (présence d'un fichier d'édition à côté de l'original).
 *
 *   `normalizeItem(raw, { source_id })` accepte les DEUX schémas réels et
 *   renvoie TOUJOURS le même objet (aucune mutation de `raw`, idempotent) :
 *     • local  (holaf_image_viewer_backend image_routes.list_images_route) :
 *       {id, filename, subfolder, format, mtime, size_bytes, path_canon,
 *        is_trashed, has_edit_file, has_workflow, has_prompt, has_tags, …}
 *     • remote/online (API media `_media_json`) :
 *       {id, path, filename, subfolder, size, created_at, kind, favorite, tags,
 *        status, trashed, has_prompt, has_workflow, duration_ms}
 *   Sans `source_id`, la source est DÉDUITE (cf. `inferSourceId`) ; `online`
 *   n'est jamais déduite, elle doit être déclarée.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. MATRICE DE CAPACITÉS (`CAPABILITY_KEYS`)
 * ─────────────────────────────────────────────────────────────────────────────
 *   Booléens (13) : edit, trash, restore, tags, autoTag, favorite, export,
 *   extractInject, serverDownload, pollDelta, mediaPlayback, preloadFull,
 *   videoPreview.
 *   Listes fermées (2) : searchScopes (sous-ensemble de "filename"|"prompt"|
 *   "workflow"), sortOptions (sous-ensemble de `SORT_OPTIONS`).
 *
 *   Une capacité vaut STRICTEMENT `true` (pas de "truthy"), et une valeur
 *   inconnue est ÉLIMINÉE (un scope/tri non déclaré n'est jamais honoré).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. FILTRES / TRI (`FILTER_KEYS`, `buildQuery`)
 * ─────────────────────────────────────────────────────────────────────────────
 *   Vocabulaire canonique, aligné sur le `buildMediaListQuery` existant du pack
 *   (source `remote`) : filename_search, prompt_search, workflow_search, tags,
 *   subfolders, kind, status, from, to, favorite (tri-état), sort, page, limit.
 *   `buildQuery` rend un objet PUR, transport-neutre :
 *     { status?, kind?, subfolders?, tags?, q?, prompt_q?, workflow_q?,
 *       from?, to?, favorite?, sort?, page?, limit? }
 *   — les valeurs par défaut ne sont pas émises (URL minimale), un tri ou un
 *     statut INCONNU retombe sur le défaut, un scope non déclaré est IGNORÉ
 *     (`unsupportedFilters` dit lequel).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 4. ACTIONS (`dispatch`)
 * ─────────────────────────────────────────────────────────────────────────────
 *   `dispatch(source, action, args)` rend TOUJOURS `null` si l'action est
 *   absente, si sa capacité est fausse ou si l'action est inconnue — jamais une
 *   exception, jamais un appel fantôme. Symétriquement, une capacité `true` sans
 *   action reste sans effet : c'est `getAction` qui tranche, pas l'UI.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE LA BRIQUE NE FAIT PAS (par conception)
 * ─────────────────────────────────────────────────────────────────────────────
 *   - aucun rendu, aucun style, aucune icône, aucun libellé i18n ;
 *   - aucun accès réseau, aucun Bearer, aucune URL (`queryToPairs` rend des
 *     paires, c'est l'hôte qui sérialise) ;
 *   - aucune politique d'authentification, de comptes ni d'isolation : les
 *     hôtes restent maîtres de leur barrière (Caddy/Authentik côté pack,
 *     session applicative côté web) ;
 *   - aucun cache de vignettes : la stratégie `blob` (pack, Bearer non portable
 *     par `<img src>`) et `url` (web) restent une asymétrie INTRINSÈQUE, portée
 *     par HolafThumbCache et non par ce contrat.
 * ═══════════════════════════════════════════════════════════════════════════ */

export const VERSION = "0.1.0";

/* ── Sources ──────────────────────────────────────────────────────────────── */

/** Identifiants de source canoniques. */
export const SOURCE_IDS = Object.freeze({
    /** Galerie du pack, dossier `output/` de ComfyUI (aucune auth applicative). */
    LOCAL: "local",
    /** Galerie du pack en lecture/écriture de l'API online (Bearer). */
    REMOTE: "remote",
    /** Galerie web AI-Helper (session applicative, comptes). */
    ONLINE: "online",
});

/** Source retenue quand rien ne permet de trancher. */
export const DEFAULT_SOURCE_ID = SOURCE_IDS.LOCAL;

const KNOWN_SOURCE_IDS = Object.freeze(Object.values(SOURCE_IDS));

/* ── Vocabulaire fermé ────────────────────────────────────────────────────── */

/** Types de média exposés par le contrat. */
export const KINDS = Object.freeze(["image", "video", "audio"]);

/** États d'un média. `all` = pas de filtre (jamais un état stocké). */
export const STATUSES = Object.freeze(["complete", "trashed", "all"]);

/** Statut par défaut (comportement historique : les vivants seulement). */
export const DEFAULT_STATUS = "complete";

/** Portées de recherche acceptées par `searchScopes`. */
export const SEARCH_SCOPES = Object.freeze(["filename", "prompt", "workflow"]);

/**
 * UNION FERMÉE des tris serveur — miroir exact de `_SORT_SQL`
 * (backend/routes/media.py). Un provider déclare le SOUS-ENSEMBLE qu'il honore
 * dans `capabilities.sortOptions` ; aucun autre tri n'est jamais émis.
 */
export const SORT_OPTIONS = Object.freeze([
    "created_at_desc",
    "created_at_asc",
    "name_asc",
    "name_desc",
    "size_desc",
    "size_asc",
]);

/** Tri par défaut du serveur (`created_at_desc` n'est pas émis : URL minimale). */
export const DEFAULT_SORT = "created_at_desc";

/** Filtres canoniques acceptés en entrée de `buildQuery`. */
export const FILTER_KEYS = Object.freeze([
    "filename_search",
    "prompt_search",
    "workflow_search",
    "tags",
    "subfolders",
    "kind",
    "status",
    "from",
    "to",
    "favorite",
    "sort",
    "page",
    "limit",
]);

/** Clés canoniques d'un item, dans l'ordre du contrat. */
export const ITEM_FIELDS = Object.freeze([
    "path_canon",
    "server_id",
    "filename",
    "subfolder",
    "format",
    "mtime",
    "size_bytes",
    "kind",
    "is_trashed",
    "status",
    "favorite",
    "tags",
    "has_prompt",
    "has_workflow",
    "created_at",
    "width",
    "height",
    "duration_ms",
    "codec",
    "source_id",
    "has_edit_file",
]);

/** Clés de la matrice de capacités, dans l'ordre du contrat. */
export const CAPABILITY_KEYS = Object.freeze([
    "edit",
    "trash",
    "restore",
    "tags",
    "autoTag",
    "favorite",
    "export",
    "extractInject",
    "serverDownload",
    "pollDelta",
    "mediaPlayback",
    "preloadFull",
    "videoPreview",
    "searchScopes",
    "sortOptions",
]);

/** Capacités « liste fermée » (les autres sont des booléens). */
const LIST_CAPABILITIES = Object.freeze(["searchScopes", "sortOptions"]);

/** Boutons d'UI dérivés d'UNE capacité (l'id du bouton = la capacité). */
export const BUTTON_SPECS = Object.freeze(
    CAPABILITY_KEYS
        .filter((key) => !LIST_CAPABILITIES.includes(key))
        .map((key) => Object.freeze({ id: key, capability: key })),
);

/**
 * Action de provider → capacité qui l'autorise. Les noms d'action sont ceux des
 * providers réels du pack (`image_viewer_source.js`) et de l'API online.
 */
export const ACTION_CAPABILITIES = Object.freeze({
    deleteImages: "trash",           // corbeille (soft delete) + vidage
    emptyTrashcan: "trash",          // vidage de la corbeille
    restoreImages: "restore",        // restauration
    favorite: "favorite",            // drapeau favori
    setTags: "tags",                 // tags unitaires/groupés
    runMetadataOperation: "autoTag", // auto-tag (inférence)
    prepareExport: "export",         // export (préparation + morceaux)
    extractMetadata: "extractInject",// extraction prompt/workflow
    injectMetadata: "extractInject", // injection prompt/workflow
    download: "serverDownload",      // téléchargement serveur
    loadEdits: "edit",               // édition (reste côté pack)
});

/** Sous-dossiers virtuels reconnus (jamais de vrai dossier de ce nom). */
const ROOT_SUBFOLDER = "root";
const TRASHCAN_SUBFOLDER = "trashcan";

/**
 * Champs qui n'existent QUE dans le schéma serveur (`_media_json`) : leur
 * présence suffit à reconnaître un item `remote`/`online` non étiqueté.
 * (La ligne locale du pack expose `size_bytes`, `format`, `has_tags`… jamais
 * `kind`, `status`, `created_at`, `size` ni `tags`.)
 */
const SERVER_SCHEMA_MARKERS = Object.freeze([
    "kind", "status", "trashed", "created_at", "size", "tags",
]);

/** Formats reconnus pour déduire `kind` (mêmes listes que la galerie du pack). */
export const VIDEO_FORMATS = Object.freeze(["MP4", "WEBM", "MKV", "AVI", "MOV", "M4V"]);
export const AUDIO_FORMATS = Object.freeze(["WAV", "MP3", "OGG", "FLAC", "AAC", "M4A"]);

/* ── Utils internes (aucun accès DOM) ─────────────────────────────────────── */

function _obj(value) {
    return (value && typeof value === "object") ? value : {};
}

function _str(value) {
    return (value == null) ? "" : String(value);
}

/** Chaîne nettoyée, "" si vide. */
function _text(value) {
    return _str(value).trim();
}

function _numOrNull(value) {
    if (value == null || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/**
 * Booléen d'un CHAMP D'ITEM : la ligne locale sort de SQLite (entiers 0/1) et
 * le JSON serveur sort de vrais booléens — les deux doivent tomber juste.
 * (La matrice de CAPACITÉS, elle, reste strictement `true`, cf.
 * `normalizeCapabilities` : une capacité ne se devine pas.)
 */
function _bool(value) {
    if (value === true || value === 1) return true;
    const text = _text(value).toLowerCase();
    return text === "1" || text === "true";
}

/** Extension d'un nom de fichier, SANS point ni casse forcée ("a/b.PNG" → "png"). */
function _extOf(filename) {
    const name = _str(filename);
    const dot = name.lastIndexOf(".");
    if (dot < 0 || dot === name.length - 1) return "";
    return name.slice(dot + 1);
}

/** Liste de chaînes : accepte une chaîne seule, déduplique, retire les vides. */
function _stringList(value) {
    const raw = Array.isArray(value) ? value : ((value == null) ? [] : [value]);
    const out = [];
    for (const entry of raw) {
        const item = _text(entry);
        if (item && !out.includes(item)) out.push(item);
    }
    return out;
}

/* ── 1. Schéma d'item ────────────────────────────────────────────────────── */

/**
 * Déduit `source_id` d'un item brut (quand l'hôte ne le fournit pas).
 * Ordre des règles :
 *   1. `path_canon` en `srv:<id>` → remote ;
 *   2. `path_canon` non vide (un chemin) → local ;
 *   3. `server_id` non nul → remote ;
 *   4. une marque de schéma SERVEUR (`kind`, `status`, `trashed`, `created_at`,
 *      `size`, `tags` — absents de la ligne locale) → remote ;
 *   5. sinon → `DEFAULT_SOURCE_ID` (local).
 * Une source `online` n'est jamais déduite : elle doit être déclarée.
 * @param {object} raw
 * @returns {"local"|"remote"|"online"|string}
 */
export function inferSourceId(raw) {
    const src = _obj(raw);
    const key = _text(src.path_canon);
    if (/^srv:/i.test(key)) return SOURCE_IDS.REMOTE;
    if (key) return SOURCE_IDS.LOCAL;
    if (src.server_id != null && src.server_id !== "") return SOURCE_IDS.REMOTE;
    for (const marker of SERVER_SCHEMA_MARKERS) {
        const value = src[marker];
        if (Array.isArray(value) ? value.length > 0 : (value != null && value !== "")) {
            return SOURCE_IDS.REMOTE;
        }
    }
    return DEFAULT_SOURCE_ID;
}

/** `source_id` effectif : option explicite > `raw.source_id` > déduction. */
function _resolveSourceId(raw, explicit) {
    const forced = _text(explicit);
    if (forced) return forced;
    const own = _text(_obj(raw).source_id);
    if (own) return own;
    return inferSourceId(raw);
}

/**
 * Clé métier OPAQUE d'un item : `path_canon`, sinon `srv:<server_id>`.
 * @param {object} item
 * @returns {string|null}
 */
export function itemKey(item) {
    if (!item || typeof item !== "object") return null;
    const key = _text(item.path_canon);
    if (key) return key;
    if (item.server_id != null && item.server_id !== "") return `srv:${item.server_id}`;
    return null;
}

/**
 * `server_id` d'un item : champ direct, sinon décodé depuis `srv:<id>`.
 * @param {object} item
 * @returns {number|null}
 */
export function serverIdOf(item) {
    if (!item || typeof item !== "object") return null;
    const direct = _numOrNull(item.server_id);
    if (direct != null) return direct;
    const match = /^srv:(\d+)$/.exec(_text(item.path_canon));
    return match ? Number(match[1]) : null;
}

/**
 * Clé de tri DESC pour HolafCollection (plus récent = plus grand).
 * @param {object} item
 * @returns {number}
 */
export function itemSortKey(item) {
    if (!item || typeof item !== "object") return 0;
    const mtime = _numOrNull(item.mtime);
    return mtime == null ? 0 : mtime;
}

/** `mtime` (secondes) depuis `created_at`, 0 si inexploitable. */
function _mtimeFromCreatedAt(createdAt) {
    const value = _text(createdAt);
    if (!value) return 0;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms / 1000 : 0;
}

/** `kind` d'un item : champ valide, sinon déduit du format, sinon "". */
function _resolveKind(rawKind, format) {
    const kind = _text(rawKind).toLowerCase();
    if (KINDS.includes(kind)) return kind;
    const fmt = _str(format).toUpperCase();
    if (VIDEO_FORMATS.includes(fmt)) return "video";
    if (AUDIO_FORMATS.includes(fmt)) return "audio";
    if (fmt) return "image";
    return "";
}

/**
 * Normalise un item brut (local OU serveur) vers le SCHÉMA CANONIQUE.
 * Ne mute jamais `raw`, est idempotent, et renvoie toutes les clés de
 * `ITEM_FIELDS` (jamais de clé manquante → plus de `undefined` dans l'UI).
 *
 * @param {object} raw
 * @param {{source_id?: string}} [options]
 * @returns {object}
 */
export function normalizeItem(raw, options = {}) {
    const src = _obj(raw);
    const sourceId = _resolveSourceId(src, _obj(options).source_id);
    const isLocal = sourceId === SOURCE_IDS.LOCAL;

    const filename = _str(src.filename);
    const format = (_text(src.format) || _extOf(filename)).toUpperCase();

    // Identifiant serveur : explicite, sinon `raw.id` UNIQUEMENT pour une source
    // serveur (en local `id` est la clé SQLite de la base du pack, pas un id
    // d'API → la confondre avec `server_id` ferait fuiter un id local).
    let serverId = _numOrNull(src.server_id);
    if (serverId == null && !isLocal) serverId = _numOrNull(src.id);

    // Clé opaque : `path_canon` fourni, sinon synthèse serveur `srv:<id>`.
    let pathCanon = _text(src.path_canon);
    if (!pathCanon && serverId != null) pathCanon = `srv:${serverId}`;
    if (!pathCanon) pathCanon = null;

    const statusRaw = _text(src.status) || _text(src.server_status);
    const isTrashed = (src.is_trashed != null)
        ? _bool(src.is_trashed)
        : ((src.trashed != null) ? _bool(src.trashed) : statusRaw.toLowerCase() === "trashed");
    const status = statusRaw || (isTrashed ? "trashed" : DEFAULT_STATUS);

    const mtime = _numOrNull(src.mtime);
    const size = (src.size_bytes != null) ? _numOrNull(src.size_bytes) : _numOrNull(src.size);

    return {
        path_canon: pathCanon,
        server_id: serverId,
        filename,
        subfolder: _str(src.subfolder),
        format,
        mtime: (mtime == null) ? _mtimeFromCreatedAt(src.created_at) : mtime,
        size_bytes: (size == null) ? 0 : size,
        kind: _resolveKind(src.kind, format),
        is_trashed: isTrashed,
        status,
        favorite: _bool(src.favorite),
        tags: Array.isArray(src.tags) ? src.tags.map(_str).filter((t) => t !== "") : [],
        has_prompt: _bool(src.has_prompt),
        has_workflow: _bool(src.has_workflow),
        created_at: _str(src.created_at),
        width: _numOrNull(src.width),
        height: _numOrNull(src.height),
        duration_ms: _numOrNull(src.duration_ms),
        codec: (src.codec == null || src.codec === "") ? null : _str(src.codec),
        source_id: sourceId,
        has_edit_file: _bool(src.has_edit_file),
    };
}

/**
 * Normalise une liste d'items (mêmes options que `normalizeItem`).
 * Une entrée non-objet est ignorée plutôt que de produire un item fantôme.
 * @param {Array} list
 * @param {{source_id?: string}} [options]
 * @returns {Array<object>}
 */
export function normalizeItems(list, options = {}) {
    if (!Array.isArray(list)) return [];
    return list
        .filter((raw) => raw && typeof raw === "object")
        .map((raw) => normalizeItem(raw, options));
}

/* ── 2. Matrice de capacités ─────────────────────────────────────────────── */

/** Scopes/tris : valeurs connues seulement, ordre de déclaration, sans doublon. */
function _pickKnown(list, known) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const entry of list) {
        const value = _text(entry);
        if (known.includes(value) && !out.includes(value)) out.push(value);
    }
    return out;
}

/**
 * Normalise une matrice de capacités : TOUTES les clés de `CAPABILITY_KEYS`
 * sont présentes, les booléens valent strictement `true`, les listes fermées
 * sont filtrées. Objet gelé (une capacité ne change pas en cours de session).
 *
 * @param {object|null} raw
 * @returns {Readonly<object>}
 */
export function normalizeCapabilities(raw) {
    const src = _obj(raw);
    const caps = {};
    for (const key of CAPABILITY_KEYS) {
        if (key === "searchScopes") caps[key] = _pickKnown(src.searchScopes, SEARCH_SCOPES);
        else if (key === "sortOptions") caps[key] = _pickKnown(src.sortOptions, SORT_OPTIONS);
        else caps[key] = src[key] === true;
    }
    return Object.freeze(caps);
}

/** Matrice « tout à false, aucune liste » (base explicite pour un adaptateur). */
export const DEFAULT_CAPABILITIES = normalizeCapabilities(null);

/**
 * Fige un descripteur de source : `id` non vide requis, capacités normalisées.
 * Le reste du descripteur (fonctions, libellé, pageSize…) est conservé tel quel.
 *
 * @param {object} descriptor
 * @returns {Readonly<object>}
 */
export function defineSource(descriptor) {
    if (!descriptor || typeof descriptor !== "object") {
        throw new TypeError("HolafGallery.defineSource: descripteur requis (objet)");
    }
    const id = _text(descriptor.id);
    if (!id) throw new TypeError("HolafGallery.defineSource: id requis (chaîne non vide)");
    return Object.freeze({
        ...descriptor,
        id,
        capabilities: normalizeCapabilities(descriptor.capabilities),
    });
}

/** `true` si `id` est un identifiant de source canonique. */
export function isKnownSourceId(id) {
    return KNOWN_SOURCE_IDS.includes(_text(id));
}

/* ── 2 bis. Capacités → boutons ──────────────────────────────────────────── */

/**
 * Boutons dérivés des capacités (liste complète, avec `enabled`) : l'UI ne
 * décide JAMAIS d'un bouton d'après l'identité de la source.
 *
 * @param {object|null} capabilities
 * @returns {Array<{id: string, capability: string, enabled: boolean}>}
 */
export function deriveButtons(capabilities) {
    const caps = normalizeCapabilities(capabilities);
    return BUTTON_SPECS.map((spec) => Object.freeze({
        id: spec.id,
        capability: spec.capability,
        enabled: caps[spec.capability] === true,
    }));
}

/** Identifiants des boutons réellement disponibles. */
export function enabledButtons(capabilities) {
    return deriveButtons(capabilities).filter((btn) => btn.enabled).map((btn) => btn.id);
}

/**
 * Gating lié à l'ITEM (seule politique d'item du contrat) : `trash` n'a de sens
 * que sur un média vivant, `restore` que sur un média corbeillé. Tous les autres
 * boutons ne dépendent que des capacités.
 *
 * @param {string} buttonId
 * @param {object|null} item
 * @returns {boolean}
 */
export function itemAllowsButton(buttonId, item) {
    const id = _text(buttonId);
    if (id === "trash") return !(item && _bool(item.is_trashed));
    if (id === "restore") return !!(item && _bool(item.is_trashed));
    return true;
}

/* ── 4. Actions null-safe ────────────────────────────────────────────────── */

/** Capacité qui autorise une action (null si l'action est inconnue). */
export function capabilityForAction(action) {
    const name = _text(action);
    return Object.prototype.hasOwnProperty.call(ACTION_CAPABILITIES, name)
        ? ACTION_CAPABILITIES[name]
        : null;
}

/**
 * L'action est-elle disponible ? (action = fonction ET capacité vraie)
 * @param {object|null} source provider
 * @param {string} action
 * @returns {boolean}
 */
export function hasAction(source, action) {
    return getAction(source, action) !== null;
}

/**
 * Fonction d'action liée au provider, ou `null`. Une capacité `false` rend
 * l'action indisponible MÊME si la méthode existe (garde-fou du contrat).
 *
 * @param {object|null} source
 * @param {string} action
 * @returns {Function|null}
 */
export function getAction(source, action) {
    if (!source || typeof source !== "object") return null;
    const name = _text(action);
    const fn = source[name];
    if (typeof fn !== "function") return null;
    const capability = capabilityForAction(name);
    if (capability == null) return null;
    const caps = normalizeCapabilities(source.capabilities);
    if (caps[capability] !== true) return null;
    return fn;
}

/**
 * Invoque une action de provider, ou rend `null`. JAMAIS d'exception pour une
 * action absente/refusée : c'est le point du contrat (motif historique
 * `deleteImages: null`). Les exceptions de l'hôte, elles, remontent.
 *
 * @param {object|null} source
 * @param {string} action
 * @param {Array} [args] arguments passés à l'action (`[paths, opts]`…)
 * @returns {*} résultat de l'action, ou `null`
 */
export function dispatch(source, action, args = []) {
    const fn = getAction(source, action);
    if (fn === null) return null;
    const list = Array.isArray(args) ? args : [args];
    return fn.apply(source, list);
}

/* ── 3. Filtres / tri → query ────────────────────────────────────────────── */

/**
 * Statut normalisé : valeur connue, sinon `DEFAULT_STATUS`.
 * @param {*} value
 * @returns {"complete"|"trashed"|"all"}
 */
export function normalizeStatus(value) {
    const status = _text(value).toLowerCase();
    return STATUSES.includes(status) ? status : DEFAULT_STATUS;
}

/**
 * Type normalisé : `null` = pas de filtre (`all`, vide ou inconnu).
 * @param {*} value
 * @returns {"image"|"video"|"audio"|null}
 */
export function normalizeKind(value) {
    const kind = _text(value).toLowerCase();
    return KINDS.includes(kind) ? kind : null;
}

/**
 * Tri-état favori : `true` | `false` | `null` (pas de filtre).
 * Accepte les booléens et leurs formes sérialisées ("1"/"0", "true"/"false").
 * @param {*} value
 * @returns {boolean|null}
 */
export function normalizeFavorite(value) {
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    const text = _text(value).toLowerCase();
    if (text === "1" || text === "true" || text === "yes") return true;
    if (text === "0" || text === "false" || text === "no") return false;
    return null;
}

/**
 * Tri effectif : le tri demandé s'il est DÉCLARÉ par la source, sinon le défaut
 * (défaut déclaré, sinon premier tri déclaré, sinon `DEFAULT_SORT`).
 * Un tri inconnu n'est donc JAMAIS émis tel quel.
 *
 * @param {string|null} sort
 * @param {object|null} capabilities
 * @returns {string}
 */
export function resolveSort(sort, capabilities = null) {
    const caps = normalizeCapabilities(capabilities);
    const wanted = _text(sort);
    if (wanted && caps.sortOptions.includes(wanted)) return wanted;
    if (caps.sortOptions.includes(DEFAULT_SORT)) return DEFAULT_SORT;
    if (caps.sortOptions.length > 0) return caps.sortOptions[0];
    return DEFAULT_SORT;
}

/**
 * Tris proposables à l'UI (toujours au moins le défaut).
 * @param {object|null} capabilities
 * @returns {Array<string>}
 */
export function sortChoices(capabilities = null) {
    const caps = normalizeCapabilities(capabilities);
    return caps.sortOptions.length > 0 ? caps.sortOptions.slice() : [DEFAULT_SORT];
}

/**
 * Filtres demandés mais NON honorables par cette source (diagnostic explicite :
 * un filtre prompt/workflow sur une source `filename`-only est signalé, pas
 * silencieusement ignoré).
 *
 * @param {object|null} filters
 * @param {object|null} capabilities
 * @returns {Array<string>} clés de `FILTER_KEYS` perdues
 */
export function unsupportedFilters(filters, capabilities = null) {
    const f = _obj(filters);
    const caps = normalizeCapabilities(capabilities);
    const scopes = caps.searchScopes;
    const ignored = [];
    if (_text(f.filename_search) && !scopes.includes("filename")) ignored.push("filename_search");
    if (_text(f.prompt_search) && !scopes.includes("prompt")) ignored.push("prompt_search");
    if (_text(f.workflow_search) && !scopes.includes("workflow")) ignored.push("workflow_search");
    const wantedSort = _text(f.sort);
    if (wantedSort && !caps.sortOptions.includes(wantedSort)) ignored.push("sort");
    return ignored;
}

/**
 * Traduit les filtres canoniques en QUERY canonique (objet pur, sans transport).
 * Les valeurs par défaut ne sont pas émises ; `subfolders: ["trashcan"]` bascule
 * le statut sur `trashed` (entrée Corbeille) et `"root"` devient `""` (racine) ;
 * une recherche dont la portée n'est pas déclarée est ignorée.
 *
 * @param {object|null} filters
 * @param {object|null} capabilities
 * @param {{capabilities?: object}} [options] (compatibilité : caps en 3ᵉ arg)
 * @returns {object}
 */
export function buildQuery(filters, capabilities = null, options = {}) {
    const f = _obj(filters);
    const caps = normalizeCapabilities(capabilities || _obj(options).capabilities);
    const query = {};

    // Statut + dossiers (une entrée « trashcan » implique le statut corbeille).
    let status = normalizeStatus(f.status);
    const subfolders = [];
    for (const folder of _stringList(f.subfolders)) {
        if (folder === TRASHCAN_SUBFOLDER) {
            if (status === DEFAULT_STATUS) status = "trashed";
            continue;
        }
        subfolders.push(folder === ROOT_SUBFOLDER ? "" : folder);
    }
    if (status !== DEFAULT_STATUS) query.status = status;
    if (subfolders.length > 0) query.subfolders = subfolders;

    const kind = normalizeKind(f.kind);
    if (kind) query.kind = kind;

    const tags = _stringList(f.tags);
    if (tags.length > 0) query.tags = tags;

    // Recherches : chaque portée doit être DÉCLARÉE par la source.
    const filenameQuery = _text(f.filename_search);
    if (filenameQuery && caps.searchScopes.includes("filename")) query.q = filenameQuery;
    const promptQuery = _text(f.prompt_search);
    if (promptQuery && caps.searchScopes.includes("prompt")) query.prompt_q = promptQuery;
    const workflowQuery = _text(f.workflow_search);
    if (workflowQuery && caps.searchScopes.includes("workflow")) query.workflow_q = workflowQuery;

    const from = _text(f.from);
    if (from) query.from = from;
    const to = _text(f.to);
    if (to) query.to = to;

    const favorite = normalizeFavorite(f.favorite);
    if (favorite !== null) query.favorite = favorite;

    const sort = resolveSort(f.sort, caps);
    if (sort !== DEFAULT_SORT) query.sort = sort;

    const page = _numOrNull(f.page);
    if (page != null && page >= 1) query.page = Math.floor(page);
    const limit = _numOrNull(f.limit);
    if (limit != null && limit >= 1) query.limit = Math.floor(limit);

    return query;
}

/**
 * Query canonique → paires `[clé, valeur]` (multi-valeurs répétées, booléens en
 * "1"/"0"). L'hôte en fait un `URLSearchParams`, un corps JSON ou un SQL :
 * la brique reste sans transport. `""` est CONSERVÉ pour un sous-dossier
 * (racine) et ignoré ailleurs.
 *
 * @param {object|null} query
 * @returns {Array<[string, string]>}
 */
export function queryToPairs(query) {
    const pairs = [];
    if (!query || typeof query !== "object") return pairs;
    for (const key of Object.keys(query)) {
        const value = query[key];
        if (value == null) continue;
        if (Array.isArray(value)) {
            for (const entry of value) {
                if (entry == null) continue;
                pairs.push([key, String(entry)]);
            }
            continue;
        }
        if (typeof value === "boolean") {
            pairs.push([key, value ? "1" : "0"]);
            continue;
        }
        const text = String(value);
        if (text === "") continue;
        pairs.push([key, text]);
    }
    return pairs;
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

/** API publique, agrégée pour les hôtes qui chargent le fichier en global. */
export const HolafGallery = Object.freeze({
    VERSION,
    SOURCE_IDS,
    DEFAULT_SOURCE_ID,
    KINDS,
    STATUSES,
    DEFAULT_STATUS,
    SEARCH_SCOPES,
    SORT_OPTIONS,
    DEFAULT_SORT,
    FILTER_KEYS,
    ITEM_FIELDS,
    CAPABILITY_KEYS,
    BUTTON_SPECS,
    ACTION_CAPABILITIES,
    VIDEO_FORMATS,
    AUDIO_FORMATS,
    DEFAULT_CAPABILITIES,
    normalizeItem,
    normalizeItems,
    inferSourceId,
    itemKey,
    serverIdOf,
    itemSortKey,
    normalizeCapabilities,
    defineSource,
    isKnownSourceId,
    deriveButtons,
    enabledButtons,
    itemAllowsButton,
    capabilityForAction,
    hasAction,
    getAction,
    dispatch,
    normalizeStatus,
    normalizeKind,
    normalizeFavorite,
    resolveSort,
    sortChoices,
    unsupportedFilters,
    buildQuery,
    queryToPairs,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafGallery = HolafGallery;
}

// Export ESM (import { HolafGallery } from "./holaf-gallery.js").
export default HolafGallery;

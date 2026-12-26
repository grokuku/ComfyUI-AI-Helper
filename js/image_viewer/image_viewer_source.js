/*
 * Copyright (C) 2025 Holaf
 * Holaf Utilities — Image Viewer SOURCE registry (ÉTAPE 0)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RÔLE
 * ─────────────────────────────────────────────────────────────────────────────
 * Ce module introduit un CADRE « source » (registre de providers) qui servira à
 * afficher, dans la galerie du pack, soit les médias LOCAUX (dossier output du
 * serveur ComfyUI, comportement historique), soit ceux du serveur web (étape 2).
 * À l'étape 0, UNE SEULE source est enregistrée et active : 'local'. Le
 * provider local déplace/encapsule la logique existante SANS la modifier : les
 * modules hôtes l'appellent au lieu de coder les endpoints en dur. AUCUN
 * changement de comportement observable, AUCUN switch UI (étape 1).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CONTRAT D'INTERFACE D'UN PROVIDER
 * ─────────────────────────────────────────────────────────────────────────────
 * Un provider est un objet simple (pas de classe requise). Champs/méthodes :
 *
 *   id            : string — identifiant unique ('local', plus tard 'remote').
 *   label         : string — libellé affichable (étape 1 : UI du switch).
 *   capabilities  : { edit, trash, restore, tags, export, extractInject, favorite,
 *                     serverDownload, pollDelta, mediaPlayback, preloadFull,
 *                     videoPreview, sortOptions, searchScopes }
 *                   — booléens descriptifs (contrat holaf-gallery : une capacité
 *                   absente vaut `false`, fail-closed) ; `sortOptions` est la
 *                   LISTE FERMÉE des tris honorés (sous-ensemble de `SORT_OPTIONS`,
 *                   cf. `sortChoices`/`resolveSort`), `searchScopes` celle des
 *                   portées de recherche. `trash` = corbeille,
 *                   `restore` = restauration, `tags` = écriture de tags : trois
 *                   capacités DISTINCTES qui pilotent seules les boutons
 *                   correspondants. Les actions absentes
 *                   (favorite/serverDownload en local) sont exposées à `null`.
 *                   `mediaPlayback` : lecture plein média (vidéo/audio) via
 *                   resolveMediaUrl. `preloadFull` : le plein média est une URL
 *                   directement utilisable par <img src> (préchargement possible).
 *                   Les DEUX à false signalent une source distante (Bearer, blob).
 *                   `remoteEdition` : l'écriture de la VERSION ÉDITÉE passe par
 *                   l'API DISTANTE (`saveEdition`/`resetEdition`/
 *                   `resolveEditionProject` du provider) et non par les routes
 *                   locales /holaf/images/{edition,project} — absent (donc faux)
 *                   côté local, qui garde ses routes historiques.
 *   pageSize      : number — taille de fenêtre du tableau creux.
 *   mode          : string — mode de la collection vendue ('window').
 *   itemKey(item) : string|null — clé métier stable (path_canon en local).
 *   sortKey(item) : number — clé de tri (mtime en local).
 *
 *   createCollection()            → instance HolafCollection configurée.
 *   fetchPage({offset, limit,     → Promise<{images, total_count, ...}>.
 *              filters, signal,
 *              skipCount})
 *   fetchDelta({filters,          → Promise<{images, removed_path_canons, …}>.
 *               minMtime,          Local : images > minMtime (delta min_mtime).
 *               cursor,            Serveur (étape 6) : tête de page 1 comparée à
 *               signal})           cursor {ids, total} → nouveaux en images,
 *                                  resync_reason pour une resynchro complète.
 *   fetchFilterOptions({signal})  → Promise<options filtres (subfolders…)>.
 *   fetchLastUpdateTime({signal}) → Promise<{last_update}> (poll).
 *   fetchThumbnailStats({signal}) → Promise<{generated_thumbnails_count,…}>.
 *   reportViewerActivity(active)  → Promise (heartbeat fire-and-forget).
 *   loadEdits(pathCanon, {signal})→ Promise<edits>.
 *
 *   buildThumbnailUrl(image, opts)          → string (URL de vignette).
 *   loadThumbnail(image, {signal, priority})→ Promise<Response> (raw, 202 géré
 *                                             par la brique HolafThumbCache).
 *   createThumbCache(hooks)                 → instance HolafThumbCache dédiée.
 *   prioritizeThumbnails(paths)             → Promise (fire-and-forget).
 *
 *   resolveMediaUrl(item, {signal}) → string | Promise<string|{url, revoke}>.
 *                                     Synchrone en local (string, signal ignoré :
 *                                     comportement historique). Une source
 *                                     distante renvoie une Promise d'un objet
 *                                     `{ url, revoke }` (objectURL à libérer par
 *                                     l'hôte au changement / à la fermeture).
 *   resolveInfo(item, {signal})     → Promise<métadonnées brutes>.
 *
 *   deleteImages(paths, {permanent})    → Promise<résultat> (nullable si !trash).
 *     Résultat attendu par l'hôte : `{ deleted_count, message?, details? }`.
 *   restoreImages(paths)                → Promise<résultat> (nullable si !restore).
 *     Résultat attendu par l'hôte : `{ restored_count?, message? }`.
 *   setTags(paths, {add, remove})       → Promise<résultat> (nullable si !tags).
 *     Alias accepté : `updateTags`. Résultat : `{ updated, skipped, add, remove }`.
 *   runMetadataOperation(op, paths, {force})
 *   extractMetadata(paths, {force})     → Promise<résultat> (nullable si !extractInject).
 *   injectMetadata(paths, {force})      → Promise<résultat>.
 *   prepareExport(payload, {timeout})   → Promise<résultat> (nullable si !export).
 *   exportChunkUrl({exportId, filePath, chunkIndex, chunkSize}) → URL.
 *   fetchExportChunk({…})               → Promise<Response> (raw).
 *   emptyTrashcan()                     → Promise<résultat> (nullable si !trash).
 *
 *   favorite(paths)  → Promise (nullable : non supporté en local).
 *   download(paths)  → Promise (nullable : non supporté en local).
 *
 * ACCÈS
 *   GallerySource.active()      → provider actif (défaut 'local').
 *   GallerySource.setActive(id) → bascule (PRÉSENT mais NON appelé par l'UI à
 *                                 l'étape 0 : le switch est l'étape 1).
 *   GallerySource.register(id, provider) / has(id) / list() / unregister(id).
 */

import { HolafFetch } from '../vendor/holaf/holaf-fetch.js';
import { HolafThumbCache } from '../vendor/holaf/holaf-thumbcache.js';
import { HolafCollection } from '../vendor/holaf/holaf-collection.js';
// CONTRAT COMMUN de galerie (brique VENDUE, jamais modifiée : cf.
// vendor/holaf/holaf-manifest.json, installée par `scripts/holaf install`).
// Vocabulaire de tri, liste de boutons, dérivation des boutons et gating par
// item viennent de la brique ; ils sont RÉ-EXPORTÉS plus bas sous les MÊMES
// noms qu'avant, donc AUCUN call-site ne change.
import {
    BUTTON_SPECS,
    deriveButtons,
    itemAllowsButton,
} from '../vendor/holaf/holaf-gallery.js';

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINTS DE LA SOURCE LOCALE
// SEUL endroit du module image_viewer/* (hors éditeur/UI, cf. note de fin) qui
// connaît les URL /holaf/images/*. Aucun autre module ne doit les coder en dur.
// ─────────────────────────────────────────────────────────────────────────────
export const LOCAL_ENDPOINTS = Object.freeze({
    list: '/holaf/images/list',
    filterOptions: '/holaf/images/filter-options',
    lastUpdateTime: '/holaf/images/last-update-time',
    thumbnailStats: '/holaf/images/thumbnail-stats',
    viewerActivity: '/holaf/images/viewer-activity',
    thumbnail: '/holaf/images/thumbnail',
    prioritizeThumbnails: '/holaf/images/prioritize-thumbnails',
    full: '/holaf/images/full',
    metadata: '/holaf/images/metadata',
    loadEdits: '/holaf/images/load-edits',
    delete: '/holaf/images/delete',
    deletePermanently: '/holaf/images/delete-permanently',
    restore: '/holaf/images/restore',
    extractMetadata: '/holaf/images/extract-metadata',
    injectMetadata: '/holaf/images/inject-metadata',
    prepareExport: '/holaf/images/prepare-export',
    exportChunk: '/holaf/images/export-chunk',
    emptyTrashcan: '/holaf/images/empty-trashcan',
});

// Paramètres historiques de la galerie locale (inchangés).
export const LOCAL_PAGE_SIZE = 500;

// ─────────────────────────────────────────────────────────────────────────────
// TRI — contrat `holaf-gallery`, brique VENDUE (js/vendor/holaf/)
// ─────────────────────────────────────────────────────────────────────────────
// La LOGIQUE de tri (`resolveSort`, `sortChoices`) et le défaut (`DEFAULT_SORT`)
// SONT la brique vendue : ré-exportés ici sous les mêmes noms, donc AUCUN
// call-site ne change.
//
// La LISTE fermée des tris reste un littéral LOCAL pour une raison précise :
// `tests/test_iv_list_sort.py::_js_sort_options` (parité Python ↔ JS, P3) lit
// ce littéral DANS LA SOURCE par expression régulière. Le supprimer (P4) ferait
// rougir ce test sans rien apporter au contrat : on garde donc la liste, et on
// la CONTRÔLE contre la brique — le provider serveur publie directement
// `SORT_OPTIONS` du contrat (`REMOTE_SORT_VALUES`, image_viewer_source_remote.js)
// et `js/test_iv_sort_options.mjs` exige l'égalité des deux (`?sort=` serveur ↔
// backend du pack), donc toute dérive devient rouge.
export const SORT_OPTIONS = Object.freeze([
    'created_at_desc',
    'created_at_asc',
    'name_asc',
    'name_desc',
    'size_desc',
    'size_asc',
]);

// `resolveSort` / `sortChoices` / `DEFAULT_SORT` : AUCUNE copie locale, ce sont
// littéralement les fonctions du contrat (`sortChoices` ne propose que le
// sous-ensemble déclaré par la source ; `resolveSort` ramène tout tri inconnu
// au défaut — fail-closed).
export { DEFAULT_SORT, resolveSort, sortChoices } from '../vendor/holaf/holaf-gallery.js';

const LOCAL_THUMB_CACHE_CAPACITY = 2000;
const LOCAL_THUMB_TIMEOUT_MS = 30000;
const LOCAL_THUMB_MAX_TIMEOUT_RETRIES = 4;

// Cache-buster du benchmark interne (dev). Historiquement un `let` du module
// gallery ; il vit désormais dans la source (seule propriétaire de l'URL de
// vignette) et est piloté par window.holaf.runBenchmark.
let _thumbnailCacheBuster = '';

// Les filtres « internes » (état d'UI, non reconnus par le backend) ne partent
// jamais dans le corps de /holaf/images/list.
function _requestFilters(filters) {
    const payload = { ...(filters || {}) };
    delete payload.locked_folders;
    return payload;
}

// URL de vignette : /holaf/images/thumbnail?filename&subfolder&path_canon&mtime.
// mtime = thumb_hash prioritaire (cache-buster) SUIVI de la révision d'édition
// (`_<edit_rev>`) : `thumb_hash` est la clé CANONIQUE sha1(path_canon) (elle ne
// change donc JAMAIS pour un même média — épinglée par
// tests/test_thumbnail_invalidation.py) ; c'est `edit_rev`, incrémenté à chaque
// POST/DELETE /holaf/images/edition, qui invalide le cache navigateur. Sinon
// l'ancienne vignette resterait servie (en-têtes « immutable »).
function _buildThumbnailUrl(image, { forceReload = false, cacheBuster } = {}) {
    const imageUrl = new URL(window.location.origin);
    imageUrl.pathname = LOCAL_ENDPOINTS.thumbnail;
    let buster = image.thumb_hash ? image.thumb_hash : (image.mtime || '');
    if (image.edit_rev) buster += `_${image.edit_rev}`;
    const extra = (cacheBuster !== undefined) ? cacheBuster : _thumbnailCacheBuster;
    if (extra) buster += `_${extra}`;
    const params = {
        filename: image.filename,
        subfolder: image.subfolder,
        path_canon: image.path_canon,
        mtime: buster,
    };
    if (forceReload) params.t = new Date().getTime();
    imageUrl.search = new URLSearchParams(params);
    return imageUrl.href;
}

// URL du média plein écran : /holaf/images/full (VERSION ÉDITÉE si elle existe,
// sinon ORIGINAL ; path_canon préféré, filename/subfolder/type en repli).
// mtime = cache-buster = base (mtime ou thumb_hash) + `_<edit_rev>` : la même
// révision que la vignette, pour que l'image affichée suive l'enregistrement
// d'une version éditée sans attendre l'expiration du cache « immutable ».
function _buildFullImageUrl(image) {
    if (!image) return '';
    const url = new URL(window.location.origin);
    url.pathname = LOCAL_ENDPOINTS.full;
    let fullBuster = String(image.mtime || image.thumb_hash || '');
    if (image.edit_rev) fullBuster += `_${image.edit_rev}`;
    const params = { mtime: fullBuster };
    if (image.path_canon) {
        params.path_canon = image.path_canon;
    } else {
        params.filename = image.filename;
        params.subfolder = image.subfolder || '';
        params.type = 'output';
    }
    url.search = new URLSearchParams(params);
    return url.href;
}

// URL d'un chunk d'export : /holaf/images/export-chunk?export_id&file_path…
function _buildExportChunkUrl({ exportId, filePath, chunkIndex, chunkSize }) {
    const url = new URL(window.location.origin);
    url.pathname = LOCAL_ENDPOINTS.exportChunk;
    url.search = new URLSearchParams({
        export_id: exportId,
        file_path: filePath,
        chunk_index: chunkIndex,
        chunk_size: chunkSize,
    });
    return url;
}

// ─────────────────────────────────────────────────────────────────────────────
// PROVIDER 'local' — reproduit À L'IDENTIQUE le comportement historique.
// ─────────────────────────────────────────────────────────────────────────────
const localSource = {
    id: 'local',
    label: 'Local',
    capabilities: Object.freeze({
        edit: true,
        trash: true,
        // `restore` est une capacité DISTINCTE dans le contrat (holaf-gallery :
        // edit, trash, restore, tags, …) ; le local restaure aussi, donc il la
        // déclare explicitement. Sans cette ligne, le bouton « Restaurer »
        // resterait désactivé en local une fois le gating passé sur `restore`.
        restore: true,
        export: true,
        extractInject: true,
        favorite: false,        // pas de favori côté serveur local
        serverDownload: false,  // pas de téléchargement serveur en local
        pollDelta: true,
        mediaPlayback: true,    // vidéo/audio lus depuis l'URL /holaf/images/full
        preloadFull: true,      // plein média = URL directe (préchargeable)
        // Aperçu VIDÉO au survol (animation de la vignette) : le principe
        // historique de la galerie locale, partagé avec la source serveur.
        videoPreview: true,
        // Tris HONORÉS par POST /holaf/images/list (whitelist serveur
        // `LOCAL_SORT_SQL`). Déclarer cette liste est ce qui fait apparaître le
        // <select> de tri dans le pane local : l'UI ne teste jamais l'identité
        // de la source pour l'afficher.
        sortOptions: Object.freeze(SORT_OPTIONS.slice()),
    }),
    pageSize: LOCAL_PAGE_SIZE,
    mode: 'window',
    itemKey: (item) => (item && item.path_canon) || null,
    sortKey: (item) => (item && item.mtime) || 0,

    // — Collection (tableau creux + fenêtres) configurée pour le local —
    createCollection() {
        return HolafCollection.create({
            pageSize: LOCAL_PAGE_SIZE,
            mode: 'window',
            getId: this.itemKey,
            sortKey: this.sortKey,
        });
    },

    // — Données —
    fetchPage({ offset = 0, limit = null, filters = null, signal = undefined, skipCount = false } = {}) {
        const payload = _requestFilters(filters);
        if (limit != null) {
            payload.limit = limit;
            payload.offset = offset;
        }
        if (skipCount) payload.skip_count = true;
        return HolafFetch.post(LOCAL_ENDPOINTS.list, { body: payload, signal });
    },

    fetchDelta({ filters = null, minMtime = 0, signal = undefined } = {}) {
        const payload = _requestFilters(filters);
        payload.min_mtime = minMtime;
        return HolafFetch.post(LOCAL_ENDPOINTS.list, { body: payload, signal });
    },

    fetchFilterOptions({ signal = undefined } = {}) {
        return HolafFetch.get(LOCAL_ENDPOINTS.filterOptions, { cache: 'no-store', signal });
    },

    fetchLastUpdateTime({ signal = undefined } = {}) {
        return HolafFetch.get(LOCAL_ENDPOINTS.lastUpdateTime, { cache: 'no-store', signal });
    },

    fetchThumbnailStats({ signal = undefined } = {}) {
        return HolafFetch.get(LOCAL_ENDPOINTS.thumbnailStats, { signal });
    },

    reportViewerActivity(isActive) {
        return HolafFetch.post(LOCAL_ENDPOINTS.viewerActivity, { body: { active: isActive } });
    },

    loadEdits(pathCanon, { signal = undefined } = {}) {
        return HolafFetch.get(
            `${LOCAL_ENDPOINTS.loadEdits}?path_canon=${encodeURIComponent(pathCanon)}`,
            { signal },
        );
    },

    // — Vignettes —
    buildThumbnailUrl(image, opts) {
        return _buildThumbnailUrl(image, opts);
    },

    // raw:true → la brique HolafThumbCache gère 202 + Retry-After + blob ;
    // timeout:0 → un seul garde-temps (relais du signal de l'appelant).
    loadThumbnail(image, { signal = undefined, priority = undefined } = {}) {
        return HolafFetch.get(
            _buildThumbnailUrl(image, { forceReload: !!image._forceReload }),
            {
                raw: true,
                signal,
                timeout: 0,
                priority: priority >= HolafThumbCache.PRIORITY_HIGH ? 'high' : 'low',
            },
        );
    },

    // Factory : l'instance est dédiée à la source active ; les hooks dépendants
    // du DOM de l'hôte (onPending → grille, etc.) sont injectés par l'appelant.
    createThumbCache(hooks = {}) {
        const provider = this;
        return HolafThumbCache.create({
            capacity: LOCAL_THUMB_CACHE_CAPACITY,
            strategy: 'blob',
            getId: (image) => (image && image.path_canon) || null,
            load: (image, opts) => provider.loadThumbnail(image, opts),
            retry: { max: LOCAL_THUMB_MAX_TIMEOUT_RETRIES, delayMs: 3000 },
            timeoutMs: LOCAL_THUMB_TIMEOUT_MS,
            onError: () => {},
            // Priorisation backend : la brique absorbe débounce + flush anticipé,
            // la source ne garde que le transport (POST fire-and-forget).
            onPrioritize: (paths) => { provider.prioritizeThumbnails(paths); },
            ...hooks,
        });
    },

    prioritizeThumbnails(paths) {
        return HolafFetch.post(LOCAL_ENDPOINTS.prioritizeThumbnails, { body: { paths_canon: paths } })
            .catch(() => {});
    },

    // Benchmark interne : force des URL de vignette uniques (bypass cache navigateur).
    setThumbnailCacheBuster(value) {
        _thumbnailCacheBuster = value || '';
    },

    // — Média / infos (métier) —
    resolveMediaUrl(image /*, { signal } */) {
        return _buildFullImageUrl(image);
    },

    // — Aperçu vidéo au survol —
    // MÊME transport que le plein média local : une URL same-origin
    // (`/holaf/images/full`) que le navigateur streame et CACHE (cache-buster
    // mtime) — aucun blob, aucune révocation. Renvoie une chaîne (le hover
    // gère indifféremment chaîne et { url, revoke }).
    resolvePreviewMediaUrl(image /*, { signal } */) {
        return _buildFullImageUrl(image);
    },

    resolveInfo(image, { signal = undefined } = {}) {
        const url = new URL(window.location.origin);
        url.pathname = LOCAL_ENDPOINTS.metadata;
        url.search = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder || '' });
        return HolafFetch.get(url.href, { signal, cache: 'no-store' });
    },

    // — Actions (toutes présentes en local) —
    deleteImages(paths, { permanent = false } = {}) {
        const endpoint = permanent ? LOCAL_ENDPOINTS.deletePermanently : LOCAL_ENDPOINTS.delete;
        return HolafFetch.post(endpoint, { body: { paths_canon: paths } });
    },

    restoreImages(paths) {
        return HolafFetch.post(LOCAL_ENDPOINTS.restore, { body: { paths_canon: paths } });
    },

    runMetadataOperation(operation, paths, { force = false } = {}) {
        const endpoint = operation === 'inject' ? LOCAL_ENDPOINTS.injectMetadata : LOCAL_ENDPOINTS.extractMetadata;
        return HolafFetch.post(endpoint, { body: { paths_canon: paths, force: !!force } });
    },

    extractMetadata(paths, opts) {
        return this.runMetadataOperation('extract', paths, opts);
    },

    injectMetadata(paths, opts) {
        return this.runMetadataOperation('inject', paths, opts);
    },

    prepareExport(payload, { timeout = 0 } = {}) {
        return HolafFetch.post(LOCAL_ENDPOINTS.prepareExport, { body: payload, timeout });
    },

    exportChunkUrl(opts) {
        return _buildExportChunkUrl(opts);
    },

    fetchExportChunk(opts) {
        return HolafFetch.get(_buildExportChunkUrl(opts), { raw: true });
    },

    emptyTrashcan() {
        return HolafFetch.post(LOCAL_ENDPOINTS.emptyTrashcan);
    },

    // Non supportées en local (l'UI de l'étape 1 les masquera).
    favorite: null,
    download: null,
};

// ─────────────────────────────────────────────────────────────────────────────
// REGISTRE
// ─────────────────────────────────────────────────────────────────────────────
const _sources = new Map();
let _activeId = 'local';

export const GallerySource = {
    register(id, provider) {
        if (!id || typeof id !== 'string') {
            throw new Error('GallerySource.register: id requis (string non vide)');
        }
        if (!provider || typeof provider !== 'object') {
            throw new Error('GallerySource.register: provider requis (objet)');
        }
        _sources.set(id, provider);
        return provider;
    },

    has(id) { return _sources.has(id); },

    /**
     * Provider enregistré sous `id` (ou `null`). Accesseur GÉNÉRIQUE : l'UI s'en
     * sert pour dériver un rendu (ex. les options de tri) des CAPACITÉS de la
     * source concernée, sans jamais tester son identité.
     * @param {string} id
     * @returns {object|null}
     */
    providerOf(id) { return _sources.get(id) || null; },

    list() { return Array.from(_sources.keys()); },

    activeId() { return _activeId; },

    active() {
        const provider = _sources.get(_activeId);
        if (!provider) {
            throw new Error(`GallerySource: source active inconnue « ${_activeId} »`);
        }
        return provider;
    },

    // Présent dès l'étape 0 (contrat), mais NON appelé par l'UI tant que le
    // switch local ↔ serveur (étape 1) n'existe pas.
    setActive(id) {
        if (!_sources.has(id)) {
            throw new Error(`GallerySource: source inconnue « ${id} »`);
        }
        _activeId = id;
        return _sources.get(id);
    },

    unregister(id) {
        return _sources.delete(id);
    },
};

// Enregistrement de la source locale (défaut).
GallerySource.register('local', localSource);

// ─────────────────────────────────────────────────────────────────────────────
// CAPACITÉS → BOUTONS — contrat `holaf-gallery`, brique VENDUE
// ─────────────────────────────────────────────────────────────────────────────
/**
 * RÈGLE DU CONTRAT (js/vendor/holaf/holaf-gallery.js) : l'UI ne décide JAMAIS
 * de la disponibilité d'un bouton d'après l'IDENTITÉ de la source (aucun
 * `if (source === 'remote')`) — elle la DÉRIVE de la matrice de capacités du
 * provider actif (`deriveButtons`), puis applique le gating lié à l'item
 * (`itemAllowsButton`). Une capacité absente ou non booléenne vaut `false`
 * (fail-closed) : une source qui ne déclare rien n'obtient aucun bouton.
 *
 * `BUTTON_SPECS`, `deriveButtons` et `itemAllowsButton` SONT la brique : plus
 * aucune copie locale, seulement un ré-export sous les mêmes noms (aucun
 * call-site ne change).
 */
export { BUTTON_SPECS, deriveButtons, itemAllowsButton };

/**
 * Bouton disponible pour la source ACTIVE ? (`capabilities[spec.capability]`
 * strictement `true`). Sans `capabilities` explicite, la matrice du provider
 * actif du registre est utilisée.
 *
 * ADAPTATEUR LOCAL (légitime, ce n'est pas une copie du contrat) : la brique
 * expose `deriveButtons`/`itemAllowsButton` mais PAS cette composition
 * `bouton → capacité de la source active`, qui dépend du registre de ce pack.
 * @param {string} buttonId
 * @param {object|null} [capabilities]
 * @returns {boolean}
 */
export function buttonEnabled(buttonId, capabilities = null) {
    const caps = capabilities || (GallerySource.active().capabilities || {});
    const spec = deriveButtons(caps).find((btn) => btn.id === buttonId);
    return !!(spec && spec.enabled);
}

export { localSource };
export default GallerySource;

/*
 * NOTE (hors provider, à trancher à l'étape suivante) :
 *   - image_viewer_editor.js garde ses endpoints d'ÉDITION
 *     (/holaf/images/load-edits|save-edits|delete-edits|rollback-video|
 *      process-video) : l'édition n'est pas dans le contrat d'actions de
 *     l'étape 0 (delete/restore/favorite/download) et le module éditeur n'est
 *     pas dans le périmètre. À déplacer dans une capacité `edit` si l'étape 1
 *     l'exige.
 *   - image_viewer_ui.js garde /holaf/images/maintenance/clean-thumbnails et
 *     /holaf/images/regenerate-failed (bouton « Regenerate thumbnails ») :
 *     maintenance technique, indépendante de la source de données affichée.
 *   - l'aperçu d'édition au survol (image_viewer_gallery.js) utilise désormais
 *     GallerySource.active().loadEdits() ; image_viewer_editor.js conserve le
 *     même endpoint en propre (édition hors périmètre, cf. ci-dessus).
 */

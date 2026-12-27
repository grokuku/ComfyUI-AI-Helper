/*
 * Copyright (C) 2025 Holaf
 * Holaf Utilities - Image Viewer Gallery Module
 *
 * MAJOR REFACTOR: Implements high-performance virtualized scrolling with NETWORK CANCELLATION.
 * INCLUDES: Built-in Benchmark Tool to test concurrency limits.
 * FIX: Added strict 30s TIMEOUT to prevent queue deadlocks on stalled requests.
 * UPDATE: Added video click handler.
 * UPDATE: Added Video Hover Preview logic with Soft Edit support.
 * UPDATE (Optim): Integrated LRU Cache to prevent re-fetching recent thumbnails.
 * UPDATE (Optim): Standard concurrency limit (6) restored thanks to In-Memory Stats.
 * FIX: Removed JS-forced object-fit for images (let CSS handle it).
 * FIX: Video preview now inherits object-fit from the underlying image via getComputedStyle.
 * FIX: Playback Rate applied to hover preview video.
 * FIX: Active video edit indicator.
 * FIX: Corrected API endpoint for hover edits.
 * FIX: Gallery disappearing thumbnails — robust load queue with generation counter,
 *       deduplication of activeThumbnailLoads decrements, and idle-restart mechanism.
 * UPDATE (brique): Le cache LRU, la file bornée, la dédup in-flight, le prefetch,
 *       le timeout + retries bornés, le protocole 202 + Retry-After et la
 *       priorisation des vignettes visibles sont délégués à la brique PUR-JS
 *       vendor/holaf/holaf-thumbcache.js ; la source active (GallerySource,
 *       image_viewer_source.js) porte l'URL + HolafFetch et ce module ne garde
 *       que les hooks DOM et le rendu (placeholder -> <img>).
 * UPDATE (brique): Le layout virtualisé (sizer + surface absolus, colonnes/gap/
 *       buffer), le pool de cellules recyclées + squelettes, le resize avec
 *       ancrage de rangée, la sélection mono/multi (shift/ctrl) et le
 *       scroll/alignement sont délégués à la brique DOM GÉNÉRIQUE
 *       vendor/holaf/holaf-virtual-grid.js (HolafGrid). Ce module devient un
 *       ADAPTATEUR : il fournit à la grille la source de données (via
 *       image_viewer_data.js), le renderer de cellule (icônes ✎/🎥/🎵,
 *       checkbox, hover vidéo, vignette) et rebranche ses call-sites
 *       historiques via la façade viewer.gallery.*. La navigation clavier
 *       reste tenue par image_viewer_navigation.js (le clavier de la grille est
 *       désactivé ici : keyboard:false).
 */

import "../aih_strings.js";
import { imageViewerState } from "./image_viewer_state.js";
import { aihIconSvg } from "../aih_icons.js";
import { HolafThumbCache } from "../vendor/holaf/holaf-thumbcache.js";
import { HolafGrid } from "../vendor/holaf/holaf-virtual-grid.js";
import { showToast } from "../aih_toast_bridge.js";
import { showFullscreenView, getFullImageUrl } from './image_viewer_navigation.js';
import { GallerySource } from './image_viewer_source.js';
// L'outil d'édition (miniPaint) : le CRAYON d'une vignette l'ouvre DIRECTEMENT
// (il n'y a plus de « mode édition » intermédiaire à travers la vue zoom).
import { openForCurrentImage as openMinipaintForCurrentImage } from './image_viewer_minipaint.js';
// Restauration de l'état de travail mémorisé (défilement + élément actif) de la
// source active, à la demande de l'hôte (ouverture du panneau / bascule).
import { restoreGalleryView } from './image_viewer_persist.js';
import {
    PAGE_SIZE, getWindowStart, isWindowLoaded, isWindowLoading,
    getLoadingPromise, registerLoading, unregisterLoading,
    setWindowLoaded, resetWindowCache, getImageAt, getMissingWindowStarts,
    forEachLoadedImage
} from './image_viewer_data.js';

// Helper i18n central : traduit via AIH.I18n (clé brute si absente).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === "function" ? I.t(key, params) : key;
};

// --- Configuration ---
const HOVER_DELAY_MS = 100; // Slight delay before playing video to prevent crazy flashing when moving mouse fast

// Debounce for backend thumbnail prioritization (rapid scrolling must not spam it)
const PRIORITIZE_DEBOUNCE_MS = 300;
// Flush early when the pending path set grows too large during a long scroll
const PRIORITIZE_FLUSH_THRESHOLD = 1000;

// Standard browser limit is 6. With the new backend architecture (In-Memory Stats),
// we can safely use the full pipe without fearing DB locks.
let currentConcurrencyLimit = 6;
const PREFETCH_ROWS = 8; // Number of rows ahead of viewport to prefetch thumbnails for
let benchmarkCacheBuster = ''; // Used to bypass browser cache during tests
let benchmarkStartTime = 0;
let benchmarkTotalItems = 0;
let isBenchmarking = false;

const VIDEO_FORMATS = ['MP4', 'WEBM', 'MKV', 'AVI', 'MOV', 'M4V'];
const AUDIO_FORMATS = ['WAV', 'MP3', 'OGG', 'FLAC', 'AAC', 'M4A'];

// --- HOLAF THUMB CACHE (brique holaf-thumbcache, via la source active) ---
// Le cache LRU, la file bornée, la dédup in-flight, le prefetch, le timeout +
// retries bornés, le protocole 202 + Retry-After et la priorisation des
// vignettes visibles sont gérés par la brique PUR-JS holaf-thumbcache.
// La SOURCE ACTIVE (GallerySource) construit la factory (URL de vignette +
// HolafFetch) ; gallery.js ne fournit que les hooks dépendants du DOM/UI
// (onPending → marqueur « pending » de la grille) et le rendu DOM.
//
// Basculable : le cache est DÉDIÉ à la source active (local : URL same-origin ;
// remote : /api/media/<id>/thumbnail + Bearer via blob). Sur un switch, il est
// RECRÉÉ (rebindThumbCache) pour que les vignettes repartent avec le bon
// transport — sinon le cache local resterait branché sur une source serveur.
function buildThumbCache() {
    return GallerySource.active().createThumbCache({
        concurrency: currentConcurrencyLimit,
        // 202 : marquer la cellule "pending" (placeholder gris) au lieu d'une image cassée.
        onPending: (image) => {
            if (grid) grid.markPending(image.path_canon);
        },
        // Les échecs terminaux sont gérés PAR REQUÊTE (overlay sur la cellule) dans
        // loadThumbnail() ; onError n'est qu'un filet de sécurité.
        onError: () => {},
        visibleDebounceMs: PRIORITIZE_DEBOUNCE_MS,
        visibleFlushThreshold: PRIORITIZE_FLUSH_THRESHOLD,
    });
}
let thumbCache = buildThumbCache();
let thumbCacheSourceId = GallerySource.activeId();

/** Recrée le cache de vignettes si la source active a changé (switch de source). */
function rebindThumbCache() {
    const current = GallerySource.activeId();
    if (current === thumbCacheSourceId) return false;
    try { thumbCache.clear(); } catch (e) { /* un cache qui refuse de se vider ne bloque pas */ }
    thumbCache = buildThumbCache();
    thumbCacheSourceId = current;
    return true;
}

// Shim de compatibilité : les call-sites historiques lisent `thumbnailCache`.
const thumbnailCache = {
    has: (pathCanon) => thumbCache.has(pathCanon),
    // get historique = lecture QUI rafraîchit la récence (touch).
    get: (pathCanon) => thumbCache.touch(pathCanon),
    clear: () => thumbCache.clear(),
};

// --- Module-level state ---
let viewerInstance = null;
let galleryEl = null;
let grid = null;                     // instance HolafGrid (une galerie = une grille)
let windowFetchDebounceTimer = null;
const WINDOW_FETCH_DEBOUNCE_MS = 200;
let lastPrefetchEnd = -1;

// Track hover timeouts for video preview race condition prevention
const hoverTimeouts = new Map();

// --- EXPOSED BENCHMARK TOOL ---
if (!window.holaf) window.holaf = {};

window.holaf.runBenchmark = (concurrency = 6) => {
    console.clear();
    console.log(`🚀 STARTING BENCHMARK with Concurrency: ${concurrency}`);

    // 1. Setup Benchmark Environment
    currentConcurrencyLimit = concurrency;
    thumbCache.setConcurrency(concurrency);
    benchmarkCacheBuster = `bench_${Date.now()}`; // Unique ID to bypass browser cache
    GallerySource.active().setThumbnailCacheBuster(benchmarkCacheBuster);
    isBenchmarking = true;
    thumbnailCache.clear(); // Clear cache for fair test

    // 2. Reset Gallery
    if (viewerInstance && grid) {
        // Cancel everything current
        thumbCache.abort();

        // Full rebuild to force re-loading from scratch (cache was cleared).
        grid.render(true);

        // 3. Start Timer and Trigger Render
        setTimeout(() => {
            const visibleCount = getVisibleItemCount();
            console.log(`📸 Target: Loading ${visibleCount} visible images from scratch...`);
            benchmarkTotalItems = visibleCount;
            benchmarkStartTime = performance.now();

            // Force re-layout and load
            grid.render(true);
        }, 100);
    } else {
        console.error("Gallery not initialized. Open the Image Viewer first.");
    }
};

function getVisibleItemCount() {
    if (!galleryEl || !grid) return 0;
    const m = grid.getMetrics();
    const viewportHeight = galleryEl.clientHeight;
    const itemHeightWithGap = m.itemHeight + m.gap;
    if (itemHeightWithGap <= 0) return 0;
    const rowsVisible = Math.ceil(viewportHeight / itemHeightWithGap) + 1; // +1 buffer
    return Math.min(rowsVisible * Math.max(1, m.columns), imageViewerState.getState().images.length);
}

function checkBenchmarkCompletion() {
    if (!isBenchmarking || !grid) return;

    // Rien en vol / en file / planifié → benchmark terminé
    if (thumbCache.stats().pending === 0) {
        // Double check: are all visible placeholders actually loaded?
        const visiblePlaceholders = Array.from(grid.surface.querySelectorAll('.holaf-viewer-thumbnail-placeholder'));
        const allLoaded = visiblePlaceholders.every(p => p.dataset.thumbnailLoadingOrLoaded === 'true' || p.dataset.thumbnailLoadingOrLoaded === 'error');

        if (allLoaded) {
            const endTime = performance.now();
            const duration = (endTime - benchmarkStartTime) / 1000; // seconds
            const speed = (benchmarkTotalItems / duration).toFixed(2);

            console.log(`🏁 BENCHMARK COMPLETE`);
            console.log(`-----------------------------------`);
            console.log(`threads:  ${currentConcurrencyLimit}`);
            console.log(`time:     ${duration.toFixed(3)}s`);
            console.log(`speed:    ${speed} images/sec`);
            console.log(`-----------------------------------`);

            // Reset benchmark state
            isBenchmarking = false;
            benchmarkCacheBuster = '';
            GallerySource.active().setThumbnailCacheBuster('');

            showToast({
                message: t('iv.benchmarkResult', { threads: currentConcurrencyLimit, speed, time: duration.toFixed(2) }),
                type: 'success',
                html: true
            });
        }
    }
}

// --- Internal Functions ---

function getThumbSize() {
    const s = imageViewerState.getState();
    return (s.ui && s.ui.thumbnail_size) ? s.ui.thumbnail_size : 150;
}

// --- Cell renderer (injecté dans la grille) ---
// La brique HolafGrid ne connaît AUCUNE notion métier : elle délègue au module
// la construction/rafraîchissement/nettoyage des cellules, les slots (checkbox)
// et les actions (icône zoom / plein écran).
function createCell() {
    const placeholder = document.createElement('div');
    placeholder.className = 'holaf-viewer-thumbnail-placeholder';
    placeholder.style.position = 'absolute';

    const actionIcon = document.createElement('div');
    actionIcon.className = 'holaf-viewer-edit-icon';
    // Action par défaut : « zoom ». `updateCell` la REJOUE à chaque liaison
    // (« edit » pour le crayon d'une image éditable, « zoom » pour la loupe,
    // la vidéo et l'audio) — la cellule étant recyclée par le pool.
    actionIcon.setAttribute('data-holaf-action', 'zoom');
    placeholder._actionIcon = actionIcon;
    placeholder.appendChild(actionIcon);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'holaf-viewer-thumb-checkbox';
    checkbox.title = t('iv.selectImage');
    placeholder._checkbox = checkbox;
    placeholder.appendChild(checkbox);

    // Badge FAVORI : présent dans CHAQUE cellule (le pool recycle les cellules),
    // rendu VISIBLE uniquement par `.holaf-favorite` (cf. applyFavoriteClass) —
    // donc aucun re-rendu de cellule ni rechargement de vignette au moment de la
    // bascule. Icône décorative (aria-hidden posée par la façade) : l'état est
    // porté sémantiquement par `aria-pressed` du bouton de bascule.
    const favoriteBadge = document.createElement('span');
    favoriteBadge.className = 'holaf-viewer-favorite-badge';
    favoriteBadge.innerHTML = aihIconSvg('star', { size: 12 });
    placeholder._favoriteBadge = favoriteBadge;
    placeholder.appendChild(favoriteBadge);

    return placeholder;
}

// Nettoie les enfants dynamiques + les écouteurs spécifiques AVANT (re)liaison
// ou mise au pool : la cellule est recyclée par la brique.
function cleanupCell(el) {
    if (el._hoverCleanup) {
        el._hoverCleanup();
        el._hoverCleanup = null;
    }
    const path = el.dataset.pathCanon;
    if (path && hoverTimeouts.has(path)) {
        clearTimeout(hoverTimeouts.get(path));
        hoverTimeouts.delete(path);
    }
    const oldImg = el.querySelector('img');
    if (oldImg) oldImg.remove();
    releaseHoverPreview(el);
    const oldError = el.querySelector('.holaf-viewer-error-overlay');
    if (oldError) oldError.remove();
    const oldFsIcon = el.querySelector('.holaf-viewer-fullscreen-icon');
    if (oldFsIcon) oldFsIcon.remove();
    el._hoverGeneration = 0;
}

function updateCell(el, image, ctx) {
    const id = image.path_canon;
    cleanupCell(el);
    el.dataset.pathCanon = id;
    el.classList.remove('active', 'error');

    const isVideo = VIDEO_FORMATS.includes(image.format);
    const isAudio = AUDIO_FORMATS.includes(image.format);
    // Pastille « édition » : deux marques distinctes — le sidecar `.edt` de
    // l'ancien éditeur (`has_edit_file`) ET la VERSION ÉDITÉE miniPaint
    // (`has_edition`, fichier `edit/<base>_edited.<ext>`). Les deux allument
    // le même voyant : l'utilisateur voit qu'une édition est enregistrée.
    const hasAnyEdit = !!(image.has_edit_file || image.has_edition);
    const actionIcon = el._actionIcon;
    actionIcon.classList.remove('active');
    // Action portée par l'icône de la cellule (déléguée à la grille) :
    //   - « edit » : le CRAYON d'une image éditable ouvre l'ÉDITEUR (miniPaint)
    //     directement, sans passer par la vue « affichage en grand » ;
    //   - « zoom » : la loupe (source non éditable), la vidéo et l'audio
    //     ouvrent la vue « affichage en grand » (miniatures > grand > plein écran).
    let actionId = 'zoom';
    if (isVideo) {
        actionIcon.innerHTML = '🎥';
        actionIcon.title = t('iv.playVideo');
        if (hasAnyEdit) actionIcon.classList.add('active');
        // Aperçu au survol = source capable de résoudre une URL d'aperçu
        // (local : URL same-origin ; serveur : blob Bearer + cache local).
        // `capabilities.videoPreview` porte cette règle pour les deux sources.
        if (GallerySource.active().capabilities.videoPreview) {
            el._hoverCleanup = attachVideoHoverListeners(el, image);
        }
    } else if (isAudio) {
        actionIcon.innerHTML = '\uD83C\uDFB5';
        actionIcon.title = t('iv.playAudio');
        if (hasAnyEdit) actionIcon.classList.add('active');
    } else {
        // Source éditable → icône crayon (elle ouvre l'ÉDITEUR). Sinon
        // (serveur : edit:false) → icône loupe : la cellule ouvre la visionneuse.
        const editEnabled = GallerySource.active().capabilities.edit !== false;
        actionIcon.innerHTML = editEnabled ? '✎' : '🔍';
        actionIcon.title = editEnabled ? t('iv.editImage') : t('iv.viewImage');
        if (editEnabled) actionId = 'edit';
        if (hasAnyEdit) actionIcon.classList.add('active');
    }
    actionIcon.setAttribute('data-holaf-action', actionId);
    if (ctx && ctx.refresh) actionIcon.classList.add('active');

    delete el.dataset.thumbnailLoadingOrLoaded;
    loadThumbnail(el, image, !!(ctx && ctx.refresh));

    const active = imageViewerState.getState().activeImage;
    el.classList.toggle('active', !!(active && active.path_canon === id));
}

function releaseCell(el) {
    cleanupCell(el);
    const path = el.dataset.pathCanon;
    if (path) thumbCache.cancel(path);
    el.classList.remove('active', 'error', 'holaf-grid-cell--pending');
    delete el.dataset.thumbnailLoadingOrLoaded;
}

// --- Thumbnail render (adaptateur brique → DOM) ---
// La brique holaf-thumbcache tient le cache, la concurrence, la dédup in-flight,
// le timeout + retries bornés et le protocole 202 + Retry-After. Ici on ne fait
// que : demander la vignette (request haute priorité), dessiner le <img> au
// succès, poser l'overlay d'erreur à l'échec terminal, nettoyer sur annulation.
function isAbortError(err) {
    return !!err && (err.name === 'AbortError' || err.aborted === true);
}

function loadThumbnail(el, image, forceReload = false) {
    const pathCanon = image.path_canon;

    // Force reload (édition d'image) : purge la valeur cachée puis recharge (le
    // paramètre `t` est ajouté par la source (buildThumbnailUrl) via `_forceReload`).
    if (forceReload) {
        thumbCache.invalidate(pathCanon);
        const oldImg = el.querySelector('img');
        if (oldImg) oldImg.remove();
    } else if (el.dataset.thumbnailLoadingOrLoaded === 'true') {
        return;
    }

    // Cache-hit : dessin immédiat (touch = rafraîchit la récence LRU).
    const cachedUrl = thumbnailCache.get(pathCanon);
    if (!forceReload && cachedUrl) {
        drawThumbnail(el, cachedUrl, image);
        return;
    }

    // Visual feedback for loading (optional: could be a spinner)
    el.dataset.thumbnailLoadingOrLoaded = "loading";
    el.classList.remove('error');
    const existingError = el.querySelector('.holaf-viewer-error-overlay');
    if (existingError) existingError.remove();

    const item = forceReload ? { ...image, _forceReload: true } : image;

    return thumbCache.request(item, HolafThumbCache.PRIORITY_HIGH).then((objectURL) => {
        if (!el.isConnected) {
            // Cellule évincée : la vignette est en cache, le prochain rendu la
            // reprendra via le cache-hit. Rien à dessiner ici.
            return;
        }
        drawThumbnail(el, objectURL, image);
    }).catch((err) => {
        if (isAbortError(err)) {
            // Annulation (syncGallery) : le blob n'est pas caché ; on rend l'item
            // à la file pour qu'il soit rechargé quand il revient à l'écran.
            if (el.isConnected) delete el.dataset.thumbnailLoadingOrLoaded;
            return;
        }
        // Échec terminal (timeout après retries bornés, HTTP non-2xx, réseau).
        if (!el.isConnected) return;
        el.classList.add('error');
        el.dataset.thumbnailLoadingOrLoaded = "error";
        const errorDiv = document.createElement('div');
        errorDiv.className = 'holaf-viewer-error-overlay';
        errorDiv.textContent = (err && err.timedOut) ? t('iv.timeout') : t('iv.err');
        el.appendChild(errorDiv);
    }).finally(() => {
        if (isBenchmarking) checkBenchmarkCompletion();
    });
}

function drawThumbnail(el, url, image) {
    const img = document.createElement('img');
    img.className = "holaf-image-viewer-thumbnail";
    img.src = url;
    // --- FIX: REMOVED forced JS style for images. CSS classes handle it. ---
    img.style.objectFit = '';
    img.onload = () => {
        addFullscreenIcon(el, image);
    };

    const oldImg = el.querySelector('img');
    if (oldImg) oldImg.remove();

    el.prepend(img);
    el.dataset.thumbnailLoadingOrLoaded = "true";
}

function addFullscreenIcon(placeholder, image) {
    if (!placeholder.querySelector('.holaf-viewer-fullscreen-icon')) {
        const fsIcon = document.createElement('div');
        fsIcon.className = 'holaf-viewer-fullscreen-icon';
        fsIcon.setAttribute('data-holaf-action', 'fullscreen');
        // Icône « maximize » de la brique : le badge ouvre la vue plein écran
        // dédiée (bloc sans état, refermé par sa propre croix). `size: 16` = la
        // taille de texte du badge ; la couleur vient de `currentColor` (blanc
        // posé par `.holaf-viewer-fullscreen-icon`). L'icône est DÉCORATIVE
        // (`aria-hidden` posé par la façade) : le sens est porté par le badge.
        fsIcon.innerHTML = aihIconSvg('maximize', { size: 16 });
        const fullscreenLabel = t('iv.viewFullscreen');
        fsIcon.title = fullscreenLabel;
        // ── Accessibilité du badge (phase 2c) ────────────────────────────────
        // C'était un <div> cliquable SANS équivalent clavier : il devient un
        // bouton exposé (role + tabindex + nom accessible) et s'active avec
        // Entrée et Espace (Espace prévient le défilement de la grille).
        fsIcon.setAttribute('role', 'button');
        fsIcon.setAttribute('tabindex', '0');
        fsIcon.setAttribute('aria-label', fullscreenLabel);
        fsIcon.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
            if (e.key !== 'Enter') e.preventDefault(); // Espace ≠ scroll
            // On rejoue un CLIC réel : la délégation de la grille reste l'UNIQUE
            // chemin d'action (aucun second appel direct à showFullscreenView).
            fsIcon.click();
        });
        // Click handled via delegation on the grid surface
        placeholder.appendChild(fsIcon);
    }
}

// --- Sélection / activation / actions (rebranchées sur la grille) ---
function handleSelectionChange(ids, items) {
    // Source de vérité métier : state.selectedPaths (Set d'ids) + selectedImages.
    imageViewerState.setState({
        selectedPaths: new Set(ids),
        selectedImages: new Set(items),
    });
    applyCellStates();
    if (viewerInstance && typeof viewerInstance._updateActionButtonsState === 'function') {
        viewerInstance._updateActionButtonsState();
    }
}

function handleActivate(image, index, kind) {
    if (!image) return;
    imageViewerState.setState({ activeImage: image, currentNavIndex: index });
    applyCellStates();
    if (kind === 'dblclick') {
        viewerInstance._showZoomedView(image);
    }
}

function handleCellAction(actionId, image, index) {
    if (!image) return;
    imageViewerState.setState({ activeImage: image, currentNavIndex: index });
    if (actionId === 'fullscreen') {
        showFullscreenView(viewerInstance, image);
    } else if (actionId === 'edit') {
        // Crayon d'une vignette : l'outil d'édition s'ouvre DIRECTEMENT sur
        // cette image (l'image active vient d'être posée ci-dessus), sans
        // passer par la vue « affichage en grand ».
        openMinipaintForCurrentImage();
    } else {
        viewerInstance._showZoomedView(image);
    }
}

// Reflète l'image active (state.métier) sur la bordure `.active` des cellules.
// La brique ne connaît pas « active » (métier) : l'hôte le pilote.
function applyActiveClass() {
    if (!grid) return;
    const active = imageViewerState.getState().activeImage;
    const activePath = active ? active.path_canon : null;
    const cells = grid.surface.children;
    for (let i = 0; i < cells.length; i++) {
        const el = cells[i];
        if (el.dataset.pathCanon === undefined) continue;
        el.classList.toggle('active', el.dataset.pathCanon === activePath);
    }
}

/**
 * Reflète l'état FAVORI (métier, `item.favorite`) sur les cellules visibles.
 * Même principe que applyActiveClass : on ne fait que basculer une classe CSS
 * (le badge étoile est déjà dans la cellule et le CSS le révèle), donc AUCUN
 * rechargement de vignette et AUCUN re-rendu complet de la grille.
 */
function applyFavoriteClass() {
    if (!grid) return;
    const images = imageViewerState.getState().images || [];
    const favorites = new Set();
    for (let i = 0; i < images.length; i++) {
        const img = images[i];
        if (img && img.favorite === true && img.path_canon != null) favorites.add(img.path_canon);
    }
    const cells = grid.surface.children;
    for (let i = 0; i < cells.length; i++) {
        const el = cells[i];
        if (el.dataset.pathCanon === undefined) continue;
        el.classList.toggle('holaf-favorite', favorites.has(el.dataset.pathCanon));
    }
}

/**
 * POINT D'ENTRÉE UNIQUE du rafraîchissement des états de cellule dérivés du
 * métier (image active + favori). Les deux passes sont indépendantes : chacune
 * ne touche que des classes CSS, jamais la vignette.
 */
function applyCellStates() {
    applyActiveClass();
    applyFavoriteClass();
}

// --- Priorisation visible + fenêtres + prefetch (rebranchés sur la grille) ---
function handleVisibleRange(start, end) {
    const state = imageViewerState.getState();
    const total = (state.totalCount != null && state.totalCount > 0) ? state.totalCount : (state.images ? state.images.length : 0);
    if (!total) return;

    // Priorisation backend : uniquement les vignettes visibles non cachées /
    // non en vol (débounce + flush tenus par la brique holaf-thumbcache).
    const visibleIds = [];
    for (let i = start; i <= end; i++) {
        const img = getImageAt(state, i);
        if (!img) continue;
        const pathCanon = img.path_canon;
        if (!thumbCache.has(pathCanon) && !thumbCache.isLoading(pathCanon)) {
            visibleIds.push(pathCanon);
        }
    }
    if (visibleIds.length > 0) thumbCache.onVisible(visibleIds);

    // Fetch any not-yet-loaded window visible in the current range.
    scheduleEnsureRange(start, end);

    // Prefetch ahead of the viewport (no DOM) — hors fenêtre rendue.
    prefetchAhead(end, total);
}

function prefetchAhead(endIndex, total) {
    if (!grid) return;
    const m = grid.getMetrics();
    if (m.itemHeight === 0) return;
    const cols = Math.max(1, m.columns);
    const endRow = Math.floor(endIndex / cols);
    const start = (endRow + 1) * cols;
    if (start === lastPrefetchEnd) return;
    lastPrefetchEnd = start;
    const stop = Math.min(total - 1, start + (PREFETCH_ROWS * cols) - 1);
    if (start > stop) return;

    let slots = currentConcurrencyLimit - thumbCache.stats().active;
    const toPrefetch = [];
    const state = imageViewerState.getState();
    for (let i = start; i <= stop && slots > 0; i++) {
        const image = getImageAt(state, i);
        if (!image) continue;
        const pathCanon = image.path_canon;
        if (thumbCache.has(pathCanon)) continue;
        if (thumbCache.isLoading(pathCanon)) continue;
        toPrefetch.push(image);
        slots--;
    }
    if (toPrefetch.length > 0) {
        thumbCache.prefetch(toPrefetch).then(() => {
            if (isBenchmarking) checkBenchmarkCompletion();
        });
    }
}

function scheduleEnsureRange(startIndex, endIndex) {
    clearTimeout(windowFetchDebounceTimer);
    windowFetchDebounceTimer = setTimeout(() => {
        windowFetchDebounceTimer = null;
        fetchMissingWindows(startIndex, endIndex);
    }, WINDOW_FETCH_DEBOUNCE_MS);
}

async function fetchMissingWindows(startIndex, endIndex) {
    const starts = getMissingWindowStarts(startIndex, endIndex);
    for (const start of starts) {
        await fetchWindow(start);
    }
    renderVisibleItems();
}

async function fetchWindow(start) {
    const existing = getLoadingPromise(start);
    if (existing) return existing;
    const state = imageViewerState.getState();
    const controller = new AbortController();
    const promise = (async () => {
        try {
            const tStart = performance.now();
            // POST JSON + parse gérés par la source active (lève sur non-2xx → catch).
            const data = await GallerySource.active().fetchPage({
                offset: start,
                limit: PAGE_SIZE,
                filters: state.filters,
                signal: controller.signal,
                skipCount: true,
            });
            const tFetch = performance.now();
            const tParse = tFetch; // parse JSON inclus dans l'attente de la brique
            const totalMs = tParse - tStart;
            if (totalMs > 100) {
                console.log("[Holaf Perf] fetchWindow offset=" + start + " fetch_ms=" + (tFetch - tStart).toFixed(1) + " parse_ms=" + (tParse - tFetch).toFixed(1) + " total_ms=" + totalMs.toFixed(1));
            }
            setWindowLoaded(imageViewerState.getState(), start, data.images || []);
        } catch (err) {
            console.warn('[Holaf ImageViewer] Window fetch failed', err);
        } finally {
            unregisterLoading(start);
        }
    })();
    registerLoading(start, controller, promise);
    return promise;
}

// --- Video Hover Preview (extracted for reuse with pooled placeholders) ---
//
// PRINCIPE (partagé par toutes les sources) : au survol d'une cellule VIDÉO,
// on superpose un `<video>` muet, en boucle et en lecture automatique sur la
// vignette statique ; au `mouseleave` (ou au recyclage de la cellule) on
// l'arrête et le retire. C'est le comportement historique de la galerie LOCALE ;
// il est désormais appliqué aussi à la source SERVEUR via le même code — seul
// le TRANSPORT de l'URL change (local : URL same-origin cachée par le
// navigateur ; serveur : blob Bearer + cache local borné).

/** Arrête/retire l'aperçu vidéo d'une cellule et libère ses ressources. */
function releaseHoverPreview(placeholder) {
    if (!placeholder) return;
    if (placeholder._hoverAbort) {
        try { placeholder._hoverAbort.abort(); } catch (e) { /* ignore */ }
        placeholder._hoverAbort = null;
    }
    if (placeholder._hoverRevoke) {
        try { placeholder._hoverRevoke(); } catch (e) { /* ignore */ }
        placeholder._hoverRevoke = null;
    }
    const vid = placeholder.querySelector('video.holaf-hover-preview');
    if (vid) {
        try { vid.pause(); } catch (e) { /* ignore */ }
        vid.removeAttribute('src');
        if (typeof vid.load === 'function') { try { vid.load(); } catch (e) { /* ignore */ } }
        vid.remove();
    }
}

function attachVideoHoverListeners(placeholder, image) {
    const mouseenterHandler = async () => {
        const generation = (placeholder._hoverGeneration || 0) + 1;
        placeholder._hoverGeneration = generation;

        if (hoverTimeouts.has(image.path_canon)) {
            clearTimeout(hoverTimeouts.get(image.path_canon));
            hoverTimeouts.delete(image.path_canon);
        }

        let editData = null;
        // `loadEdits` n'existe que sur les sources qui rendent les edits côté
        // client (local). En source serveur les edits « .edt » sont rendus PAR
        // LE SERVEUR (/preview) : `loadEdits` vaut null et il n'y a rien à
        // charger ici (aucun avertissement parasite).
        if (image.has_edit_file && typeof GallerySource.active().loadEdits === 'function') {
            try {
                // La brique lève sur non-2xx → catch identique (warning console).
                const result = await GallerySource.active().loadEdits(image.path_canon);
                if (!placeholder.isConnected || placeholder._hoverGeneration !== generation) return;
                if (result.status === 'ok') editData = result.edits;
            } catch (e) {
                if (!placeholder.isConnected || placeholder._hoverGeneration !== generation) return;
                console.warn("Failed to load hover edits", e);
            }
        }

        if (!placeholder.isConnected || placeholder._hoverGeneration !== generation) return;

        const timeoutId = setTimeout(async () => {
            hoverTimeouts.delete(image.path_canon);
            if (!placeholder.isConnected || placeholder._hoverGeneration !== generation) return;

            const existingVideo = placeholder.querySelector('video.holaf-hover-preview');
            if (existingVideo) return;

            // Résolution de l'URL d'aperçu : sync (chaîne) en local, async
            // ({ url, revoke }) en serveur. On annule via signal si le pointeur
            // quitte la cellule pendant le téléchargement (aperçu serveur).
            const provider = GallerySource.active();
            const abortController = (typeof AbortController !== 'undefined') ? new AbortController() : null;
            // Stocké AVANT l'await : un mouseleave pendant le téléchargement
            // (aperçu serveur) doit pouvoir l'annuler via releaseHoverPreview.
            placeholder._hoverAbort = abortController;
            let previewUrl = null;
            let revoke = null;
            try {
                if (typeof provider.resolvePreviewMediaUrl === 'function') {
                    const resolved = await provider.resolvePreviewMediaUrl(
                        image, { signal: abortController ? abortController.signal : undefined });
                    if (resolved && typeof resolved === 'object' && resolved.url) {
                        previewUrl = resolved.url;
                        revoke = resolved.revoke || null;
                    } else {
                        previewUrl = resolved;
                    }
                } else {
                    previewUrl = getFullImageUrl(image);
                }
            } catch (e) {
                if (revoke) { try { revoke(); } catch (err) { /* ignore */ } }
                return;
            }
            if (!placeholder.isConnected || placeholder._hoverGeneration !== generation) {
                if (revoke) { try { revoke(); } catch (e) { /* ignore */ } }
                return;
            }
            if (!previewUrl) return;

            placeholder._hoverRevoke = revoke;

            const vid = document.createElement('video');
            vid.className = 'holaf-hover-preview';
            vid.src = previewUrl;
            vid.muted = true;
            vid.loop = true;
            vid.autoplay = true;
            vid.playsInline = true;

            let filterStr = "";
            if (editData) {
                if (editData.brightness) filterStr += `brightness(${editData.brightness}) `;
                if (editData.contrast) filterStr += `contrast(${editData.contrast}) `;
                if (editData.saturation) filterStr += `saturate(${editData.saturation}) `;
                if (editData.hue && parseFloat(editData.hue) !== 0) filterStr += `hue-rotate(${editData.hue}deg) `;

                if (editData.playbackRate) {
                    vid.playbackRate = parseFloat(editData.playbackRate);
                }
            }

            const img = placeholder.querySelector('img.holaf-image-viewer-thumbnail');
            let fitMode = 'cover';
            if (img) {
                fitMode = getComputedStyle(img).objectFit || 'cover';
            }

            vid.style.cssText = `
                position: absolute; top: 0; left: 0; width: 100%; height: 100%;
                object-fit: ${fitMode}; z-index: 2; pointer-events: none;
                filter: ${filterStr};
            `;

            // Flux illisible (format non décodable par le navigateur) : retirer
            // l'aperçu et relâcher l'objectURL éventuel (vignette statique gardée).
            vid.onerror = () => { releaseHoverPreview(placeholder); };
            placeholder.appendChild(vid);
        }, HOVER_DELAY_MS);

        hoverTimeouts.set(image.path_canon, timeoutId);
    };

    const mouseleaveHandler = () => {
        placeholder._hoverGeneration = (placeholder._hoverGeneration || 0) + 1;
        if (hoverTimeouts.has(image.path_canon)) {
            clearTimeout(hoverTimeouts.get(image.path_canon));
            hoverTimeouts.delete(image.path_canon);
        }
        releaseHoverPreview(placeholder);
    };

    placeholder.addEventListener('mouseenter', mouseenterHandler);
    placeholder.addEventListener('mouseleave', mouseleaveHandler);

    // Return cleanup function to remove listeners
    return () => {
        placeholder.removeEventListener('mouseenter', mouseenterHandler);
        placeholder.removeEventListener('mouseleave', mouseleaveHandler);
        releaseHoverPreview(placeholder);
    };
}

// --- Source de données injectée dans la grille ---
// `getAt` est creux : les fenêtres non chargées renvoient null → squelettes.
function makeGridSource() {
    return {
        getAt: (index) => getImageAt(imageViewerState.getState(), index),
        total: () => {
            const s = imageViewerState.getState();
            return (s.totalCount != null && s.totalCount > 0) ? s.totalCount : (s.images ? s.images.length : 0);
        },
        forEachLoaded: (cb) => forEachLoadedImage(imageViewerState.getState(), cb),
    };
}

// --- Functions to be exported ---

function initGallery(viewer) {
    // Le cache de vignettes doit correspondre à la source active au moment où la
    // grille est créée (sinon setSource() rendrait des cellules avec le mauvais
    // transport de vignette).
    rebindThumbCache();
    viewerInstance = viewer;
    galleryEl = document.getElementById("holaf-viewer-gallery");

    document.addEventListener('holaf-refresh-thumbnail', (e) => {
        const { path_canon } = e.detail;
        if (path_canon) refreshThumbnailInGallery(path_canon);
    });

    // La grille virtualisée possède désormais sizer/surface/cellules/pool,
    // les listeners scroll + ResizeObserver et la sélection. Le clavier reste
    // tenu par image_viewer_navigation.js (keyboard:false).
    grid = HolafGrid.create(galleryEl, {
        itemSize: () => getThumbSize(),
        gap: 'auto',
        bufferFactor: 1.5,
        aspect: 1,
        getId: (image) => image && image.path_canon,
        selectable: true,
        multi: true,
        keyboard: false,
        activateOnClick: true,
        cell: { create: createCell, update: updateCell, release: releaseCell },
        onSelectionChange: handleSelectionChange,
        onVisibleRange: handleVisibleRange,
        onActivate: handleActivate,
        onAction: handleCellAction,
    });
    // Source de données creuse (tableau d'images + fenêtres chargées à la demande).
    grid.setSource(makeGridSource());

    viewer.gallery = {
        ensureImageVisible,
        alignImageOnExit,
        refreshThumbnail: refreshThumbnailInGallery,
        render: renderVisibleItems,
        getColumnCount: () => grid.getColumnCount(),
        jumpToOldest,
        jumpToNewest,
        ensureImageLoaded,
        selection: grid.selection,
    };
}

// Consomme la demande de restauration de vue posée par l'hôte (ouverture du
// panneau, bascule de source) : restaure défilement + élément actif de la
// source active, une seule fois, APRÈS le rendu (le sizer connaît le total).
function applyPendingViewRestore() {
    if (!viewerInstance || !viewerInstance._restoreGalleryViewOnNextSync) return;
    viewerInstance._restoreGalleryViewOnNextSync = false;
    restoreGalleryView();
}

// Ré-affiche la fenêtre visible de la grille. Re-synchronise la sélection de la
// brique depuis l'état métier (au cas où un module tiers — navigation clavier —
// l'a modifiée) et reflète l'image active.
function renderVisibleItems() {
    if (!grid) return;
    const st = imageViewerState.getState();
    grid.selection.set(Array.from(st.selectedPaths || []), { silent: true });
    // Re-ancre la sélection sur l'index de navigation courant (le clavier de
    // PAGE tenu par image_viewer_navigation.js met à jour currentNavIndex) :
    // shift+clic s'étend depuis cet index, comme l'ancien code.
    if (typeof st.currentNavIndex === 'number' && st.currentNavIndex >= 0) {
        grid.selection.setAnchor(st.currentNavIndex);
    }
    grid.render();
    applyCellStates();
}

/**
 * Retire le message de chargement/erreur posé par `setLoadingState()` (hôte
 * holaf_image_viewer.js) et ré-affiche la grille masquée pendant le chargement.
 * Idempotent : sans message ni grille masquée, c'est un no-op. Appelé par
 * syncGallery() sur TOUS les chemins (rebuild complet et mise à jour en place),
 * ce qui garantit qu'un état de chargement ne peut jamais rester affiché.
 */
function clearLoadingState() {
    if (!galleryEl) return;
    // Retire TOUT message d'état posé dans la zone de galerie : le placeholder
    // statique « Chargement des images… » injecté par le template de l'UI
    // (image_viewer_ui.js) ET le message de setLoadingState() de l'hôte.
    galleryEl.querySelectorAll('.holaf-viewer-message').forEach((el) => el.remove());
    const root = galleryEl.querySelector('.holaf-grid-root');
    if (root && root.style.display === 'none') root.style.display = '';
}

function syncGallery(viewer, images) {
    // Switch de source éventuel : le cache de vignettes doit suivre la source
    // active (transport local same-origin vs serveur /api/media + Bearer).
    // AVANT initGallery : HolafGrid.setSource() peut rendre des cellules dès sa
    // création (updateCell → loadThumbnail) — le cache doit déjà être le bon.
    rebindThumbCache();

    if (!galleryEl) initGallery(viewer);

    viewerInstance = viewer;

    // --- FIX: Incremental update instead of destroy-and-rebuild ---
    // Only do full teardown when the image list has actually changed.
    const oldImages = imageViewerState.getState().images;
    const oldPaths = new Set(oldImages.map(img => img.path_canon));
    const newPaths = new Set(images.map(img => img.path_canon));

    // Check if the lists differ — force rebuild when target list is empty
    // (the DOM might have stale placeholders from a previous non-empty load)
    let needsFullRebuild = false;
    if (images.length === 0) {
        needsFullRebuild = true;
    } else if (oldPaths.size !== newPaths.size) {
        needsFullRebuild = true;
    } else {
        for (const p of newPaths) {
            if (!oldPaths.has(p)) { needsFullRebuild = true; break; }
        }
    }

    // ── Nettoyage de l'état de chargement (toujours, quel que soit le chemin) ─
    // `setLoadingState()` pose un message ET masque la grille : le chargement
    // peut se terminer par un rebuild complet OU par la mise à jour en place
    // ci-dessous, et dans les DEUX cas le message doit disparaître et la grille
    // redevenir visible. Sans ce nettoyage central, le libellé « Application des
    // filtres… » restait affiché pour toujours (galerie serveur bloquée).
    clearLoadingState();

    if (!needsFullRebuild) {
        // Same images, maybe just metadata changed — just re-render without destroying cache.
        // IMPORTANT: loadFilteredImages updates state.images BEFORE calling syncGallery, so the
        // diff above sees no change and skips the full rebuild that normally clears the grid.
        // That leaves the "no images match" placeholder stuck under the thumbnails when we go
        // from an empty result back to a populated one. Remove it explicitly here.
        const emptyMsg = grid.surface.querySelector('.holaf-viewer-empty-message');
        if (emptyMsg) emptyMsg.remove();
        grid.relayout();
        applyPendingViewRestore();
        applyCellStates();
        return;
    }

    // Full rebuild (image list actually changed)
    // Stoppe les chargements en vol + les retries planifiés (la brique rejette
    // les promesses concernées ; loadThumbnail nettoie l'état des cellules).
    thumbCache.abort();
    lastPrefetchEnd = -1;
    resetWindowCache();

    // Keep LRU Cache alive! Don't clear it — thumbnails are still valid.
    // thumbnailCache.clear();

    if (images && images.length > 0) {
        galleryEl.scrollTop = 0;
        grid.render(true);
        applyPendingViewRestore();
        applyCellStates();
    } else {
        grid.render(true);
        grid.sizer.style.height = '300px';
        const placeholder = document.createElement('div');
        placeholder.className = 'holaf-viewer-thumbnail-placeholder holaf-viewer-empty-message';
        placeholder.style.cssText = `position: absolute; top: 8px; left: 8px; right: 8px; height: 200px; display: flex; align-items: center; justify-content: center; text-align: center; padding: 20px; box-sizing: border-box; border: 2px dashed var(--holaf-border-color); border-radius: var(--holaf-border-radius); color: var(--holaf-text-color-secondary);`;
        placeholder.textContent = t('iv.noImagesMatch');
        grid.surface.appendChild(placeholder);
    }
}

// Re-render after an incremental delta (insert at top / remove) WITHOUT
// resetting the window cache: the loaded windows and their thumbnails survive.
// Only used by the periodic-refresh delta path; full rebuilds still go through
// syncGallery().
function refreshAfterIncremental(viewer) {
    viewerInstance = viewer;
    // Nothing to render if the gallery panel was never opened. The next full
    // load (panel open / filter change) rebuilds everything from state anyway.
    if (!galleryEl || !grid) return;

    const state = imageViewerState.getState();
    const total = (state.totalCount != null && state.totalCount > 0)
        ? state.totalCount
        : (state.images ? state.images.length : 0);
    if (!total) return;

    // Going from an empty result back to a populated one must drop the placeholder.
    const emptyMsg = grid.surface.querySelector('.holaf-viewer-empty-message');
    if (emptyMsg) emptyMsg.remove();

    grid.relayout();
    applyCellStates();
}

function refreshThumbnailInGallery(path_canon) {
    if (!grid) return;
    const allImages = imageViewerState.getState().images;
    const image = allImages.find(img => img.path_canon === path_canon);
    if (!image) return;
    // La brique retrouve la cellule par id et rappelle updateCell(refresh:true),
    // qui force le rechargement de la vignette et marque l'icône d'édition.
    grid.refresh(path_canon);
}

function ensureImageVisible(imageIndex) {
    if (!grid || imageIndex < 0) return;
    // La brique gère l'alignement (scroll smooth) ; nearest = no-op si visible.
    grid.scrollToIndex(imageIndex, { align: 'nearest', smooth: true });
}

function alignImageOnExit(imageIndex) {
    if (!grid || imageIndex < 0) return;
    grid.scrollToIndex(imageIndex, { align: 'nearest', smooth: true });
}

function jumpToOldest() {
    if (!grid) return;
    const state = imageViewerState.getState();
    const total = (state.totalCount != null && state.totalCount > 0) ? state.totalCount : state.images.length;
    if (!total) return;
    grid.scrollToIndex(total - 1, { align: 'end' });
}

function jumpToNewest() {
    if (!grid) return;
    grid.scrollToIndex(0, { align: 'start' });
}

async function ensureImageLoaded(index) {
    const state = imageViewerState.getState();
    const image = getImageAt(state, index);
    if (image) return image;
    const start = getWindowStart(index);
    if (isWindowLoading(start)) {
        const p = getLoadingPromise(start);
        if (p) await p;
    } else if (!isWindowLoaded(start)) {
        await fetchWindow(start);
    }
    return getImageAt(imageViewerState.getState(), index) || null;
}

function forceRelayout(newSize) {
    if (!grid) return;
    grid.relayout(newSize);
}

export {
    initGallery,
    syncGallery,
    ensureImageVisible,
    alignImageOnExit,
    refreshThumbnailInGallery,
    refreshAfterIncremental,
    refreshFavoriteStates,
    forceRelayout,
    getThumbnailUrl
};

/**
 * Rafraîchit l'état visuel FAVORI des cellules visibles (badge étoile) sans
 * re-fetch, sans re-rendu de cellule ni rechargement de vignette. Appelé par
 * l'hôte après une bascule optimiste (image_viewer_actions.js#handleToggleFavorite)
 * et par les bascules de source.
 * @returns {void}
 */
function refreshFavoriteStates() {
    applyFavoriteClass();
}

function getThumbnailUrl(pathCanon) {
    return thumbnailCache.get(pathCanon);
}

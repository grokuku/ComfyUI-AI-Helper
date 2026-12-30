/*
 * Copyright (C) 2025 Holaf
 * Holaf Utilities - Image Viewer UI
 *
 * MODIFIED: Added Debounce logic to prevent UI freeze on rapid filter changes.
 */

// Global variable for the ComfyUI App instance (only populated in main tab)
// Uses the compatibility layer via holaf_api_compat.js
import "./aih_strings.js";
import { app as comfyApp, api as comfyApi } from "./holaf_api_compat.js";
import { showToast, updateToast, hideToast } from "./aih_toast_bridge.js";
let app = comfyApp;

// Helper i18n central : traduit via AIH.I18n (clé brute si absente).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === "function" ? I.t(key, params) : key;
};

import { HolafPanelManager } from "./holaf_panel_manager.js";
import { holafBridge } from "./holaf_comfy_bridge.js";
import { HolafFetchError } from "./vendor/holaf/holaf-fetch.js";
import { holafExtUrl } from './holaf_ext_base.js';
import { aihIconSvg } from './aih_icons.js';
import * as Settings from './image_viewer/image_viewer_settings.js';
import { GallerySource, DEFAULT_SORT, resolveSort } from './image_viewer/image_viewer_source.js';
// Effet de bord : enregistre la source 'remote' SI le serveur AIH est configuré
// (serverUrl + clé utilisable). Sinon le garde-fou de l'étape 1 garde l'option
// grisée. Le switch réessaie l'enregistrement à la demande (config validée
// après le démarrage) et sur l'événement « aih-credentials-changed ».
// REMOTE_POLL_LIMIT : taille de la tête lue à chaque tick du poll serveur.
import { REMOTE_POLL_LIMIT } from './image_viewer/image_viewer_source_remote.js';
import { reconcileStoredSource, refreshRemoteSourceRegistration } from './image_viewer/image_viewer_source_switch.js';
import { UI, createThemeMenu } from './image_viewer/image_viewer_ui.js';
import { initGallery, syncGallery, refreshThumbnailInGallery, forceRelayout, refreshAfterIncremental } from './image_viewer/image_viewer_gallery.js';
import { PAGE_SIZE, setWindowLoaded, resetWindowCache, forEachLoadedImage, insertImagesAtTop, removeImagesByPaths } from './image_viewer/image_viewer_data.js';
import { applyIncrementalDelta } from './image_viewer/image_viewer_delta.js';
import * as Actions from './image_viewer/image_viewer_actions.js';
import * as InfoPane from './image_viewer/image_viewer_infopane.js';
import * as Navigation from './image_viewer/image_viewer_navigation.js';
import { ImageEditor } from './image_viewer/image_viewer_editor.js';
import { imageViewerState } from './image_viewer/image_viewer_state.js';
// Persistance LOCALE (localStorage) de l'état de TRAVAIL de la galerie
// (défilement + élément actif), PAR source — non couvert par les settings
// backend (qui portent déjà source/filtres/tri/taille/thème).
import { captureGalleryView } from './image_viewer/image_viewer_persist.js';

const STATS_REFRESH_INTERVAL_MS = 2000;
const DOWNLOAD_CHUNK_SIZE = 5 * 1024 * 1024;
const FILTER_REFRESH_INTERVAL_MS = 2000;
// Intervalle du poll SERVEUR (étape 6 ; le poll LOCAL historique reste à 2 s).
//   10 s : même compromis que la galerie web (GALLERY_POLL_MS = 10 000). La
//   requête de tête est minuscule et bornée (REMOTE_POLL_LIMIT items), soit
//   ~6 requêtes/min — négligeable devant les vignettes — et assez court pour
//   qu'un média poussé par le node « AIH save media » apparaisse presque en
//   direct (délai de détection ≤ 10 s + debounce d'application 1,2 s).
const REMOTE_POLL_INTERVAL_MS = 10000;
// [NEW] Delay before reloading gallery after a filter click
const FILTER_DEBOUNCE_DELAY_MS = 300; 
// Debounce before applying an incremental delta (new/removed images) in place.
const INCREMENTAL_APPLY_DEBOUNCE_MS = 1200;

// SVG icons for folder locks for better compatibility than emojis
const ICONS = {
    locked: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>`,
    unlocked: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 9.9-1"></path></svg>`
};

const holafImageViewer = {
    // --- State & Properties ---
    editor: null,
    panelElements: null,
    elements: null, 
    isInitialized: false,
    areSettingsLoaded: false,
    settings: {},
    fullscreenElements: null,
    _fullscreenSourceView: null,
    _lastFolderFilterState: null,
    _lastFilterSignature: null,
    filterRefreshIntervalId: null,
    // VAGUE 9 : les champs miroirs legacy {scale,tx,ty} sont supprimés (plus
    // aucun lecteur : l'éditeur et le comparer lisent la brique via
    // getTransform()). Le state ne porte plus que l'instance viewport,
    // créée par setupZoomAndPan (image_viewer_navigation.js).
    zoomViewState: {},
    fullscreenViewState: {},
    statsRefreshIntervalId: null,
    exportStatusRaf: null,
    _showCheckTimer: null,
    _statsDeferTimer: null,
    _statsDeferralScheduled: false,

    // --- Poll SERVEUR (étape 6) ---
    remotePollTimer: null,          // timer du prochain tick (jamais deux à la fois)
    _remotePollActive: false,       // poll serveur démarré (source remote + panneau visible)
    _remotePollInFlight: false,     // une requête de tête est en vol
    _remotePollPendingResync: false,// resynchronisation demandée, différée si perturbante
    _remotePollAbort: null,         // AbortController du tick en cours
    _remotePollMutationSeq: 0,      // mutations locales (reload/insert/remove)
    _visibilityPollBound: false,    // listener visibilitychange branché une seule fois

    // --- Robust Filtering State ---
    isLoading: false,
    isDirty: false,
    filterDebounceTimer: null, // [NEW] Timer reference

    // --- Initialization & Core Lifecycle ---

    async init() {
        if (this.isInitialized) return;
        this.isInitialized = true;

        if (window.location.pathname === '/holaf/view') {
            document.body.classList.add('holaf-standalone-mode');
        }

        if (!window.holaf) window.holaf = {};
        // Toasts : la brique HolafToast (via aih_toast_bridge.js) est
        // self-contained (auto-injecte son CSS) et fonctionne aussi en mode
        // standalone — plus besoin du polyfill inline.

        document.addEventListener("keydown", (e) => this._handleKeyDown(e));
        // État de travail (défilement + élément actif) : capture à la
        // fermeture/au rechargement de la page. Best-effort, jamais bloquant.
        if (!this._persistCaptureBound) {
            this._persistCaptureBound = true;
            const capture = () => captureGalleryView();
            window.addEventListener('pagehide', capture);
            window.addEventListener('beforeunload', capture);
        }
        const cssId = "holaf-image-viewer-css";
        if (!document.getElementById(cssId)) {
            const link = document.createElement("link");
            link.id = cssId;
            link.rel = "stylesheet";
            link.type = "text/css";
            link.href = holafExtUrl("css/holaf_image_viewer.css");
            document.head.appendChild(link);
        }

        await this.loadSettings();
        // Source persistée : applique 'remote' s'il est disponible, sinon repli
        // propre sur 'local' (serveur non configuré ou provider étape 2 absent).
        await reconcileStoredSource(this);
        await this.loadAndPopulateFilters(true);
    },

    async show() {
        let optionsLoaded = false;
        if (!this.panelElements) {
            this.createPanel();
            await this.loadAndPopulateFilters(false, true);
            optionsLoaded = true;
        }

        const panelIsVisible = this.panelElements?.panelEl && this.panelElements.panelEl.style.display === "flex";
        if (panelIsVisible) {
            if (window.location.pathname === '/holaf/view') {
            } else {
                this.hide();
                return;
            }
        }

        if (this.panelElements?.panelEl) {
            this.applyPanelSettings();
            this.panelElements.panelEl.style.display = "flex";
            HolafPanelManager.bringToFront(this.panelElements.panelEl);

            // Compteurs de filtres SERVEUR (dossiers/tags) rafraîchis à
            // l'OUVERTURE du panneau : 2 GET d'options seulement, la liste des
            // médias est rechargée juste après par triggerFilterChange. En
            // mode local, comportement historique conservé (aucun refresh ici).
            if (!optionsLoaded) await this._refreshRemoteFilterCountsIfOpen();

            // Immediate load on show, no debounce needed here
            // À l'OUVERTURE, on restaure la vue mémorisée (défilement + élément
            // actif) de la source active dès que la grille est re-rendue.
            this._restoreGalleryViewOnNextSync = true;
            this.triggerFilterChange(true); 

            // Le poll suit la source ACTIVE : local = intervalle 2 s historique
            // (last-update-time), serveur = poll de tête 10 s (étape 6).
            this._bindVisibilityPollGuard();
            this._syncSourcePolling();

            // Refresh as soon as a ComfyUI workflow execution finishes: new images
            // are written to the output folder and the gallery should pick them up
            // immediately instead of waiting for the next poll tick.
            if (!this._executionRefreshBound) {
                this._executionRefreshBound = true;
                const onExecutionFinished = () => {
                    if (this.panelElements?.panelEl && this.panelElements.panelEl.style.display !== "none") {
                        this.checkForUpdates();
                    }
                };
                comfyApi.addEventListener("execution_success", onExecutionFinished);
                comfyApi.addEventListener("execution_error", onExecutionFinished);
            }

            // Track gallery scrolling to skip update checks during active scroll
            const galleryEl = document.getElementById('holaf-viewer-gallery');
            if (galleryEl && !this._scrollTrackerSetup) {
                this._scrollTrackerSetup = true;
                let scrollStopTimer = null;
                galleryEl.addEventListener('scroll', () => {
                    this._isGalleryScrolling = true;
                    clearTimeout(scrollStopTimer);
                    scrollStopTimer = setTimeout(() => {
                        this._isGalleryScrolling = false;
                        // Mémorise la position de défilement de la source active
                        // (débouncé : une seule écriture après la fin du scroll).
                        captureGalleryView();
                    }, 500);
                }, { passive: true });
            }

            this._updateViewerActivity(true);
            // Defer initial checkForUpdates to let the UI breathe (offset from 5s interval)
            if (this._showCheckTimer) clearTimeout(this._showCheckTimer);
            this._showCheckTimer = setTimeout(() => {
                this._showCheckTimer = null;
                this.checkForUpdates();
            }, FILTER_REFRESH_INTERVAL_MS + 3000);
        }
    },

    hide() {
        // Mémorise l'état de travail (défilement + élément actif) AVANT de
        // masquer : rouvrir la galerie doit retrouver le contexte.
        captureGalleryView();
        if (this.panelElements?.panelEl) {
            this.panelElements.panelEl.style.display = "none";
            if (this.statsRefreshIntervalId) {
                clearInterval(this.statsRefreshIntervalId);
                this.statsRefreshIntervalId = null;
            }
            if (this.filterRefreshIntervalId) {
                clearInterval(this.filterRefreshIntervalId);
                this.filterRefreshIntervalId = null;
            }
            if (this._showCheckTimer) {
                clearTimeout(this._showCheckTimer);
                this._showCheckTimer = null;
            }
            if (this._statsDeferTimer) {
                clearTimeout(this._statsDeferTimer);
                this._statsDeferTimer = null;
            }
            if (this._resyncDebounceTimer) {
                clearTimeout(this._resyncDebounceTimer);
                this._resyncDebounceTimer = null;
            }
            // Poll serveur (étape 6) : arrêt + requête en vol annulée.
            this._stopRemotePoll();
            this._statsDeferralScheduled = false;
            this._updateViewerActivity(false);
            Navigation.stopPlayback(this);
        }
    },

    closePanel() {
        if (this.panelElements?.panelEl) {
            HolafPanelManager.unregister(this.panelElements.panelEl);
            this.hide();
        }
    },

    detachToStandalone() {
        window.open('/holaf/view', '_blank');
        this.closePanel();
    },

    loadSettings: function () { return Settings.loadSettings(this); },
    saveSettings: function (newSettings) { return Settings.saveSettings(this, newSettings); },
    setTheme: function (themeName, doSave = true) { return Settings.setTheme(this, themeName, doSave); },
    applyPanelSettings: function () { return Settings.applyPanelSettings(this); },
    _applyThumbnailFit: function () { return Settings.applyThumbnailFit(imageViewerState.getState().ui.thumbnail_fit); },

    _applyThumbnailSize: function (size) {
        if (size === undefined || !this.panelElements) return;
        Settings.applyThumbnailSize(size);
        forceRelayout(size);
    },

    _createFullscreenOverlay() {
        if (document.getElementById('holaf-viewer-fullscreen-overlay')) return;
        const overlay = document.createElement('div');
        overlay.id = 'holaf-viewer-fullscreen-overlay';
        overlay.style.display = 'none';
        overlay.innerHTML = `
            <button id="holaf-viewer-fs-close" class="holaf-viewer-fs-close" title="${t('iv.fsClose')}" style="display:inline-flex;align-items:center;justify-content:center;">${aihIconSvg('x', { size: 22 })}</button>
            <button id="holaf-viewer-fs-prev" class="holaf-viewer-fs-nav" title="${t('iv.fsPrev')}">‹</button>
            <img src="" draggable="false" />
            <video controls loop id="holaf-viewer-fs-video" style="display: none;"></video>
            <button id="holaf-viewer-fs-next" class="holaf-viewer-fs-nav" title="${t('iv.fsNext')}">›</button>
        `;
        document.body.appendChild(overlay);

        this.fullscreenElements = {
            overlay,
            img: overlay.querySelector('img'),
            video: overlay.querySelector('video'),
            closeBtn: overlay.querySelector('#holaf-viewer-fs-close'),
            prevBtn: overlay.querySelector('#holaf-viewer-fs-prev'),
            nextBtn: overlay.querySelector('#holaf-viewer-fs-next')
        };
        this.fullscreenElements.closeBtn.onclick = () => this._handleEscape();
        this.fullscreenElements.prevBtn.onclick = () => this._navigate(-1);
        this.fullscreenElements.nextBtn.onclick = () => this._navigate(1);
        Navigation.setupZoomAndPan(this.fullscreenViewState, overlay, this.fullscreenElements.img);
    },

    createPanel() {
        if (this.panelElements && this.panelElements.panelEl) return;

        const state = imageViewerState.getState();
        const headerControls = document.createElement("div");
        headerControls.className = "holaf-header-button-group";

        if (window.location.pathname !== '/holaf/view') {
            const popOutButton = document.createElement("button");
            popOutButton.className = "holaf-header-button";
            popOutButton.title = t("iv.popOutTitle");
            popOutButton.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
            popOutButton.onclick = (e) => {
                e.stopPropagation();
                this.detachToStandalone();
            };
            headerControls.append(popOutButton);
        }

        const themeButtonContainer = document.createElement("div");
        themeButtonContainer.style.position = 'relative';
        const themeButton = document.createElement("button");
        themeButton.className = "holaf-header-button";
        themeButton.title = t("iv.theme");
        themeButton.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 12.55a9.42 9.42 0 0 1-9.45 9.45 9.42 9.42 0 0 1-9.45-9.45 9.42 9.42 0 0 1 9.45-9.45 2.5 2.5 0 0 1 2.5 2.5 2.5 2.5 0 0 0 2.5 2.5 2.5 2.5 0 0 1 0 5 2.5 2.5 0 0 0-2.5 2.5 2.5 2.5 0 0 1-2.5 2.5Z"/></svg>`;

        const themeMenu = createThemeMenu((themeName) => this.setTheme(themeName));
        themeButton.onclick = (e) => {
            e.stopPropagation();
            themeMenu.style.display = themeMenu.style.display === 'block' ? 'none' : 'block';
        };
        document.addEventListener('click', () => {
            if (themeMenu) themeMenu.style.display = 'none'
        });

        themeButtonContainer.append(themeButton, themeMenu);
        headerControls.append(themeButtonContainer);

        try {
            this.panelElements = HolafPanelManager.createPanel({
                id: "holaf-viewer-panel",
                title: t("iv.panelTitle"),
                headerContent: headerControls,
                defaultSize: { width: state.panel_width, height: state.panel_height },
                defaultPosition: { x: state.panel_x, y: state.panel_y },
                onClose: () => this.hide(),
                onStateChange: (newState) => this.saveSettings(newState),
                onFullscreenToggle: (isFullscreen) => this.saveSettings({ panel_is_fullscreen: isFullscreen }),
            });

            const typesToKeepFocus = ['text', 'search', 'number', 'password', 'url', 'email'];
            this.panelElements.panelEl.addEventListener('click', (e) => {
                const target = e.target;
                if (target.tagName === 'INPUT' && !typesToKeepFocus.includes(target.type)) {
                    target.blur();
                }
            });

            this.populatePanelContent();
            this.applyPanelSettings();
            this._createFullscreenOverlay();
            this._attachActionListeners();

            InfoPane.setupInfoPane();
            this.editor = new ImageEditor(this);
            this.editor.init();
            initGallery(this);

        } catch (e) {
            console.error("[Holaf ImageViewer] Error creating panel:", e);
            AIH.ask({ title: t("iv.panelError"), message: t("iv.panelErrorMsg") });
        }
    },

    populatePanelContent() {
        const contentEl = this.panelElements.contentEl;
        UI.init(contentEl, {
            getViewer: () => this,
            onFilterChange: (immediate) => this.triggerFilterChange(immediate),
            onResetFilters: () => this._resetFilters(),
        });
        this.elements = UI.elements;
        this._updateActionButtonsState();
    },

    _attachActionListeners: function () { return Actions.attachActionListeners(this); },
    _updateActionButtonsState: function () { return Actions.updateActionButtonsState(this); },
    handleDelete: function () { return Actions.handleDelete(this); },
    handleRestore: function () { return Actions.handleRestore(this); },
    handleExport: function () { return Actions.handleExport(this); },
    handleExtractMetadata: function () { return Actions.handleExtractMetadata(this); },
    handleInjectMetadata: function () { return Actions.handleInjectMetadata(this); },

    async _handleEmptyTrash() {
        // Garde-fou de CONTRAT : `emptyTrashcan` est `null` sur une source qui
        // ne l'expose pas (la source serveur, faute de point d'entrée UI
        // naturel — cf. image_viewer_source_remote.js). Le bouton n'est construit
        // que dans le panneau des dossiers LOCAUX, mais la capacité `trash`
        // étant désormais vraie aussi côté serveur, on ne laisse aucun chemin
        // mener à un TypeError.
        const activeSource = GallerySource.active();
        const emptyAction = (activeSource && typeof activeSource.emptyTrashcan === "function")
            ? activeSource.emptyTrashcan.bind(activeSource)
            : null;
        if (!emptyAction) {
            console.warn("[Holaf ImageViewer] emptyTrashcan non exposé par la source active");
            return;
        }
        if (await AIH.ask({
            title: t("iv.confirmEmptyTrashTitle"),
            message: t("iv.confirmEmptyTrashMsg"),
            buttons: [
                { text: t("iv.cancel"), value: false, type: "cancel" },
                { text: t("iv.permanentlyDelete"), value: true, type: "danger" }
            ]
        })) {
            try {
                // La brique lève sur non-2xx → catch (même écran que l'ancien else).
                const result = await emptyAction();

                AIH.ask({
                    title: t("iv.trashEmptiedTitle"),
                    message: result.message || t("iv.trashEmptiedMsg"),
                    buttons: [{ text: t("iv.ok"), value: true }]
                });
                this.loadAndPopulateFilters();
            } catch (error) {
                console.error("[Holaf ImageViewer] Error calling empty-trashcan API:", error);
                if (error instanceof HolafFetchError && error.status >= 400) {
                    // Non-2xx : même écran que l'ancienne branche else.
                    AIH.ask({
                        title: t("iv.error"),
                        message: t("iv.emptyTrashFailed", { message: error.data?.message || t("iv.unknownServerError") }),
                        buttons: [{ text: t("iv.ok"), value: true }]
                    });
                } else {
                    AIH.ask({
                        title: t("iv.apiError"),
                        message: t("iv.apiErrorMsg", { message: error.message }),
                        buttons: [{ text: t("iv.ok"), value: true }]
                    });
                }
            }
        }
    },

    // --- CRITICAL FIX: Debounced Filter Trigger ---
    triggerFilterChange(immediate = false) {
        // Les filtres sont PERSISTÉS PAR SOURCE : en mode serveur, on ne relit
        // PAS le DOM local (masqué, vidé par loadAndPopulateFilters) — sinon
        // folder_filters/format_filters/dates LOCAUX seraient écrasés à chaque
        // changement de filtre serveur. La source serveur persiste ses propres
        // clés via state.ui.remote_* (cf. image_viewer_ui.js).
        if (GallerySource.activeId() !== 'remote') {
            this._saveCurrentFilterState();
        }

        // Clear any pending triggers
        if (this.filterDebounceTimer) {
            clearTimeout(this.filterDebounceTimer);
            this.filterDebounceTimer = null;
        }

        if (immediate) {
            if (this.isLoading) {
                this.isDirty = true;
            } else {
                this._executeLoad();
            }
            return;
        }

        // If a load is already in progress, we mark dirty and wait.
        // The previous load's finally block will handle re-triggering,
        // but we still debounce the marking to avoid UI flicker.
        this.filterDebounceTimer = setTimeout(() => {
            if (this.isLoading) {
                this.isDirty = true;
                return;
            }
            this._executeLoad();
        }, FILTER_DEBOUNCE_DELAY_MS);
    },

    _executeLoad() {
        // Reset dirty flag immediately when starting a load
        this.isDirty = false; 
        this.loadFilteredImages();
    },

    async checkForUpdates() {
        if (GallerySource.activeId() === 'remote') {
            // Source serveur : pas d'endpoint « last-update-time » — le delta de
            // tête prend le relais (étape 6). Appelé par execution_success ou le
            // check différé de show() : un seul chemin, jamais deux.
            return this.checkRemoteUpdates();
        }
        if (this.isLoading) return;
        // Skip update check if user is actively scrolling the gallery
        // to avoid JSON.parse of large payloads blocking the main thread
        if (this._isGalleryScrolling) {
            return;
        }
        try {
            // La brique lève sur non-2xx/non-JSON. Poll toutes les 2 s : on
            // garde l'ancien retour silencieux sur échec HTTP (pas de spam console).
            const data = await GallerySource.active().fetchLastUpdateTime()
                .catch((e) => {
                    if (e instanceof HolafFetchError && e.status >= 400) return null;
                    throw e;
                });
            if (!data) return;

            const state = imageViewerState.getState();
            if (data.last_update <= state.status.lastDbUpdateTime) return;

            imageViewerState.setState({ status: { lastDbUpdateTime: data.last_update } });

            // Keep the existing empty-folder_filters early-return behavior exactly as-is:
            // nothing to display → just refresh the filter options (and loadFilteredImages'
            // own early-return clears the gallery, matching the pre-existing flow).
            const { folder_filters } = imageViewerState.getState().filters;
            if (Array.isArray(folder_filters) && folder_filters.length === 0) {
                await this.loadAndPopulateFilters(false, true);
                await this.loadFilteredImages();
                return;
            }

            // If the folder/format signature changed (new folder, new format, ...), fall
            // back to the original full refresh so the new folders/images are picked up.
            // Identical signatures skip the filter DOM rebuild entirely.
            // Ancien comportement : !filterResponse.ok → vérification de signature
            // simplement sautée (le poll continue) ; erreur réseau → catch global.
            const filterData = await GallerySource.active().fetchFilterOptions()
                .catch((e) => {
                    if (e instanceof HolafFetchError && e.status >= 400) return null;
                    throw e;
                });
            if (filterData && this._filterSignatureChanged(filterData)) {
                await this.loadAndPopulateFilters(false, true);
                await this.loadFilteredImages();
                return;
            }

            // Incremental refresh: only fetch images newer than the current top mtime.
            const currentImages = imageViewerState.getState().images;
            if (!currentImages || currentImages.length === 0) {
                // First load / no top mtime → full fetch as today.
                await this.loadFilteredImages();
                return;
            }

            let topMtime = 0;
            forEachLoadedImage(imageViewerState.getState(), (img) => {
                if (img.mtime && img.mtime > topMtime) topMtime = img.mtime;
            });
            if (topMtime <= 0) {
                // No usable mtime — fall back to a full fetch.
                await this.loadFilteredImages();
                return;
            }

            const delta = await this._fetchIncrementalImages(topMtime);
            if (delta && delta.generated_thumbnails_count !== undefined) {
                imageViewerState.setState({ status: { generatedThumbnailsCount: delta.generated_thumbnails_count } });
            }

            const newImages = (delta && delta.images) || [];
            const removedPaths = (delta && delta.removed_path_canons) || [];

            // A DROP in the global DB count means images were removed out-of-band
            // (external delete / trash from another client). The incremental
            // endpoint only carries additions, so indices cannot be reconciled →
            // full reload (the "suppression" case). A stable/increasing count is
            // the normal "new images" delta and stays incremental.
            const prevDbCount = state.status.totalImageCount;
            const dbCountDropped = typeof (delta && delta.total_db_count) === 'number'
                && typeof prevDbCount === 'number' && prevDbCount > 0
                && delta.total_db_count < prevDbCount;
            if (dbCountDropped) {
                await this.loadFilteredImages();
                return;
            }

            if (newImages.length > 0 || removedPaths.length > 0) {
                // ORDRE : l'application EN PLACE insère les nouveautés EN TÊTE.
                // Ce n'est correct que pour le tri CHRONOLOGIQUE (défaut) ; avec
                // un autre tri déclaré par la source (nom, taille…), la place
                // du nouvel item dépend du tri serveur → rechargement complet
                // (qui réapplique le tri). Décision dérivée des CAPACITÉS de la
                // source active, jamais de son identité.
                const activeSort = resolveSort(
                    imageViewerState.getState().filters.sort,
                    GallerySource.active().capabilities,
                );
                if (newImages.length > 0 && activeSort !== DEFAULT_SORT) {
                    await this.loadFilteredImages();
                    return;
                }
                const g = document.getElementById('holaf-viewer-gallery');
                const isAtTop = g ? (g.scrollTop < g.clientHeight) : true;
                if (isAtTop) {
                    // Debounce: coalesce les rafales de "new data" (batch de génération).
                    // Le delta est ensuite appliqué EN PLACE (insertion en tête / retrait),
                    // sans loadFilteredImages() ni resetWindowCache() : les fenêtres déjà
                    // chargées et leurs miniatures sont conservées.
                    if (this._resyncDebounceTimer) clearTimeout(this._resyncDebounceTimer);
                    this._resyncDebounceTimer = setTimeout(() => {
                        this._resyncDebounceTimer = null;
                        this._applyIncrementalDelta(delta).catch((e) => {
                            console.error("[Holaf ImageViewer] Incremental delta failed, full reload:", e);
                            this.loadFilteredImages();
                        });
                    }, INCREMENTAL_APPLY_DEBOUNCE_MS);
                } else {
                    imageViewerState.setState({ status: { pendingNewImages: true } });
                    showToast({ message: t("iv.newImagesDetected"), type: "info" });
                }
            } else if (delta && delta.total_db_count !== undefined) {
                // Nothing changed for the current filter — just keep the counter fresh.
                this.updateStatusBar(currentImages.length, delta.total_db_count);
            }
        } catch (e) {
            console.error("[Holaf ImageViewer] Error checking for updates:", e);
        }
    },

    /**
     * Apply an incremental delta (new images / removed images) in place.
     * NEVER calls loadFilteredImages()/resetWindowCache() for a reconcilable
     * delta: the loaded windows and their thumbnails are preserved. A mass
     * removal or an unreconcilable removal still falls back to a full reload.
     */
    async _applyIncrementalDelta(delta) {
        // Capture the total BEFORE the delta mutates state.images in place.
        const beforeState = imageViewerState.getState();
        const oldTotal = (beforeState.totalCount != null && beforeState.totalCount > 0)
            ? beforeState.totalCount
            : beforeState.images.length;

        const result = await applyIncrementalDelta(delta, {
            getState: () => imageViewerState.getState(),
            insertImagesAtTop,
            removeImagesByPaths,
            loadFilteredImages: () => this.loadFilteredImages(),
        });
        if (result.mode !== 'patched') return result;

        // Insertion/retrait en place = mutation locale (cf. curseur du poll serveur).
        this._remotePollMutationSeq = (this._remotePollMutationSeq || 0) + 1;

        const state = imageViewerState.getState();
        const newTotal = Math.max(0, oldTotal + result.inserted - result.removed);

        const update = { totalCount: newTotal, status: { pendingNewImages: false } };

        // Prune removed images from the selection / active view.
        if (result.removed > 0) {
            const removedSet = new Set((delta && delta.removed_path_canons) || []);
            update.selectedImages = new Set(
                [...state.selectedImages].filter(img => !removedSet.has(img.path_canon))
            );
            if (state.activeImage && removedSet.has(state.activeImage.path_canon)) {
                update.activeImage = null;
                update.currentNavIndex = -1;
            }
        }

        imageViewerState.setState(update);
        refreshAfterIncremental(this);
        this.updateStatusBar(newTotal, imageViewerState.getState().status.totalImageCount);
        return result;
    },

    // ───────────────────────────────────────────────────────────────────────
    // AUTO-RAFRAÎCHISSEMENT SERVEUR (étape 6)
    // ───────────────────────────────────────────────────────────────────────

    /** Le panneau est-il visible (display !== 'none') ? */
    _isPanelVisible() {
        const el = this.panelElements && this.panelElements.panelEl;
        return !!(el && el.style.display !== 'none');
    },

    /**
     * Branche UNE fois le garde de visibilité (visibilitychange). Onglet masqué :
     * le poll serveur est mis en pause (aucune requête inutile) ; au retour, il
     * reprend ET fait un contrôle immédiat. Le poll LOCAL n'est PAS concerné :
     * son comportement 2 s historique est strictement inchangé.
     */
    _bindVisibilityPollGuard() {
        if (this._visibilityPollBound) return;
        if (typeof document === 'undefined') return;
        this._visibilityPollBound = true;
        this._onVisibilityPollChange = () => {
            if (document.hidden) {
                this._stopRemotePoll();
                return;
            }
            if (GallerySource.activeId() !== 'remote') return;
            this._syncSourcePolling();
            if (this._remotePollActive) this.checkRemoteUpdates();
        };
        document.addEventListener('visibilitychange', this._onVisibilityPollChange);
    },

    /**
     * Démarre/arrête le poll adapté à la source ACTIVE et à l'état du panneau :
     *   - 'remote' : le poll local 2 s (last-update-time) est arrêté — sans
     *     objet côté serveur — et le poll de tête serveur (10 s) démarre, sauf
     *     onglet masqué ou panneau caché (relancé par show()/visibilitychange) ;
     *   - 'local'  : le poll serveur est arrêté et l'intervalle 2 s historique
     *     est (re)mis en place s'il ne tourne pas déjà — comportement inchangé.
     * Idempotent : un double appel ne crée jamais deux timers.
     */
    _syncSourcePolling() {
        const remoteActive = GallerySource.activeId() === 'remote';
        const hidden = typeof document !== 'undefined' && document.hidden;
        if (remoteActive) {
            if (this.filterRefreshIntervalId) {
                clearInterval(this.filterRefreshIntervalId);
                this.filterRefreshIntervalId = null;
            }
            if (this._isPanelVisible() && !hidden) this._startRemotePoll();
            else this._stopRemotePoll();
            return;
        }
        this._stopRemotePoll();
        if (this._isPanelVisible() && !this.filterRefreshIntervalId) {
            this.filterRefreshIntervalId = setInterval(() => this.checkForUpdates(), FILTER_REFRESH_INTERVAL_MS);
        }
    },

    /** Démarre le poll serveur (idempotent ; ne fait rien sans source remote). */
    _startRemotePoll() {
        if (this._remotePollActive) return;
        if (GallerySource.activeId() !== 'remote') return;
        this._remotePollActive = true;
        this._scheduleRemotePoll();
    },

    /**
     * Arrête le poll serveur ET annule la requête en vol éventuelle. Les données
     * d'un tick interrompu ne sont jamais appliquées (AbortError → catch muet).
     */
    _stopRemotePoll() {
        this._remotePollActive = false;
        if (this.remotePollTimer) {
            clearTimeout(this.remotePollTimer);
            this.remotePollTimer = null;
        }
        if (this._remotePollAbort) {
            try { this._remotePollAbort.abort(); } catch (e) { /* ignore */ }
        }
    },

    /** (Re)programme le prochain tick serveur (jamais deux timers en parallèle). */
    _scheduleRemotePoll() {
        if (!this._remotePollActive) return;
        if (this.remotePollTimer) return; // un tick est déjà planifié → pas d'empilement
        this.remotePollTimer = setTimeout(() => this._remotePollTick(), REMOTE_POLL_INTERVAL_MS);
        // Node (tests headless) : unref() pour ne pas maintenir la boucle.
        if (this.remotePollTimer && typeof this.remotePollTimer.unref === 'function') {
            this.remotePollTimer.unref();
        }
    },

    /**
     * Corps d'un tick planifié : exécute le contrôle puis replanifie TOUJOURS
     * (même après une erreur) tant que le poll est actif. Jamais deux ticks
     * concurrents (le contrôle s'auto-garde via _remotePollInFlight).
     * @returns {Promise<object>} résultat du contrôle.
     */
    _remotePollTick() {
        this.remotePollTimer = null;
        return this.checkRemoteUpdates().finally(() => this._scheduleRemotePoll());
    },

    /**
     * Un tick du poll SERVEUR : lit la TÊTE de page 1 (mêmes filtres et même tri
     * que la vue courante) et réconcilie la collection en place.
     *
     * Garde-fous :
     *   - jamais pendant un chargement (isLoading) ni pendant un scroll actif ;
     *   - jamais deux requêtes concurrentes (_remotePollInFlight) ;
     *   - une resynchronisation en attente est rejouée en priorité ;
     *   - une réponse arrivée après une mutation locale est PÉRIMÉE (jetée) ;
     *   - toute erreur est avalée : le prochain tick réessaie (le poll ne meurt
     *     jamais d'une erreur réseau).
     * Le scroll, la sélection et la visionneuse ne suspendent JAMAIS le tick :
     * l'insertion est faite en place quand on est en haut, sinon le delta devient
     * « pendingNewImages » (toast) sans toucher à la vue.
     */
    async checkRemoteUpdates() {
        if (GallerySource.activeId() !== 'remote') return { action: 'none' };
        if (this.isLoading || this._isGalleryScrolling) return { action: 'skipped' };
        if (this._remotePollInFlight) return { action: 'skipped' };
        // Resynchronisation demandée par un tick précédent : on la rejoue si
        // elle ne perturbe plus rien, sinon on réessaiera au tick suivant.
        if (this._remotePollPendingResync) {
            await this._maybeRunRemoteResync();
            return { action: 'pending-resync' };
        }

        const state = imageViewerState.getState();
        const cursor = this._remotePollCursor(state);
        if (cursor.ids.length === 0 && cursor.total > 0) {
            // Total connu mais fenêtre de tête vide : rien à comparer → resync.
            this._remotePollPendingResync = true;
            await this._maybeRunRemoteResync();
            return { action: 'pending-resync' };
        }

        // État des mutations locales AU DÉPART de la requête (cf. mutSeq).
        const seq = this._remotePollMutationSeq || 0;
        this._remotePollInFlight = true;
        this._remotePollAbort = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        try {
            const delta = await GallerySource.active().fetchDelta({
                filters: state.filters,
                cursor,
                signal: this._remotePollAbort ? this._remotePollAbort.signal : undefined,
            });
            // Une mutation LOCALE (reload, suppression, insertion) est survenue
            // pendant la requête : la réponse décrit l'état d'AVANT → jetée.
            // Sans ce garde-fou, notre propre suppression (total local déjà
            // décrémenté) serait relue comme une suppression hors-bande et
            // déclencherait un rechargement complet injustifié.
            if (seq !== (this._remotePollMutationSeq || 0)) return { action: 'stale' };
            return await this._applyRemotePollDelta(delta);
        } catch (e) {
            // Erreur réseau/HTTP : silencieuse (un serveur injoignable ne doit
            // pas inonder la console toutes les 10 s), le tick suivant réessaie.
            return { action: 'error' };
        } finally {
            this._remotePollInFlight = false;
            this._remotePollAbort = null;
        }
    },

    /**
     * Curseur du poll : ids des premiers items chargés (préfixe contigu, borné à
     * la taille de tête lue) + total local. Le provider compare la tête serveur
     * à ces ids : ceux qui les précèdent sont NOUVEAUX.
     */
    _remotePollCursor(state) {
        const ids = [];
        const images = (state && state.images) || [];
        for (let i = 0; i < images.length && ids.length < REMOTE_POLL_LIMIT; i++) {
            const img = images[i];
            if (!img) break; // trou : la fenêtre de tête s'arrête ici
            const key = GallerySource.active().itemKey(img);
            if (key) ids.push(key);
        }
        const total = (typeof state.totalCount === 'number' && state.totalCount > 0)
            ? state.totalCount
            : ((state.status && state.status.totalImageCount) || 0);
        return { ids, total };
    },

    /**
     * Réconcilie le delta renvoyé par le provider serveur :
     *   - resync_reason → resynchronisation complète, DIFFÉRÉE si elle
     *     perturberait l'utilisateur (sélection/visionneuse/scroll/chargement) ;
     *   - nouveaux items → insertion en tête SANS recharger la liste, soit tout
     *     de suite si la vue est en haut (debounce 1,2 s anti-rafale), soit en
     *     « pendingNewImages » + toast si l'utilisateur est scrollé ailleurs ;
     *   - aucun changement → seul le compteur est éventuellement rafraîchi.
     * @returns {Promise<{action:string, count?:number}>}
     */
    async _applyRemotePollDelta(delta) {
        if (!delta) return { action: 'none' };

        if (delta.resync_reason) {
            this._remotePollPendingResync = true;
            await this._maybeRunRemoteResync();
            return { action: 'reload-deferred' };
        }

        const newImages = Array.isArray(delta.images) ? delta.images : [];
        if (newImages.length === 0) {
            if (Number.isFinite(delta.total_count)) {
                const status = imageViewerState.getState().status;
                if (delta.total_count !== status.totalImageCount) {
                    this.updateStatusBar(imageViewerState.getState().totalCount, delta.total_count);
                }
            }
            return { action: 'none' };
        }

        const g = document.getElementById('holaf-viewer-gallery');
        const isAtTop = g ? (g.scrollTop < g.clientHeight) : true;
        if (!isAtTop) {
            // Scrolé ailleurs : on n'insère RIEN en tête (le contenu glisserait
            // sous les yeux) — la nouveauté est signalée, la liste reste stable.
            imageViewerState.setState({ status: { pendingNewImages: true } });
            showToast({ message: t("iv.newImagesDetected"), type: "info" });
            return { action: 'pending', count: newImages.length };
        }

        // Debounce : coalesce les rafales de « nouveaux » (batch de génération).
        // Le delta est appliqué EN PLACE (insertTop), sans loadFilteredImages()
        // ni resetWindowCache() : fenêtres chargées et vignettes conservées.
        if (this._resyncDebounceTimer) clearTimeout(this._resyncDebounceTimer);
        this._resyncDebounceTimer = setTimeout(() => {
            this._resyncDebounceTimer = null;
            this._applyIncrementalDelta(delta).then(() => {
                // Le total du serveur est AUTORITAIRE : il rafraîchit le compteur
                // « X / total » (le mode serveur n'a pas de stats de vignettes).
                if (Number.isFinite(delta.total_count)) {
                    this.updateStatusBar(imageViewerState.getState().totalCount, delta.total_count);
                }
            }).catch((e) => {
                console.error("[Holaf ImageViewer] Remote delta failed, full reload:", e);
                this.loadFilteredImages();
            });
        }, INCREMENTAL_APPLY_DEBOUNCE_MS);
        return { action: 'inserted', count: newImages.length };
    },

    /**
     * Une resynchronisation complète peut-elle s'exécuter SANS perturber ?
     * Non si : chargement en cours, scroll actif, sélection non vide,
     * visionneuse ouverte (view_mode ≠ 'gallery') ou liste scrollée (un reload
     * remonterait la vue en haut). Sinon oui → loadFilteredImages().
     */
    _canRunRemoteResync() {
        if (this.isLoading || this._isGalleryScrolling) return false;
        const state = imageViewerState.getState();
        if (state.selectedImages && state.selectedImages.length > 0) return false;
        if (state.ui && state.ui.view_mode && state.ui.view_mode !== 'gallery') return false;
        const galleryEl = document.getElementById('holaf-viewer-gallery');
        if (galleryEl && galleryEl.scrollTop > 0) return false;
        return true;
    },

    /**
     * Rejoue la resynchronisation en attente si elle est sans perturbation ;
     * sinon elle reste en attente (rejouée au tick suivant / retour d'onglet).
     * @returns {Promise<boolean>} true si un rechargement complet vient d'être lancé.
     */
    async _maybeRunRemoteResync() {
        if (!this._remotePollPendingResync) return false;
        if (!this._canRunRemoteResync()) return false;
        this._remotePollPendingResync = false;
        await this.loadFilteredImages();
        return true;
    },

    /**
     * Compteurs de filtres SERVEUR (dossiers/tags + counts) : rafraîchis à
     * l'OUVERTURE du panneau (2 GET d'options, PAS de rechargement de liste).
     * Choix : pas de rafraîchissement à chaque tick — reconstruire les listes
     * pendant que l'utilisateur les manipule volerait le focus ; la vérité des
     * compteurs reste rafraîchie à l'ouverture, à la bascule de source et à
     * chaque changement manuel de filtres (loadAndPopulateFilters).
     * @returns {Promise<boolean>} true si un refresh a été lancé.
     */
    async _refreshRemoteFilterCountsIfOpen() {
        if (GallerySource.activeId() !== 'remote') return false;
        if (!this._isPanelVisible()) return false;
        await this.loadAndPopulateFilters(false, true);
        return true;
    },

    _performFullReset(resetLocks) {
        const newFilters = {
            filename_search: '',
            prompt_search: '',
            workflow_search: '',
            startDate: '',
            endDate: '',
            tags_filter: [],
            // Le tri fait partie des filtres LOCAUX : le reset doit le ramener
            // au tri chronologique historique (sinon une galerie « resetée »
            // resterait triée par nom/taille).
            sort: DEFAULT_SORT,
            bool_filters: { has_workflow: null, has_prompt: null, has_edits: null, has_tags: null },
        };

        if (resetLocks) {
            newFilters.locked_folders = [];
        } else {
            newFilters.locked_folders = imageViewerState.getState().filters.locked_folders;
        }

        this.saveSettings(newFilters);

        document.querySelectorAll('#holaf-viewer-folders-filter input[type="checkbox"]').forEach(cb => {
            const item = cb.closest('.holaf-viewer-filter-item');
            const folderId = item ? item.dataset.folderId : null;
            const isLocked = !resetLocks && folderId && newFilters.locked_folders.includes(folderId);
            if (!isLocked) {
                cb.checked = true;
            }
        });
        document.querySelectorAll('#holaf-viewer-formats-filter input[type="checkbox"]').forEach(cb => cb.checked = true);

        if (resetLocks) {
            document.querySelectorAll('.holaf-folder-lock-icon.locked').forEach(icon => {
                icon.classList.remove('locked');
                icon.innerHTML = ICONS.unlocked;
                icon.title = 'Lock this folder (prevents changes from All/None/Invert)';
            });
        }

        const trashCheckbox = document.getElementById('folder-filter-trashcan');
        if (trashCheckbox) trashCheckbox.checked = false;

        this.triggerFilterChange(true); // Reset is typically deliberate, so immediate
    },

    async _resetFilters() {
        const { locked_folders } = imageViewerState.getState().filters;
        if (locked_folders.length === 0) {
            this._performFullReset(true);
            return;
        }

        const choice = await AIH.ask({
            title: t("iv.resetFiltersConfirmTitle"),
            message: t("iv.resetFiltersConfirmMsg"),
            buttons: [
                { text: t("iv.cancel"), value: "cancel", type: "cancel" },
                { text: t("iv.resetKeepLocks"), value: "reset_keep_locks" },
                { text: t("iv.unlockAndReset"), value: "unlock_and_reset", type: "confirm" }
            ]
        });

        switch (choice) {
            case "unlock_and_reset": this._performFullReset(true); break;
            case "reset_keep_locks": this._performFullReset(false); break;
            case "cancel": default: return;
        }
    },

    _saveCurrentFilterState() {
        if (!this.panelElements) return;

        // Cases de dossiers LOCAUX rendues dans le panneau (la corbeille, si
        // elle existe, est un item à part dans ce même conteneur).
        const folderCheckboxes = [...document.querySelectorAll('#holaf-viewer-folders-filter input[type="checkbox"]')];
        const selectedFolders = folderCheckboxes.filter(cb => cb.checked).map(cb => cb.id.replace('folder-filter-', ''));
        const selectedFormats = [...document.querySelectorAll('#holaf-viewer-formats-filter input:checked')].map(cb => cb.id.replace('format-filter-', ''));
        const currentFilters = imageViewerState.getState().filters;

        const settingsToSave = {
            format_filters: selectedFormats,
            startDate: UI.elements.dateStart ? UI.elements.dateStart.value : '',
            endDate: UI.elements.dateEnd ? UI.elements.dateEnd.value : '',
            filename_search: currentFilters.filename_search,
            prompt_search: currentFilters.prompt_search,
            workflow_search: currentFilters.workflow_search,
        };

        // ANTI-EMPOISONNEMENT : sans aucune case de dossier dans le DOM, la
        // liste des dossiers n'est pas (encore) connue — 1re ouverture du
        // panneau (options chargées plus tard), ou source serveur (DOM local
        // vidé). Relire le DOM écrirait `folder_filters: []` dans config.ini,
        // ce qui vaut « aucun dossier coché » (galerie VIDE) et non « jamais
        // choisi » (null → tout affiché) : on ne sauvegarde donc PAS
        // folder_filters tant que la liste n'est pas rendue.
        //
        // Tant que l'utilisateur n'a rien réduit (état « jamais choisi » =
        // null et toutes les cases cochées), on n'écrit rien non plus : la
        // sentinelle null survit et les dossiers créés plus tard restent
        // affichés (une liste explicite figée les masquerait).
        const allFoldersChecked = folderCheckboxes.length > 0 && folderCheckboxes.every(cb => cb.checked);
        const keepNeverChosen = currentFilters.folder_filters === null && allFoldersChecked;
        if (folderCheckboxes.length > 0 && !keepNeverChosen) {
            settingsToSave.folder_filters = selectedFolders;
        }

        this.saveSettings(settingsToSave);
    },

    async loadAndPopulateFilters(isInitialLoad = false, isUpdate = false) {
        try {
            // La brique lève sur non-2xx/non-JSON → catch : message d'erreur
            // dans le panneau des filtres (comportement inchangé).
            const data = await GallerySource.active().fetchFilterOptions();

            const state = imageViewerState.getState();
            imageViewerState.setState({ status: { lastDbUpdateTime: data.last_update_time || state.status.lastDbUpdateTime } });

            // Remember the current folder/format signature so checkForUpdates can detect
            // structural changes (new folder/format) without rebuilding the filter DOM
            // on every detection pass.
            this._lastFilterSignature = {
                subfolders: (data.subfolders || []).map(f => f.path).sort().join('\u0000'),
                formats: (data.formats || []).slice().sort().join('\u0000')
            };

            if (this.panelElements) {
                const tagSuggestionsEl = document.getElementById('holaf-viewer-tag-suggestions');
                if (tagSuggestionsEl) {
                    tagSuggestionsEl.innerHTML = '';
                    (data.tags || []).forEach(tag => {
                        const option = document.createElement('option');
                        option.value = tag;
                        tagSuggestionsEl.appendChild(option);
                    });
                }

                const foldersEl = document.getElementById('holaf-viewer-folders-filter');
                const formatsEl = document.getElementById('holaf-viewer-formats-filter');

                if (GallerySource.activeId() === 'remote') {
                    // Source SERVEUR (étape 5) : options mappées par le provider
                    // remote → listes DÉDIÉES (dossiers/tags + comptes). Le DOM
                    // local (masqué) reste VIDE : les filtres locaux (folder_filters/
                    // format_filters) ne sont donc jamais pollués en mode serveur.
                    if (foldersEl) foldersEl.innerHTML = '';
                    if (formatsEl) formatsEl.innerHTML = '';
                    UI.populateRemoteFilterOptions(data);
                } else {
                    if (foldersEl) foldersEl.innerHTML = '';
                    if (formatsEl) formatsEl.innerHTML = '';

                    const onFilterChange = () => this.triggerFilterChange();

                    const { folder_filters, format_filters } = state.filters;
                    const hasSavedFolderFilters = folder_filters !== null;
                    const hasSavedFormatFilters = format_filters !== null;

                    const allFolderData = (data.subfolders || []).filter(f => f.path !== 'trashcan');
                    const trashData = (data.subfolders || []).find(f => f.path === 'trashcan');

                    if (foldersEl) {
                        // Parité avec la source serveur (image_viewer_ui.js
                        // #populateRemoteFilterOptions) : sans aucun dossier à
                        // lister, la colonne ne doit pas rester muette.
                        if (allFolderData.length === 0 && !trashData) {
                            foldersEl.innerHTML = `<p class="holaf-viewer-message"><em>${t('iv.noFolders')}</em></p>`;
                        }
                        allFolderData.forEach(folderData => {
                            const id = folderData.path;
                            const isChecked = !hasSavedFolderFilters || folder_filters.includes(id);
                            const label = id === 'root' ? `(root) (${folderData.count})` : `${id} (${folderData.count})`;
                            foldersEl.appendChild(this.createFilterItem(`folder-filter-${id}`, label, isChecked, onFilterChange, id));
                        });

                        if (trashData) {
                            const separator = document.createElement('div');
                            separator.className = 'holaf-viewer-trash-separator';
                            foldersEl.appendChild(separator);

                            const isTrashChecked = hasSavedFolderFilters && folder_filters.includes('trashcan');

                            const trashCheckboxItem = this.createFilterItem('folder-filter-trashcan', t('iv.trashcan'), isTrashChecked, (e) => {
                                const otherFolderCheckboxes = foldersEl.querySelectorAll('input[type="checkbox"]:not(#folder-filter-trashcan)');
                                if (e.target.checked) {
                                    this._lastFolderFilterState = [...otherFolderCheckboxes].filter(cb => cb.checked).map(cb => cb.id);
                                    otherFolderCheckboxes.forEach(cb => { cb.checked = false; cb.disabled = true; });
                                } else {
                                    otherFolderCheckboxes.forEach(cb => {
                                        cb.disabled = false;
                                        if (this._lastFolderFilterState && this._lastFolderFilterState.includes(cb.id)) {
                                            cb.checked = true;
                                        }
                                    });
                                }
                                onFilterChange();
                            });

                            const trashContainer = trashCheckboxItem;
                            trashContainer.style.display = 'flex';
                            trashContainer.style.justifyContent = 'space-between';
                            trashContainer.style.alignItems = 'center';

                            const emptyTrashBtn = document.createElement('button');
                            emptyTrashBtn.textContent = t('iv.empty');
                            emptyTrashBtn.title = t('iv.emptyTrashTitle');
                            emptyTrashBtn.style.cssText = 'font-size: 10px; padding: 2px 6px; margin-left: 10px; background-color: var(--holaf-error-color, #802020); color: var(--holaf-button-text, white); border: 1px solid var(--holaf-border-color, #c03030); cursor: pointer; border-radius: 4px;';
                            emptyTrashBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); this._handleEmptyTrash(); };
                            trashContainer.appendChild(emptyTrashBtn);
                            foldersEl.appendChild(trashContainer);

                            if (trashCheckboxItem && trashCheckboxItem.querySelector('input').checked) {
                                foldersEl.querySelectorAll('input[type="checkbox"]:not(#folder-filter-trashcan)').forEach(cb => cb.disabled = true);
                            }
                        }
                    }

                    if (formatsEl) {
                        data.formats.forEach(format => {
                            const isChecked = !hasSavedFormatFilters || format_filters.includes(format);
                            formatsEl.appendChild(this.createFilterItem(`format-filter-${format}`, format, isChecked, onFilterChange));
                        });
                    }
                }
            }

            if (!isUpdate) {
                await this.loadFilteredImages(isInitialLoad);
            }
        } catch (e) {
            console.error("[Holaf ImageViewer] Failed to load filter options:", e);
            const remoteActive = GallerySource.activeId() === 'remote';
            const errorEl = remoteActive
                ? document.getElementById('holaf-viewer-remote-folders-filter')
                : document.getElementById('holaf-viewer-folders-filter');
            if (this.panelElements && errorEl) {
                errorEl.innerHTML = `<p class="holaf-viewer-message error">${t('iv.errorLoadingFilters')}</p>`;
            }
        }
    },

    async _fetchFilteredImages(limit = null, offset = 0) {
        const { filters } = imageViewerState.getState();

        // La source active construit le corps (retrait des filtres internes,
        // limit/offset) et POST /holaf/images/list ; on ne mappe ici que
        // l'erreur d'affichage historique.
        const data = await GallerySource.active().fetchPage({ offset, limit, filters })
            .catch((e) => {
                // Message historique conservé : « HTTP error <status> » est
                // affiché dans la zone de chargement par loadFilteredImages().
                if (e instanceof HolafFetchError && e.status >= 400) {
                    throw new Error(`HTTP error ${e.status}`);
                }
                throw e;
            });

        return data;
    },

    /**
     * Fetch ONLY images with mtime > minMtime (same filters as the current view).
     * The backend returns them already ordered by mtime DESC, so they are newer
     * than everything currently in state.images.
     */
    async _fetchIncrementalImages(minMtime) {
        const { filters } = imageViewerState.getState();
        // La source active construit le corps (retrait locked_folders + min_mtime)
        // et POST /holaf/images/list (lève sur non-2xx/non-JSON → catch de
        // checkForUpdates, trace console inchangée).
        return GallerySource.active().fetchDelta({ filters, minMtime });
    },

    /**
     * Compares the folder/format signature of a fresh filter-options payload with the
     * last one we rendered. Returns true when the list of folders or formats changed.
     * The cached signature is always refreshed so the next comparison uses the latest.
     */
    _filterSignatureChanged(filterData) {
        const next = {
            subfolders: (filterData.subfolders || []).map(f => f.path).sort().join('\u0000'),
            formats: (filterData.formats || []).slice().sort().join('\u0000')
        };
        const previous = this._lastFilterSignature;
        const changed = !previous || previous.subfolders !== next.subfolders || previous.formats !== next.formats;
        this._lastFilterSignature = next;
        return changed;
    },

    async loadFilteredImages(isInitialLoad = false) {
        if (this.isLoading) return; 
        
        this.isLoading = true;
        // Tout rechargement complet est une MUTATION LOCALE : un tick de poll
        // serveur démarré avant décrit un état périmé (cf. checkRemoteUpdates).
        this._remotePollMutationSeq = (this._remotePollMutationSeq || 0) + 1;
        this._loadingMore = false;

        try {
            const { filters } = imageViewerState.getState();
            // An explicitly empty folder_filters array means the user deselected ALL
            // folders → show zero images (placeholder). A null value means
            // "no folder filter" (never chosen) → keep the normal (all folders) behaviour.
            // ATTENTION SOURCE : ce tri-état est propre au filtre LOCAL. En source
            // 'remote', `folder_filters` n'a AUCUN effet (les dossiers serveur vivent
            // dans state.ui.remote_subfolders, où [] = AUCUN filtre → GET /api/media
            // sans `subfolders`) : le court-circuit doit donc être RÉSERVÉ à la source
            // locale, sinon la galerie serveur se vidait SANS même émettre la requête
            // de liste alors que les dossiers/compteurs (GET /api/media/folders)
            // s'affichaient — symptôme « Aucune image ne correspond aux filtres ».
            if (GallerySource.activeId() !== 'remote'
                && Array.isArray(filters.folder_filters) && filters.folder_filters.length === 0) {
                resetWindowCache();
                imageViewerState.setState({
                    images: [],
                    totalCount: 0,
                    selectedImages: new Set(),
                    activeImage: null,
                    currentNavIndex: -1,
                    status: { pendingNewImages: false, isLoading: false, error: null }
                });
                this.syncGallery([]);
                this.updateStatusBar(0, imageViewerState.getState().status.totalImageCount);
                this._updateActionButtonsState();
                this.isLoading = false;
                if (this.isDirty) { this._executeLoad(); }
                return;
            }

            if (isInitialLoad && this.panelElements) {
                this.setLoadingState(t("iv.applyingFilters"));
            }

            const currentState = imageViewerState.getState();
            const currentSelectedPaths = new Set(currentState.selectedPaths);
            const activeImageCanonPath = currentState.activeImage ? currentState.activeImage.path_canon : null;

            resetWindowCache();
            imageViewerState.setState({ selectedImages: new Set() });

            const data = await this._fetchFilteredImages(PAGE_SIZE, 0);
            const windowImages = data.images || [];
            const totalCount = (data.total_count != null) ? data.total_count : (data.filtered_count ?? 0);
            const sparse = new Array(totalCount);

            const newSelectedImages = new Set();
            if (currentSelectedPaths.size > 0) {
                windowImages.forEach(img => {
                    if (currentSelectedPaths.has(img.path_canon)) {
                        newSelectedImages.add(img);
                    }
                });
            }

            let newActiveImage = null;
            let newNavIndex = -1;

            if (activeImageCanonPath) {
                newNavIndex = windowImages.findIndex(img => img.path_canon === activeImageCanonPath);
                if (newNavIndex > -1) {
                    newActiveImage = windowImages[newNavIndex];
                }
            }

            const currentStatus = imageViewerState.getState().status;
            imageViewerState.setState({
                images: sparse,
                totalCount,
                selectedImages: newSelectedImages,
                activeImage: newActiveImage,
                currentNavIndex: newNavIndex,
                status: { ...currentStatus, pendingNewImages: false, isLoading: false, error: null }
            });

            setWindowLoaded(imageViewerState.getState(), 0, windowImages);

            this.syncGallery(sparse);

            this.updateStatusBar(totalCount, data.total_db_count);


            const allThumbsGenerated = data.total_db_count > 0 && data.generated_thumbnails_count >= data.total_db_count;
            imageViewerState.setState({
                status: {
                    allThumbnailsGenerated: allThumbsGenerated,
                    generatedThumbnailsCount: data.generated_thumbnails_count || 0,
                }
            });

            if (!allThumbsGenerated && !this.statsRefreshIntervalId) {
                // Defer stats refresh only once to avoid starvation on rapid filter changes
                if (!this._statsDeferralScheduled) {
                    this._statsDeferralScheduled = true;
                    if (this._statsDeferTimer) clearTimeout(this._statsDeferTimer);
                    this._statsDeferTimer = setTimeout(() => {
                        this._statsDeferTimer = null;
                        if (!this.statsRefreshIntervalId) {
                            this.statsRefreshIntervalId = setInterval(() => this.fetchAndUpdateThumbnailStats(), STATS_REFRESH_INTERVAL_MS);
                        }
                    }, 3000);
                }
            } else if (allThumbsGenerated && this.statsRefreshIntervalId) {
                clearInterval(this.statsRefreshIntervalId); this.statsRefreshIntervalId = null;
            }

        } catch (e) {
            console.error("[Holaf ImageViewer] Failed to load images:", e);
            if (this.panelElements) this.setLoadingState(`Error: ${e.message}`);
            imageViewerState.setState({ images: [], totalCount: 0, activeImage: null, currentNavIndex: -1, status: { error: e.message } });
        } finally {
            this.isLoading = false;
            if (this.isDirty) {
                setTimeout(() => this._executeLoad(), 0);
            }
            this._updateActionButtonsState();
        }
    },



    syncGallery: function (images) {
        if (this.panelElements) { 
            syncGallery(this, images);
        }
    },
    refreshSingleThumbnail: function (path_canon) { return refreshThumbnailInGallery(path_canon); },

    _handleKeyDown: function (e) { return Navigation.handleKeyDown(this, e); },
    _navigate: function (direction) { return Navigation.navigate(this, direction); },
    _navigateGrid: function (direction) { return Navigation.navigateGrid(this, direction); },
    _handleEscape: function () { return Navigation.handleEscape(this); },
    _showZoomedView: function (image) {
        if (image) Navigation.showZoomedView(this, image);
    },
    _hideZoomedView: function () { return Navigation.hideZoomedView(this); },
    _showFullscreenView: function () {
        const { activeImage } = imageViewerState.getState();
        if (activeImage) Navigation.showFullscreenView(this, activeImage);
    },
    _hideFullscreenView: function () { return Navigation.hideFullscreenView(this); },

    _startStatusAnimation() {
        if (this.exportStatusRaf) return;
        const loop = () => {
            this.updateStatusBar();
            this.exportStatusRaf = requestAnimationFrame(loop);
        };
        this.exportStatusRaf = requestAnimationFrame(loop);
    },

    _stopStatusAnimation() {
        if (this.exportStatusRaf) {
            cancelAnimationFrame(this.exportStatusRaf);
            this.exportStatusRaf = null;
        }
    },

    async processExportDownloadQueue() {
        let state = imageViewerState.getState();
        if (state.exporting.queue.length === 0) {
            this._stopStatusAnimation();

            const newExportStats = { totalFiles: 0, completedFiles: 0, currentFileName: '', currentFileProgress: 0 };
            imageViewerState.setState({
                status: { isExporting: false },
                exporting: { stats: newExportStats, activeToastId: null }
            });

            if (state.exporting.activeToastId && state.exporting.stats.completedFiles > 0) {
                updateToast(state.exporting.activeToastId, {
                    message: t("iv.exportQueueComplete", { count: state.exporting.stats.completedFiles }),
                    type: 'success',
                    progress: 100,
                    html: true
                });
                setTimeout(() => hideToast(state.exporting.activeToastId), 5000);
            } else if (state.exporting.activeToastId) {
                hideToast(state.exporting.activeToastId);
            }
            this.updateStatusBar();
            return;
        }

        this._startStatusAnimation();

        const newQueue = [...state.exporting.queue];
        const fileToDownload = newQueue.shift();
        const { export_id, path, size } = fileToDownload;
        const filename = path.split('/').pop();

        imageViewerState.setState({
            exporting: {
                queue: newQueue,
                stats: { ...state.exporting.stats, currentFileName: filename, currentFileProgress: 0 }
            }
        });

        state = imageViewerState.getState();

        let receivedBytes = 0;
        const chunks = [];
        const totalChunks = Math.ceil(size / DOWNLOAD_CHUNK_SIZE);

        try {
            for (let i = 0; i < totalChunks; i++) {
                // La source active construit l'URL /holaf/images/export-chunk.
                // raw:true → Response brute : lecture arrayBuffer() inchangée.
                // (En mode brut la brique ne lève pas sur non-2xx → test .ok conservé.)
                const response = await GallerySource.active().fetchExportChunk({
                    exportId: export_id,
                    filePath: path,
                    chunkIndex: i,
                    chunkSize: DOWNLOAD_CHUNK_SIZE,
                });
                if (!response.ok) throw new Error(`HTTP error ${response.status} for chunk ${i}`);

                const chunk = await response.arrayBuffer();
                chunks.push(chunk);
                receivedBytes += chunk.byteLength;

                imageViewerState.setState({
                    exporting: {
                        stats: {
                            ...imageViewerState.getState().exporting.stats,
                            currentFileProgress: (receivedBytes / size) * 100
                        }
                    }
                });
            }

            const blob = new Blob(chunks);
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(blobUrl);

            const currentCompleted = imageViewerState.getState().exporting.stats.completedFiles;
            imageViewerState.setState({ exporting: { stats: { completedFiles: currentCompleted + 1 } } });

            setTimeout(() => this.processExportDownloadQueue(), 100);

        } catch (error) {
            console.error(`[Holaf ImageViewer] Failed to download file ${filename}:`, error);
            const activeToastId = imageViewerState.getState().exporting.activeToastId;
            if (activeToastId) {
                updateToast(activeToastId, {
                    message: t("iv.downloadFailed", { filename, error: error.message }),
                    type: 'error',
                    progress: 100,
                    html: true
                });
            }
            this._stopStatusAnimation();
            imageViewerState.setState({ status: { isExporting: false }, exporting: { activeToastId: null } });
            this.updateStatusBar();
        }
    },

    _updateActiveThumbnail(navIndex) {
    },

    async fetchAndUpdateThumbnailStats() {
        if (this.isLoading) return; 
        const state = imageViewerState.getState();
        if (state.status.allThumbnailsGenerated && this.statsRefreshIntervalId) {
            clearInterval(this.statsRefreshIntervalId); this.statsRefreshIntervalId = null; return;
        }
        try {
            // La brique lève sur non-2xx → catch vide historique (poll silencieux).
            const stats = await GallerySource.active().fetchThumbnailStats();

            const allGenerated = stats.generated_thumbnails_count >= stats.total_db_count;
            imageViewerState.setState({
                status: {
                    allThumbnailsGenerated: allGenerated,
                    generatedThumbnailsCount: stats.generated_thumbnails_count,
                    totalImageCount: stats.total_db_count
                }
            });

            this.updateStatusBar();

            if (allGenerated && this.statsRefreshIntervalId) {
                clearInterval(this.statsRefreshIntervalId); this.statsRefreshIntervalId = null;
            }
        } catch (e) { }
    },

    updateStatusBar(filteredCount, totalCount) {
        const statusBarEl = document.getElementById('holaf-viewer-statusbar');
        if (!statusBarEl) return;
        const state = imageViewerState.getState();

        if (state.status.isExporting) {
            const progress = state.exporting.stats.currentFileProgress.toFixed(1);
            const text = t("iv.exportingStatus", { done: state.exporting.stats.completedFiles + 1, total: state.exporting.stats.totalFiles, name: state.exporting.stats.currentFileName });
            statusBarEl.textContent = `${text} [${progress}%]`;

            if (state.exporting.activeToastId) {
                updateToast(state.exporting.activeToastId, {
                    message: text,
                    progress: state.exporting.stats.currentFileProgress
                });
            }
            return;
        }

        const currentFilteredCount = filteredCount !== undefined ? filteredCount : state.status.filteredImageCount;
        const currentTotalDbCount = totalCount !== undefined ? totalCount : state.status.totalImageCount;

        if (filteredCount !== undefined) imageViewerState.setState({ status: { filteredImageCount: filteredCount } });
        if (totalCount !== undefined) imageViewerState.setState({ status: { totalImageCount: totalCount } });

        let statusText = t("iv.displaying", { filtered: currentFilteredCount, total: currentTotalDbCount });

        if (state.exporting.queue.length > 0) {
            statusText += t("iv.exportQueueStatus", { count: state.exporting.queue.length });
        } else if (currentTotalDbCount > 0 && !state.status.allThumbnailsGenerated) {
            const percentage = ((state.status.generatedThumbnailsCount / currentTotalDbCount) * 100).toFixed(1);
            statusText += t("iv.thumbnailsStatus", { done: state.status.generatedThumbnailsCount, total: currentTotalDbCount, percentage });
        } else if (currentTotalDbCount === 0) {
            statusText += t("iv.thumbnailsNA");
        }

        const selectedCount = imageViewerState.getState().selectedPaths.size;
        if (selectedCount > 0) {
            statusText += t("iv.selectedStatus", { count: selectedCount });
        }
        statusBarEl.textContent = statusText;
    },

    createFilterItem(id, label, isChecked, onChange, folderId = null) {
        const container = document.createElement('div');
        container.className = 'holaf-viewer-filter-item';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = id;
        checkbox.checked = isChecked;
        checkbox.onchange = onChange;

        const labelEl = document.createElement('label');
        labelEl.htmlFor = id;
        labelEl.textContent = label;

        const elementsToAppend = [];

        if (folderId) {
            container.dataset.folderId = folderId;
            const lockIcon = document.createElement('a');
            lockIcon.href = '#';
            lockIcon.className = 'holaf-folder-lock-icon';

            const { locked_folders } = imageViewerState.getState().filters;
            const isLocked = locked_folders.includes(folderId);

            lockIcon.innerHTML = isLocked ? ICONS.locked : ICONS.unlocked;
            lockIcon.title = isLocked ? t('iv.unlockFolderTitle') : t('iv.lockFolderTitle');
            lockIcon.classList.toggle('locked', isLocked);

            lockIcon.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();

                const currentState = imageViewerState.getState();
                let currentLocked = [...currentState.filters.locked_folders];
                const isCurrentlyLocked = currentLocked.includes(folderId);

                if (isCurrentlyLocked) {
                    currentLocked = currentLocked.filter(f => f !== folderId);
                } else {
                    currentLocked.push(folderId);
                }

                this.saveSettings({ locked_folders: currentLocked });

                lockIcon.innerHTML = !isCurrentlyLocked ? ICONS.locked : ICONS.unlocked;
                lockIcon.title = !isCurrentlyLocked ? t('iv.unlockFolderTitle') : t('iv.lockFolderTitle');
                lockIcon.classList.toggle('locked', !isCurrentlyLocked);
            };
            elementsToAppend.push(lockIcon);
        }

        elementsToAppend.push(checkbox, labelEl);
        container.append(...elementsToAppend);

        return container;
    },

    /**
     * Affiche un état de chargement/erreur DANS la zone de galerie SANS détruire
     * la grille virtualisée (HolafGrid).
     *
     * L'ancienne version faisait `galleryEl.innerHTML = …`, ce qui arrachait le
     * root/sizer/surface de la grille du DOM : plus rien ne pouvait ensuite y
     * être rendu, et le libellé restait affiché indéfiniment — symptôme « la
     * galerie serveur reste bloquée sur “Application des filtres…” » (le
     * correctif précédent, en supprimant le court-circuit vide côté serveur,
     * avait rendu ce chemin atteignable pour la source distante).
     *
     * On pose donc un message DÉDIÉ (premier enfant, donc visible) et on masque
     * la grille le temps du chargement. `syncGallery()` nettoie le message et
     * ré-affiche la grille en fin de chargement ; en cas d'échec, le message
     * d'erreur reste — jamais d'état de chargement éternel.
     */
    setLoadingState(message) {
        if (!this.panelElements) return;
        const g = document.getElementById("holaf-viewer-gallery");
        if (!g) return;
        let el = g.querySelector('.holaf-viewer-loading-message');
        if (!el) {
            el = document.createElement('p');
            el.className = 'holaf-viewer-message holaf-viewer-loading-message';
            g.insertBefore(el, g.firstChild);
        }
        el.textContent = message;
        // La grille reste dans le DOM (ne JAMAIS la détruire) : on la masque.
        const root = g.querySelector('.holaf-grid-root');
        if (root) root.style.display = 'none';
    },

    async _updateViewerActivity(isActive) {
        // Fire-and-forget (heartbeat) : la brique lève sur non-2xx → .catch()
        // vide pour éviter toute unhandled rejection.
        GallerySource.active().reportViewerActivity(isActive)
            .catch(() => {});
    },
};

// ── Rattrapage de config serveur SANS redémarrage ─────────────────────────
// L'onglet Compte (aih_menu.js) émet « aih-credentials-changed » après une
// sauvegarde réussie. On ré-enregistre le provider distant (idempotent, sans
// réseau) et on re-rend le groupe Source : l'option « Serveur » se réactive
// immédiatement, sans recharger ComfyUI ni ressaisir la clé. Si l'UI n'est pas
// encore construite, le rendu est un no-op sûr (_render sort tôt).
if (typeof document !== 'undefined') {
    document.addEventListener('aih-credentials-changed', () => {
        refreshRemoteSourceRegistration();
        if (holafImageViewer.isInitialized) UI._render(imageViewerState.getState());
    });
}

(async () => {
    const isStandalone = window.location.pathname.startsWith('/holaf/view');

    if (isStandalone) {
        console.log("[Holaf] Standalone mode detected. Skipping ComfyUI app import.");
        return;
    }

    try {
        // app is already available via compat layer (window.comfyAPI or legacy import)
        app = comfyApp;

        if (app) {
            app.holafImageViewer = holafImageViewer;

            app.registerExtension({
                name: "Holaf.ImageViewer.Panel",
                async setup() {
                    await holafImageViewer.init();

                    holafBridge.listen((data) => {
                        if (data.type === 'LOAD_WORKFLOW') {
                            try {
                                app.loadGraphData(data.payload);
                                showToast({ message: t("iv.workflowLoadedFromGallery"), type: "success" });
                            } catch (e) {
                                console.error("Failed to load workflow from bridge:", e);
                            }
                        }
                    });

                    const injectButton = () => {
                        const menu = document.querySelector(".comfy-menu");
                        if (!menu) return false;

                        if (menu.querySelector("#holaf-standalone-btn")) return true;

                        const buttons = Array.from(menu.querySelectorAll('button'));
                        const mainButton = buttons.find(b => b.textContent && b.textContent.includes("AIH Image Viewer"));

                        if (mainButton) {
                            const standaloneLink = document.createElement("button");
                            standaloneLink.id = "holaf-standalone-btn"; 
                            standaloneLink.textContent = t("iv.viewerNewTab");
                            standaloneLink.style.fontSize = "0.8em";
                            standaloneLink.style.opacity = "0.8";
                            standaloneLink.style.marginTop = "-5px";
                            standaloneLink.onclick = () => {
                                holafImageViewer.detachToStandalone();
                            };
                            mainButton.parentNode.insertBefore(standaloneLink, mainButton.nextSibling);
                            return true;
                        }
                        return false;
                    };

                    let attempts = 0;
                    const interval = setInterval(() => {
                        if (injectButton() || attempts > 20) {
                            clearInterval(interval);
                        }
                        attempts++;
                    }, 500);
                }
            });
        }
    } catch (e) {
        console.log("[Holaf] Error setting up ImageViewer (possibly standalone or unexpected error):", e);
    }
})();

export function initStandaloneGallery() {
    console.log("[Holaf] Initializing Standalone Gallery...");
    holafImageViewer.init().then(() => {
        holafImageViewer.show();
    });
}

export default holafImageViewer;
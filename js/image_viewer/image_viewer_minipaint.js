/*
 * Copyright (C) 2026 Holaf
 * Holaf Utilities — Image Viewer : volet OUTIL EXTERNE (miniPaint)
 * ----------------------------------------------------------------------------
 * PHASES 2 ET 3 de la bascule de l'éditeur d'images du pack vers miniPaint.
 *
 * ── PHASE 2 : ENVOYER VERS L'OUTIL ──────────────────────────────────────────
 * Le volet vit dans le panneau de l'éditeur (#holaf-viewer-editor-pane, créé
 * par image_viewer_editor.js) et n'expose qu'UN bouton : « Envoyer vers
 * l'outil ». Un clic :
 *
 *   1. ouvre miniPaint 5.0.1 — servi SAME-ORIGIN par le pack sous /minipaint/
 *      (aih/minipaint_routes.py) — dans une NOUVELLE FENÊTRE
 *      `window.open('/minipaint/?lang=<langue>', 'aih_minipaint_editor', dims)`.
 *      Le NOM DE FENÊTRE est FIXE : le navigateur réattribue la fenêtre
 *      existante → jamais deux éditions concurrentes ;
 *   2. si le navigateur BLOQUE la fenêtre (`window.open` rend `null`), retombe
 *      sur un overlay plein onglet portant un iframe SANDBOXÉ (même origine :
 *      l'API JS `contentWindow.miniPaint` en a besoin) — jamais d'échec sec ;
 *   3. pousse l'image par l'API JS de l'outil : `miniPaint.open(file, {name})`.
 *      L'image est téléchargée ICI (fetch same-origin de `/holaf/images/full`,
 *      qui sert la VERSION ÉDITÉE si elle existe, sinon l'ORIGINAL) puis
 *      habillée en `File` dont l'extension correspond au type réel des octets.
 *      ⚠️ JAMAIS `?image=<url>` : miniPaint 5.0.1 ne décode pas ses paramètres
 *      d'URL, et une URL d'image tierce serait cross-origin (aucun accès JS).
 *      ⚠️ JAMAIS `/view` (route ComfyUI) : `resolveMediaUrl` de la source
 *      active est la seule à connaître l'URL du média.
 *   4. surveille la fenêtre (setInterval ~300 ms) : fermeture → arrêt propre ;
 *      document neuf (F5) → le hook `on_save` est RÉINSTALLÉ et l'image
 *      repoussée ; `api.on_save` remplacé → réinstallé.
 *
 * ── PHASE 3 : RETOUR LOCAL ──────────────────────────────────────────────────
 * `on_save({blob, name})` livre le rendu. Le hook rend une PROMESSE (rejetée →
 * miniPaint affiche l'erreur et le document reste « non enregistré ») et
 * envoie `POST /holaf/images/edition` (multipart : `path_canon`, `ext`, `data`
 * + `project` optionnel). Le serveur écrit `edit/<base>_edited.<ext>` À CÔTÉ
 * du média — L'ORIGINAL N'EST JAMAIS ÉCRASÉ — et incrémente `edit_rev`. L'état
 * de l'image est mis à jour sur place (has_edition / edit_rev) et la vignette
 * est rafraîchie avec le nouveau cache-buster `?mtime=<hash>_<rev>`.
 *
 * « Réinitialiser la version éditée » (`DELETE /holaf/images/edition`) supprime
 * le fichier édité ET le projet à calques : l'original redevient la source.
 * Le bouton n'est JAMAIS un bouton mort : désactivé + expliqué (`title`) quand
 * le paquet miniPaint n'est pas installé, quand l'image n'est pas une image,
 * ou quand aucune version éditée n'existe.
 * ----------------------------------------------------------------------------
 */

import "../aih_strings.js";
import { imageViewerState } from './image_viewer_state.js';
import { GallerySource } from './image_viewer_source.js';
import { showToast as bridgeShowToast } from '../aih_toast_bridge.js';

// Helper i18n central : traduit via AIH.I18n (clé brute si absente).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === 'function' ? I.t(key, params) : key;
};

// ── Constantes du contrat (exportées : les tests les vérifient) ─────────────

/** Préfixe de montage de l'outil (vendor servi same-origin par le pack). */
export const MINIPAINT_MOUNT = '/minipaint/';

/**
 * Nom de fenêtre FIXE : réutiliser le même nom réattribue la fenêtre existante
 * au lieu d'en ouvrir une seconde — une seule session d'édition à la fois.
 */
export const MINIPAINT_WIN_NAME = 'aih_minipaint_editor';

/** Dimensions de la fenêtre d'édition (pixels). */
export const MINIPAINT_WIN_WIDTH = 1280;
export const MINIPAINT_WIN_HEIGHT = 860;

/** Période (ms) de la surveillance de la fenêtre (hook `on_save` + fermeture). */
export const MINIPAINT_WATCH_MS = 300;

/** Sandbox de l'iframe de repli : l'API JS exige `allow-same-origin`. */
export const MINIPAINT_FRAME_SANDBOX = 'allow-same-origin allow-scripts allow-downloads allow-modals';

/** Identifiants DOM du volet (panneau éditeur) et de l'overlay de repli. */
export const MINIPAINT_SECTION_ID = 'holaf-editor-minipaint-section';
export const MINIPAINT_BUTTON_ID = 'holaf-editor-minipaint-btn';
export const MINIPAINT_RESET_BUTTON_ID = 'holaf-editor-minipaint-reset-btn';
export const MINIPAINT_OVERLAY_ID = 'holaf-minipaint-overlay';
export const MINIPAINT_FRAME_ID = 'holaf-minipaint-frame';
export const MINIPAINT_CLOSE_ID = 'holaf-minipaint-close';

// Endpoints de la version éditée (mêmes conventions que l'éditeur : le module
// porte ses endpoints comme image_viewer_editor.js porte les siens).
export const EDITION_ENDPOINT = '/holaf/images/edition';
export const PROJECT_ENDPOINT = '/holaf/images/project';

/** Plafonds client (miroir des constantes serveur de edition_routes.py). */
export const MINIPAINT_MAX_BYTES = 512 * 1024 * 1024;
export const MINIPAINT_PROJECT_MAX_BYTES = 64 * 1024 * 1024;

/** Types MIME acceptés → extension. */
export const MINIPAINT_EXT_BY_TYPE = Object.freeze({
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
});

// ── Langue de l'outil ──────────────────────────────────────────────────────

/**
 * Code de langue miniPaint pour une locale AIH.
 *
 * `AIH.I18n.getLocale()` rend « fr » ou « en ». miniPaint 5.0.1 n'a PAS de
 * dictionnaire « en » (ses codes sont `en-gb`, `fr`, `de`, …) : sans cette
 * correspondance, `?lang=en` chargerait un dictionnaire inexistant et l'outil
 * resterait dans sa langue par défaut.
 *
 * @param {string} [locale] locale AIH (défaut : locale active de AIH.I18n)
 * @returns {string} code de langue miniPaint
 */
export function minipaintLang(locale) {
    let raw = locale;
    if (raw === undefined || raw === null || raw === '') {
        const I = typeof window !== 'undefined' ? window.AIH && window.AIH.I18n : null;
        raw = (I && typeof I.getLocale === 'function') ? I.getLocale() : 'fr';
    }
    const base = String(raw).trim().toLowerCase().split(/[-_]/)[0];
    if (base === 'fr') return 'fr';
    return 'en-gb';
}

/** URL d'ouverture de l'outil (chemin + `?lang=`). */
export function minipaintOpenUrl(locale) {
    return `${MINIPAINT_MOUNT}?lang=${encodeURIComponent(minipaintLang(locale))}`;
}

// ── État de la session d'édition (UNE seule à la fois) ─────────────────────

const mp = {
    mounted: false,
    viewer: null,
    container: null,
    button: null,
    resetButton: null,
    vendor: 'unknown',   // 'unknown' | 'ok' | 'absent'
    open: false,
    mode: '',            // 'fenetre' | 'overlay'
    win: null,
    doc: null,
    frame: null,
    timer: null,
    pushed: false,
    item: null,
    saving: false,
    watchMs: MINIPAINT_WATCH_MS,
};

/** État interne (observation de test / débogage — lecture seule). */
export const minipaintState = mp;

// ── Utilitaires ────────────────────────────────────────────────────────────

function _toast(message, type = 'info', duration = 4000) {
    try { return bridgeShowToast({ message, type, duration }); } catch (e) { return null; }
}

function _stem(filename) {
    const name = String(filename || 'image');
    return name.replace(/\.[A-Za-z0-9]+$/, '') || 'image';
}

const FileCtor = () => {
    if (typeof window !== 'undefined' && typeof window.File === 'function') return window.File;
    return typeof File === 'function' ? File : null;
};

/** Extension acceptée pour un type MIME (sinon `null`). */
export function minipaintExtForType(type) {
    let ty = String(type || '').toLowerCase().trim();
    if (ty === 'image/jpg') ty = 'image/jpeg';
    return MINIPAINT_EXT_BY_TYPE[ty] || null;
}

/** Extension d'après un nom de fichier (`.png`, `.jpg`, `.webp`), sinon `null`. */
function _extFromName(name) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    if (!m) return null;
    return minipaintExtForType('image/' + m[1].toLowerCase().replace('jpg', 'jpeg'));
}

/**
 * Valide le blob rendu par l'outil. LÈVE (message clair) plutôt que de laisser
 * partir un fichier que le serveur refusera APRÈS l'attente.
 */
export function minipaintValidate(file) {
    const blob = (file && file.blob) ? file.blob : null;
    if (!blob) throw new Error(t('iv.mpNoBlob'));
    if (!(blob.size > 0)) throw new Error(t('iv.mpEmpty'));
    if (blob.size > MINIPAINT_MAX_BYTES) {
        throw new Error(t('iv.mpTooLarge', { mb: Math.floor(MINIPAINT_MAX_BYTES / (1024 * 1024)) }));
    }
    const ext = minipaintExtForType(blob.type) || _extFromName(file && file.name);
    if (!ext) throw new Error(t('iv.mpBadFormat', { type: (blob && blob.type) || '?' }));
    return { blob, ext, name: (file && file.name) ? String(file.name) : '' };
}

/** Valide le projet à calques avant l'envoi (miroir du plafond serveur). */
export function minipaintValidateProject(project) {
    if (!project || !(project.size > 0)) return null;
    if (project.size > MINIPAINT_PROJECT_MAX_BYTES) {
        throw new Error(t('iv.mpProjectTooLarge', {
            mb: Math.floor(MINIPAINT_PROJECT_MAX_BYTES / (1024 * 1024)),
        }));
    }
    return project;
}

function _jsonOf(res) {
    return res.json().catch(() => null);
}

// ── Accès à l'API JS de l'outil ────────────────────────────────────────────

function _apiFrom(win) {
    if (!win) return null;
    try {
        const api = win.miniPaint;
        return (api && typeof api === 'object') ? api : null;
    } catch (e) {
        // cross-origin ne doit jamais arriver : le vendor est servi par CE serveur.
        return null;
    }
}

function _sessionApi() {
    if (mp.mode === 'fenetre' && mp.win) return _apiFrom(mp.win);
    if (mp.frame) {
        try { return _apiFrom(mp.frame.contentWindow); } catch (e) { return null; }
    }
    return null;
}

// ── Image active + état global ─────────────────────────────────────────────

function _activeImage() {
    const s = imageViewerState.getState();
    if (s && s.activeImage) return s.activeImage;
    return mp.item;
}

function _isEditableImage(image) {
    if (!image || !image.path_canon) return false;
    const fmt = String(image.format || '').toLowerCase().replace('.', '');
    if (!fmt) return true; // format inconnu : on laisse l'outil décider
    return ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'].includes(fmt);
}

/** Met à jour l'image (liste + image active) sur place, sans re-rendu global. */
function _updateImageState(pathCanon, patch) {
    const s = imageViewerState.getState();
    if (!s) return;
    const images = (s.images || []).map(i => (i.path_canon === pathCanon ? { ...i, ...patch } : i));
    let active = s.activeImage;
    if (active && active.path_canon === pathCanon) active = { ...active, ...patch };
    imageViewerState.setState({ images, activeImage: active });
    if (mp.item && mp.item.path_canon === pathCanon) Object.assign(mp.item, patch);
    if (mp.viewer && mp.viewer.gallery && typeof mp.viewer.gallery.refreshThumbnail === 'function') {
        mp.viewer.gallery.refreshThumbnail(pathCanon);
    }
}

// ── Boutons : jamais de bouton mort (désactivé + expliqué) ─────────────────

export function refreshButtons() {
    const btn = mp.button;
    const rbtn = mp.resetButton;
    const image = _activeImage();

    if (btn) {
        let enabled = false;
        let title = t('iv.mpSendTitle');
        if (mp.vendor === 'absent') {
            title = t('iv.mpUnavailable');
        } else if (mp.vendor !== 'ok') {
            title = t('iv.mpSendTitle');
        } else if (!image) {
            title = t('iv.mpNoImage');
        } else if (!_isEditableImage(image)) {
            title = t('iv.mpOnlyImages');
        } else if (GallerySource.active().capabilities.edit === false) {
            title = t('iv.mpUnavailable');
        } else {
            enabled = true;
        }
        btn.disabled = !enabled;
        btn.title = title;
        btn.setAttribute('aria-label', `${t('iv.mpSend')} — ${title}`);
        btn.style.opacity = enabled ? '1' : '0.5';
        btn.style.cursor = enabled ? 'pointer' : 'default';
    }

    if (rbtn) {
        let enabled = false;
        let title = t('iv.mpResetNone');
        if (mp.vendor === 'absent') {
            title = t('iv.mpUnavailable');
        } else if (image && image.has_edition) {
            enabled = mp.vendor === 'ok';
            title = enabled ? t('iv.mpResetTitle') : t('iv.mpUnavailable');
        }
        rbtn.disabled = !enabled;
        rbtn.title = title;
        rbtn.setAttribute('aria-label', `${t('iv.mpReset')} — ${title}`);
        rbtn.style.opacity = enabled ? '1' : '0.5';
        rbtn.style.cursor = enabled ? 'pointer' : 'default';
    }
}

/**
 * Sonde la présence du vendor miniPaint (HEAD /minipaint/) : absent → le
 * bouton reste DÉSACTIVÉ et EXPLIQUÉ (jamais un bouton mort ni une fenêtre
 * vide). Aucun cache de module : déposer le vendor prend effet au prochain
 * montage.
 */
export async function probeVendor() {
    try {
        if (typeof fetch !== 'function') { mp.vendor = 'absent'; }
        else {
            const res = await fetch(MINIPAINT_MOUNT, { method: 'HEAD', cache: 'no-store' });
            mp.vendor = (res && res.ok) ? 'ok' : 'absent';
        }
    } catch (e) {
        mp.vendor = 'absent';
    }
    refreshButtons();
    return mp.vendor;
}

// ── Montage du volet dans le panneau de l'éditeur ──────────────────────────

/**
 * Crée le volet « Outil externe » dans `container` (le panneau éditeur) et
 * branche ses deux boutons. Idempotent.
 *
 * @param {HTMLElement} container panneau où insérer le volet
 * @param {object} [viewer] la visionneuse (pour rafraîchir la vignette)
 */
export function mount(container, viewer) {
    if (!container) return false;
    if (mp.mounted && mp.container === container) { refreshButtons(); return true; }
    mp.container = container;
    mp.viewer = viewer || mp.viewer;

    let section = container.querySelector(`#${MINIPAINT_SECTION_ID}`);
    if (!section) {
        section = document.createElement('div');
        section.id = MINIPAINT_SECTION_ID;
        section.style.cssText = 'border-top:1px solid var(--holaf-border-color);padding-top:8px;margin-top:4px;display:flex;flex-direction:column;gap:6px;';
        section.innerHTML = `
            <div style="font-size:12px;font-weight:bold;opacity:0.85;">${t('iv.mpTitle')}</div>
            <button id="${MINIPAINT_BUTTON_ID}" class="comfy-button" style="width:100%;font-size:12px;padding:6px;" disabled>${t('iv.mpSend')}</button>
            <button id="${MINIPAINT_RESET_BUTTON_ID}" class="comfy-button" style="width:100%;font-size:12px;padding:6px;" disabled>${t('iv.mpReset')}</button>`;
        container.insertBefore(section, container.firstChild);
    }

    mp.button = section.querySelector(`#${MINIPAINT_BUTTON_ID}`);
    mp.resetButton = section.querySelector(`#${MINIPAINT_RESET_BUTTON_ID}`);
    if (mp.button) mp.button.onclick = () => { openForCurrentImage(); };
    if (mp.resetButton) mp.resetButton.onclick = () => { resetEdition(); };
    mp.mounted = true;
    refreshButtons();
    // Sonde asynchrone : le bouton reste désactivé tant que la réponse n'est pas là.
    probeVendor();
    return true;
}

/** L'image active change (appelé par l'éditeur à l'affichage / au masquage). */
export function setActiveImage(image) {
    if (image === undefined) return;
    refreshButtons();
}

// ── Ouverture de l'outil ───────────────────────────────────────────────────

function _openWindow() {
    if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
    const url = minipaintOpenUrl();
    const features = `width=${MINIPAINT_WIN_WIDTH},height=${MINIPAINT_WIN_HEIGHT}`
        + ',menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=yes';
    let win = null;
    try {
        // NOM DE FENÊTRE FIXE (MINIPAINT_WIN_NAME) : jamais de 2e session.
        win = window.open(url, MINIPAINT_WIN_NAME, features);
    } catch (e) {
        win = null;
    }
    if (!win) return null;
    try { if (win.closed) return null; } catch (e2) { return null; }
    return win;
}

/** Crée (une seule fois) l'overlay de repli et branche son bouton de fermeture. */
function _ensureOverlay() {
    let el = document.getElementById(MINIPAINT_OVERLAY_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = MINIPAINT_OVERLAY_ID;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'holaf-minipaint-title');
    el.style.cssText = 'position:fixed;inset:0;z-index:100000;display:none;flex-direction:column;background:rgba(10,10,14,0.98);';
    el.innerHTML = `
        <header style="display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid var(--holaf-border-color,#333);color:var(--holaf-text-primary,#eee);font-size:13px;">
            <h3 id="holaf-minipaint-title" style="margin:0;font-size:13px;font-weight:bold;">${t('iv.mpOpenTitle')}</h3>
            <span id="holaf-minipaint-filename" style="opacity:0.7;font-size:12px;"></span>
            <span id="holaf-minipaint-state" style="opacity:0.7;font-size:12px;margin-left:auto;"></span>
            <button id="${MINIPAINT_CLOSE_ID}" class="comfy-button" title="${t('iv.mpClose')}">${t('iv.mpClose')}</button>
        </header>
        <div id="holaf-minipaint-banner" style="display:none;padding:6px 12px;color:#fdd;background:rgba(120,20,20,0.6);font-size:12px;"></div>
        <iframe id="${MINIPAINT_FRAME_ID}" title="${t('iv.mpOpenTitle')}"
                sandbox="${MINIPAINT_FRAME_SANDBOX}"
                style="flex:1;width:100%;border:0;background:#fff;"></iframe>`;
    document.body.appendChild(el);
    const closeBtn = el.querySelector(`#${MINIPAINT_CLOSE_ID}`);
    if (closeBtn) closeBtn.addEventListener('click', () => { close(); });
    return el;
}

function _frame() {
    return document.getElementById(MINIPAINT_FRAME_ID);
}

function _setOverlayBanner(message) {
    const banner = document.getElementById('holaf-minipaint-banner');
    if (!banner) return;
    if (!message) { banner.style.display = 'none'; banner.textContent = ''; return; }
    banner.style.display = 'block';
    banner.textContent = String(message);
}

function _setOverlayState(text) {
    const el = document.getElementById('holaf-minipaint-state');
    if (el) el.textContent = String(text == null ? '' : text);
}

/** Ouvre l'overlay de REPLI (iframe same-origin sandboxé) sur ce média. */
function _startOverlay(item) {
    const el = _ensureOverlay();
    const frame = _frame();
    if (!el || !frame) {
        _toast(t('iv.mpUnavailable'), 'error');
        return false;
    }
    mp.open = true;
    mp.mode = 'overlay';
    mp.item = item;
    mp.win = null;
    mp.doc = null;
    mp.pushed = false;
    mp.frame = frame;
    const fn = document.getElementById('holaf-minipaint-filename');
    if (fn) fn.textContent = item.filename || '';
    el.style.display = 'flex';
    _setOverlayBanner(null);
    _setOverlayState('');
    frame.addEventListener('load', _onFrameLoad);
    frame.src = minipaintOpenUrl();
    return true;
}

/** Masque l'overlay et libère son iframe (document miniPaint détruit). */
function _hideOverlay() {
    const el = document.getElementById(MINIPAINT_OVERLAY_ID);
    const frame = _frame();
    if (frame) {
        try { const w = frame.contentWindow; if (w) w.miniPaint = null; } catch (e) { /* ignoré */ }
        try { frame.removeEventListener('load', _onFrameLoad); } catch (e2) { /* ignoré */ }
        try { frame.src = 'about:blank'; } catch (e3) { /* ignoré */ }
    }
    mp.frame = null;
    _setOverlayBanner(null);
    _setOverlayState('');
    const fn = document.getElementById('holaf-minipaint-filename');
    if (fn) fn.textContent = '';
    if (el) el.style.display = 'none';
}

/** `load` de l'iframe de repli : hook de retour PUIS image poussée. */
function _onFrameLoad() {
    if (mp.mode !== 'overlay' || !mp.item) return;
    const frame = _frame();
    if (!frame || frame.src === 'about:blank') return;
    let api = null;
    try { api = _apiFrom(frame.contentWindow); } catch (e) { api = null; }
    if (api && typeof api.open === 'function') {
        _installSaveHook(api);
        _pushImage(api, mp.item);
    }
}

/**
 * « Envoyer vers l'outil » : fenêtre d'abord, overlay de repli ensuite.
 * Une seule session à la fois.
 */
export function openForCurrentImage() {
    const item = _activeImage();
    if (mp.vendor === 'absent') { _toast(t('iv.mpUnavailable'), 'info'); return false; }
    if (!item || !item.path_canon) { _toast(t('iv.mpNoImage'), 'info'); return false; }
    if (!_isEditableImage(item)) { _toast(t('iv.mpOnlyImages'), 'info'); return false; }

    if (mp.open && mp.item) {
        if (mp.item.path_canon === item.path_canon) {
            _focus();
            _toast(t('iv.mpAlreadyOpen'), 'info');
            return true;
        }
        _focus();
        _toast(t('iv.mpOtherOpen', { name: mp.item.filename || '?' }), 'info');
        return false;
    }

    // 1) NOUVELLE FENÊTRE (chemin nominal).
    const win = _openWindow();
    if (win) {
        mp.open = true;
        mp.mode = 'fenetre';
        mp.item = { ...item };
        mp.win = win;
        mp.doc = null;
        mp.pushed = false;
        mp.frame = null;
        _hideOverlay();
        _startWatch();
        watchTick();
        return true;
    }
    // 2) REPLI : overlay plein onglet (iframe sandboxé), jamais d'échec sec.
    _toast(t('iv.mpBlocked'), 'info');
    return _startOverlay({ ...item });
}

function _focus() {
    if (mp.mode === 'fenetre' && mp.win) {
        try { if (!mp.win.closed && typeof mp.win.focus === 'function') mp.win.focus(); } catch (e) { /* ignoré */ }
        return;
    }
    const el = document.getElementById(MINIPAINT_OVERLAY_ID);
    if (el && typeof el.focus === 'function') { try { el.focus(); } catch (e2) { /* ignoré */ } }
}

// ── Surveillance de la fenêtre ─────────────────────────────────────────────

function _startWatch() {
    _stopWatch();
    if (typeof setInterval !== 'function') return false;
    mp.timer = setInterval(() => { watchTick(); }, mp.watchMs || MINIPAINT_WATCH_MS);
    if (mp.timer && typeof mp.timer.unref === 'function') mp.timer.unref();
    return true;
}

function _stopWatch() {
    if (mp.timer) {
        try { clearInterval(mp.timer); } catch (e) { /* ignoré */ }
        mp.timer = null;
    }
}

/** La fenêtre d'édition a été fermée : arrêt propre, état remis à zéro. */
function _windowClosed() {
    _stopWatch();
    mp.mode = '';
    mp.win = null;
    mp.doc = null;
    mp.pushed = false;
    mp.open = false;
    mp.item = null;
    mp.saving = false;
    refreshButtons();
    return true;
}

/**
 * UN tour de surveillance : fermeture → arrêt ; API absente → on repasse ;
 * document neuf (F5) → hook réinstallé + image repoussée.
 *
 * @returns {boolean} vrai si l'API de l'outil est prête
 */
export function watchTick() {
    if (!mp.open || mp.mode !== 'fenetre' || !mp.win) return false;
    const win = mp.win;
    let closed = false;
    try { closed = !!win.closed; } catch (e) { closed = true; }
    if (closed) { _windowClosed(); return false; }
    const api = _apiFrom(win);
    if (!api || typeof api.open !== 'function') return false;
    let doc = null;
    try { doc = win.document || null; } catch (e) { doc = null; }
    if (doc && mp.doc !== doc) { mp.doc = doc; mp.pushed = false; }
    if (api.on_save !== minipaintSaveHook) _installSaveHook(api);
    if (!mp.pushed) {
        mp.pushed = true;
        _pushImage(api, mp.item);
    }
    return true;
}

// ── Pousser l'image dans l'outil ───────────────────────────────────────────

/** URL du projet à calques du média (source de la ré-édition). */
export function minipaintProjectUrl(pathCanon) {
    return `${PROJECT_ENDPOINT}?path_canon=${encodeURIComponent(pathCanon)}`;
}

/** URL (same-origin) de l'image à pousser : média de la source ACTIVE. */
async function _resolveSourceUrl(item) {
    const provider = GallerySource.active();
    let resolved = provider.resolveMediaUrl(item);
    if (resolved && typeof resolved.then === 'function') resolved = await resolved;
    if (resolved && typeof resolved === 'object') resolved = resolved.url;
    if (typeof resolved !== 'string' || !resolved) {
        throw new Error(t('iv.mpNoBlob'));
    }
    return resolved;
}

function _makeFile(blob, name, type) {
    const Ctor = FileCtor();
    if (Ctor) {
        try { return new Ctor([blob], name, { type: type || 'image/png' }); }
        catch (e) { /* repli : un Blob suffit à miniPaint.open */ }
    }
    return blob;
}

/**
 * Télécharge la source à pousser : le PROJET À CALQUES d'abord (quand une
 * version éditée existe : la ré-édition repart des calques), sinon l'IMAGE
 * `/holaf/images/full` — qui sert déjà la version éditée si elle existe, sinon
 * l'original. Jamais `/view`, jamais une URL cross-origin.
 */
export async function fetchSource(item) {
    if (item && item.has_edition) {
        const res = await fetch(minipaintProjectUrl(item.path_canon), {
            credentials: 'same-origin',
            cache: 'no-store',
        });
        if (res && res.status === 200) {
            const blob = await res.blob();
            return { blob: _makeFile(blob, _stem(item.filename) + '.json', 'application/json'), project: true };
        }
        // 404 project_absent → repli silencieux sur l'image.
    }
    const url = await _resolveSourceUrl(item);
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res || res.status !== 200) {
        throw new Error(t('iv.mpFetchFailed', { status: res ? res.status : '?' }));
    }
    const blob = await res.blob();
    const ext = minipaintExtForType(blob.type) || _extFromName(item.filename) || '.png';
    const name = _stem(item.filename) + ext;
    return { blob: _makeFile(blob, name, blob.type || 'image/png'), project: false };
}

async function _pushImage(api, item) {
    if (!api || !item) return;
    const pathCanon = item.path_canon;
    try {
        const src = await fetchSource(item);
        // Session changée / fermée pendant le téléchargement → on abandonne.
        if (!mp.open || !mp.item || mp.item.path_canon !== pathCanon) return;
        await Promise.resolve(api.open(src.blob, { name: src.blob.name || _stem(item.filename) + '.png' }));
    } catch (err) {
        const message = (err && err.message) ? err.message : t('iv.mpFetchFailed', { status: '?' });
        _setOverlayBanner(message);
        _setOverlayState(message);
    }
}

// ── Retour de l'outil : `on_save({blob, name})` ────────────────────────────

/**
 * Hook `on_save` — RÉFÉRENCE STABLE (la surveillance compare l'IDENTITÉ
 * `api.on_save !== minipaintSaveHook` pour savoir s'il faut le réinstaller
 * après un rechargement de la fenêtre).
 *
 * La valeur rendue est une PROMESSE : rejetée → l'outil affiche l'erreur et le
 * document reste « non enregistré ».
 */
export function minipaintSaveHook(file) {
    return _onSave(file);
}

function _installSaveHook(api) {
    try {
        api.on_save = minipaintSaveHook;
    } catch (e) {
        _setOverlayBanner(t('iv.mpUnavailable'));
    }
}

/** Exporte le PROJET À CALQUES de la session (`export({type:'JSON'})`). */
function _exportProject(api) {
    if (!api || typeof api.export !== 'function') return Promise.resolve(null);
    let out;
    try {
        out = api.export({ type: 'JSON' });
    } catch (e) {
        return Promise.reject(e);
    }
    return Promise.resolve(out).then((blob) => {
        if (!blob || !(blob.size > 0)) return null;
        return blob;
    });
}

async function _onSave(file) {
    const item = mp.item;
    mp.saving = true;
    _setOverlayState(t('iv.mpSaving'));
    try {
        if (!item || !item.path_canon) throw new Error(t('iv.mpNoImage'));
        const v = minipaintValidate(file);
        let project = null;
        try {
            project = minipaintValidateProject(await _exportProject(_sessionApi()));
        } catch (e_proj) {
            throw new Error(t('iv.mpSaveFailed', { message: e_proj.message || String(e_proj) }));
        }

        const stem = _stem(item.filename);
        const fd = new FormData();
        fd.append('path_canon', item.path_canon);
        fd.append('ext', v.ext);
        fd.append('data', v.blob, stem + v.ext);
        if (project) fd.append('project', project, stem + '.json');

        const res = await fetch(EDITION_ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            body: fd,
        });
        const data = await _jsonOf(res);
        if (!res.ok || (data && data.status === 'error')) {
            const message = (data && (data.error || data.message)) || `HTTP ${res.status}`;
            throw new Error(message);
        }

        // Retour LOCAL : l'image porte désormais une version éditée.
        const rev = (data && typeof data.edit_rev === 'number') ? data.edit_rev : ((item.edit_rev || 0) + 1);
        _updateImageState(item.path_canon, { has_edition: 1, edit_rev: rev });
        mp.saving = false;
        _setOverlayBanner(null);
        _setOverlayState('');
        _toast(t('iv.mpSaved'), 'success');
        refreshButtons();
        return data || { status: 'ok', edit_rev: rev };
    } catch (err) {
        mp.saving = false;
        const message = (err && err.message) ? err.message : String(err || '?');
        _setOverlayBanner(message);
        _setOverlayState(t('iv.mpSaveFailed', { message }));
        // Promesse REJETÉE : l'outil affiche l'erreur, le document reste non enregistré.
        throw (err instanceof Error) ? err : new Error(message);
    }
}

// ── Réinitialiser la version éditée (retour à l'original) ──────────────────

async function _confirmReset() {
    const message = t('iv.mpConfirmResetMsg');
    const AIH = (typeof window !== 'undefined') ? window.AIH : null;
    if (AIH && typeof AIH.ask === 'function') {
        return !!(await AIH.ask({
            title: t('iv.mpReset'),
            message,
            buttons: [
                { text: t('iv.cancel'), value: false },
                { text: t('iv.mpReset'), value: true, type: 'danger' },
            ],
        }));
    }
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        return !!window.confirm(message);
    }
    return true;
}

/** « Réinitialiser la version éditée » : `DELETE /holaf/images/edition`. */
export async function resetEdition() {
    const item = _activeImage();
    if (!item || !item.path_canon || !item.has_edition) {
        _toast(t('iv.mpResetNone'), 'info');
        return false;
    }
    if (!(await _confirmReset())) return false;
    try {
        const res = await fetch(EDITION_ENDPOINT, {
            method: 'DELETE',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path_canon: item.path_canon }),
        });
        const data = await _jsonOf(res);
        if (!res.ok || (data && data.status === 'error')) {
            const message = (data && (data.error || data.message)) || `HTTP ${res.status}`;
            throw new Error(message);
        }
        const rev = (data && typeof data.edit_rev === 'number') ? data.edit_rev : ((item.edit_rev || 0) + 1);
        _updateImageState(item.path_canon, { has_edition: 0, edit_rev: rev });
        _toast(t('iv.mpResetDone'), 'success');
        refreshButtons();
        return true;
    } catch (err) {
        const message = (err && err.message) ? err.message : String(err || '?');
        _toast(t('iv.mpResetFailed', { message }), 'error');
        return false;
    }
}

// ── Fermeture de la session d'édition ──────────────────────────────────────

/** Ferme l'éditeur (fenêtre OU overlay) et libère ses ressources. */
export function close() {
    if (!mp.open && !mp.win && mp.mode !== 'overlay') return false;
    _stopWatch();
    if (mp.mode === 'fenetre' && mp.win) {
        const w = mp.win;
        mp.win = null;
        try { if (!w.closed && typeof w.close === 'function') w.close(); } catch (e) { /* ignoré */ }
    }
    _hideOverlay();
    mp.open = false;
    mp.mode = '';
    mp.item = null;
    mp.doc = null;
    mp.pushed = false;
    mp.saving = false;
    refreshButtons();
    return true;
}

/** Période de surveillance (surchargeable en test headless). */
export function setWatchMs(ms) {
    const value = Number(ms);
    if (Number.isFinite(value) && value >= 0) mp.watchMs = value;
}

export const MiniPaintTool = {
    mount,
    setActiveImage,
    refreshButtons,
    probeVendor,
    openForCurrentImage,
    watchTick,
    fetchSource,
    minipaintSaveHook,
    resetEdition,
    close,
    setWatchMs,
    state: mp,
};

export default MiniPaintTool;

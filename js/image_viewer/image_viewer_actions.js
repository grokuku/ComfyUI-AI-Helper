/*
 * Copyright (C) 2025 Holaf
 * Holaf Utilities - Image Viewer Actions Module
 *
 * This module handles the logic for user actions like deleting, restoring,
 * and managing metadata for selected images.
 * REFACTOR: Updated to use the central imageViewerState.
 * CORRECTIF: Actions now correctly target the active image in zoom/fullscreen view.
 * FEATURE: Added a confirmation dialog for exporting when there are unsaved edits.
 * MODIFICATION: Made the export dialog fully keyboard-navigable with 2D-aware controls.
 * BUGFIX: The delete operation now provides detailed feedback from the backend, especially on failure.
 */

import "../aih_strings.js";
import { dialogState } from "../holaf_panel_manager.js";
import { imageViewerState } from "./image_viewer_state.js";
import { HolafFetchError } from "../vendor/holaf/holaf-fetch.js";
import { showToast, updateToast, hideToast } from "../aih_toast_bridge.js";
import { GallerySource, buttonEnabled, itemAllowsButton } from "./image_viewer_source.js";
import { patchImagesByKeys } from "./image_viewer_data.js";
import { refreshFavoriteStates } from "./image_viewer_gallery.js";

// Helper i18n central : traduit via AIH.I18n (clé brute si absente).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === "function" ? I.t(key, params) : key;
};

/**
 * Message d'erreur LISIBLE d'un échec d'action, quelle que soit la source.
 *
 * La brique HolafFetch place la raison SERVEUR dans `error.message` (champ
 * `error` du corps JSON : convention maison d'AI-Helper) et le corps complet
 * dans `error.data`. On lit donc, dans l'ordre : `data.message`, `data.error`,
 * puis `message` — et seulement en dernier recours un texte générique. Aucune
 * trace technique (statut, pile) n'atteint l'UI : un refus propriétaire
 * (`_media_owner_guard` → 403 « Accès refusé ») est donc AFFICHÉ tel quel.
 * @param {*} error
 * @returns {string}
 */
function _errorMessage(error) {
    const data = (error && error.data) || null;
    if (data && typeof data === "object") {
        const fromData = data.message || (typeof data.error === "string" ? data.error : "");
        if (fromData) return String(fromData);
    }
    return (error && error.message) || t("iv.unknownServerError");
}

// --- CORRECTIF : Nouvelle fonction d'aide pour déterminer la cible des actions ---
/**
 * Determines the target images for an action based on the current view mode.
 * @returns {object[]} An array of image objects to be processed.
 */
function _getTargets() {
    const state = imageViewerState.getState();
    const viewMode = state.ui.view_mode;

    if (viewMode === 'zoom' || viewMode === 'fullscreen') {
        // En vue zoom ou plein écran, la cible est l'image active.
        return state.activeImage ? [state.activeImage] : [];
    }
    
    // Sinon, en vue galerie, la cible est la sélection multiple.
    return Array.from(state.selectedImages);
}


/**
 * Attaches click listeners to the main action buttons.
 * @param {object} viewer - The main image viewer instance.
 */
export function attachActionListeners(viewer) {
    const btnDelete = document.getElementById('holaf-viewer-btn-delete');
    const btnRestore = document.getElementById('holaf-viewer-btn-restore');
    const btnExtract = document.getElementById('holaf-viewer-btn-extract');
    const btnInject = document.getElementById('holaf-viewer-btn-inject');
    const btnExport = document.getElementById('holaf-viewer-btn-export');
    const btnImport = document.getElementById('holaf-viewer-btn-import');
    const btnFavorite = document.getElementById('holaf-viewer-btn-favorite');
    const btnTags = document.getElementById('holaf-viewer-btn-tags');

    if (btnDelete) btnDelete.onclick = () => handleDelete(viewer);
    if (btnRestore) btnRestore.onclick = () => handleRestore(viewer);
    if (btnExtract) btnExtract.onclick = () => handleExtractMetadata(viewer);
    if (btnInject) btnInject.onclick = () => handleInjectMetadata(viewer);
    if (btnExport) btnExport.onclick = () => handleExport(viewer);
    if (btnFavorite) btnFavorite.onclick = () => handleToggleFavorite(viewer);
    if (btnTags) btnTags.onclick = () => handleEditTags(viewer);
}

/**
 * Updates the enabled/disabled state of action buttons based on the current selection.
 * @param {object} viewer - The main image viewer instance.
 */
export function updateActionButtonsState(viewer) {
    // CORRECTIF : Utiliser _getTargets() pour obtenir les images concernées.
    const targetImages = _getTargets();

    const btnDelete = document.getElementById('holaf-viewer-btn-delete');
    const btnRestore = document.getElementById('holaf-viewer-btn-restore');
    const btnExtract = document.getElementById('holaf-viewer-btn-extract');
    const btnInject = document.getElementById('holaf-viewer-btn-inject');
    const btnExport = document.getElementById('holaf-viewer-btn-export');
    const btnImport = document.getElementById('holaf-viewer-btn-import');
    const btnFavorite = document.getElementById('holaf-viewer-btn-favorite');
    const btnTags = document.getElementById('holaf-viewer-btn-tags');

    const hasSelection = targetImages.length > 0;
    const hasPngSelection = hasSelection && targetImages.some(img => (img.format || '').toLowerCase() === 'png');

    const canPerformNonTrashActions = hasSelection && targetImages.every(img => !img.is_trashed);

    // Capacités de la source ACTIVE, DÉRIVÉES DU CONTRAT (aucune décision sur
    // l'identité de la source) : `buttonEnabled` lit la matrice du provider
    // actif (fail-closed : une capacité absente vaut `false`). Le gating lié à
    // l'ITEM vient du contrat (`itemAllowsButton` : `trash` sur un média vivant,
    // `restore` sur un média en corbeille). Conséquence voulue : passer
    // `trash`/`restore`/`tags` à `true` dans un provider SUFFIT à réactiver les
    // boutons (P2), sans une ligne d'UI supplémentaire.
    const caps = GallerySource.active().capabilities || {};
    const canTrash = buttonEnabled('trash', caps);
    const canRestore = buttonEnabled('restore', caps);
    const canTags = buttonEnabled('tags', caps);
    const canExtractInject = caps.extractInject !== false;
    const canExport = caps.export !== false;
    const trashTargetsAllowed = hasSelection
        && targetImages.every((img) => itemAllowsButton('trash', img));
    const restoreTargetsAllowed = hasSelection
        && targetImages.every((img) => itemAllowsButton('restore', img));

    if (btnDelete) btnDelete.disabled = !canTrash || !trashTargetsAllowed;
    if (btnRestore) btnRestore.disabled = !canRestore || !restoreTargetsAllowed;
    if (btnExtract) btnExtract.disabled = !canExtractInject || !canPerformNonTrashActions || !hasPngSelection;
    if (btnInject) btnInject.disabled = !canExtractInject || !canPerformNonTrashActions || !hasPngSelection;
    if (btnExport) btnExport.disabled = !canExport || !canPerformNonTrashActions;
    if (btnImport) btnImport.disabled = true;

    // ── TAGS (écriture) ─────────────────────────────────────────────────────
    // `tags` n'a aucune restriction d'item (le serveur accepte un média en
    // corbeille) : une sélection quelconque suffit.
    if (btnTags) btnTags.disabled = !canTags || !hasSelection;

    // ── BASCULE FAVORI ──────────────────────────────────────────────────────
    // Disponibilité DÉRIVÉE DES CAPACITÉS (contrat holaf-gallery) : aucune
    // décision sur l'identité de la source. Le gating d'item du contrat
    // (`itemAllowsButton`) est appliqué item par item — `favorite` n'a aucune
    // restriction d'item, donc une sélection quelconque suffit.
    const canFavorite = buttonEnabled('favorite');
    const favoriteTargetsAllowed = hasSelection
        && targetImages.every((img) => itemAllowsButton('favorite', img));
    if (btnFavorite) {
        btnFavorite.disabled = !canFavorite || !favoriteTargetsAllowed;
        // État visuel ET sémantique : pressé si TOUS les items ciblés sont favoris.
        const allFavorite = favoriteTargetsAllowed && targetImages.every((img) => img.favorite === true);
        btnFavorite.setAttribute('aria-pressed', allFavorite ? 'true' : 'false');
        btnFavorite.classList.toggle('active', allFavorite);
    }
}

/**
 * Handles deletion of selected images, with an option for permanent deletion.
 * @param {object} viewer - The main image viewer instance.
 * @param {boolean} [permanent=false] - If true, permanently deletes files.
 * @param {object[]|null} [imagesToProcess=null] - Specific images to delete. If null, uses context-aware targets.
 * @returns {Promise<boolean>} True if the operation was successful and caused changes, otherwise false.
 */
export async function handleDeletion(viewer, permanent = false, imagesToProcess = null) {
    const imagesForDeletion = imagesToProcess || _getTargets();
    if (imagesForDeletion.length === 0) return false;
    
    const isAnyFileTrashed = imagesForDeletion.some(img => img.is_trashed);
    if (isAnyFileTrashed) {
        AIH.ask({
            title: t("iv.actionNotAllowed"),
            message: t("iv.actionNotAllowedMsg"),
            buttons: [{ text: t("iv.ok") }],
            parentElement: document.body
        });
        return false;
    }

    const pathsToDelete = imagesForDeletion.map(img => img.path_canon);
    const dialogTitle = permanent ? t("iv.confirmPermanentDeletion") : t("iv.confirmDelete");
    const dialogMessage = permanent 
        ? t("iv.confirmPermanentDeleteMsg", { count: imagesForDeletion.length })
        : t("iv.confirmDeleteMsg", { count: imagesForDeletion.length });
    const confirmButtonText = permanent ? t("iv.permanentlyDelete") : t("iv.delete");

    const confirmed = await AIH.ask({
        title: dialogTitle,
        message: dialogMessage,
        buttons: [
            { text: t("iv.cancel"), value: false, type: "cancel" },
            { text: confirmButtonText, value: true, type: "danger" }
        ],
        parentElement: document.body
    });

    if (!confirmed) return false;

    try {
        // La brique lève sur non-2xx (→ catch ci-dessous) ; tous les 2xx
        // (dont 207 multi-status) suivent le chemin de succès historique.
        const result = await GallerySource.active().deleteImages(pathsToDelete, { permanent });

        let finalMessage = result.message || t('iv.operationProcessed');
        let dialogTitle = t("iv.operationComplete");
        let showDialog = false;

        // BUGFIX: Always check for details first and build a detailed message.
        if (result.details && result.details.length > 0) {
            const errorDetails = result.details.map(d => `• <strong>${d.path.split('/').pop()}</strong>:<br>  ${d.error}`).join('<br>');
            finalMessage += `<br><br>${t('iv.errorDetails')}<br>${errorDetails}`;
            dialogTitle = t("iv.deletionError");
            showDialog = true;
        }

        // If files were successfully deleted, show a success toast.
        // If some failed, the dialog above will still show the errors.
        if (result.deleted_count > 0) {
            showToast({
                message: t('iv.movedToTrash', { count: result.deleted_count }),
                type: 'success'
            });
        } else if (!showDialog) {
            // If NO files were deleted AND there were NO errors, show the generic dialog.
            showDialog = true;
        }

        if (showDialog) {
            AIH.ask({
                title: dialogTitle,
                message: finalMessage,
                html: true,           // finalMessage contient <strong>/<br>
                maxWidth: 620,        // les détails d'erreurs ont besoin de place
                buttons: [{ text: t("iv.ok") }],
                parentElement: document.body
            });
        }

        // Refresh the UI only if at least one file was successfully deleted.
        return result.deleted_count > 0;
    } catch (error) {
        console.error("[Holaf ImageViewer] Error calling delete API:", error);
        if (error instanceof HolafFetchError && error.status >= 400) {
            // Non-2xx : même écran que l'ancienne branche else (erreurs serveur).
            AIH.ask({
                title: t("iv.serverError"),
                message: t('iv.deleteFailed', { message: _errorMessage(error) }),
                buttons: [{ text: t("iv.ok") }],
                parentElement: document.body
            });
        } else {
            AIH.ask({
                title: t("iv.apiError"),
                message: t('iv.apiErrorDeleteMsg', { message: error.message }),
                buttons: [{ text: t("iv.ok") }],
                parentElement: document.body
            });
        }
        return false;
    }
}


/**
 * Handles the "Delete" button click. Now a wrapper around handleDeletion.
 * @param {object} viewer - The main image viewer instance.
 */
export async function handleDelete(viewer) {
    const success = await handleDeletion(viewer, false);
    if (!success) return;

    // Resynchronisation complète : recharge la fenêtre 0 + total_count et
    // vide le cache de fenêtres via resetWindowCache() dans loadFilteredImages().
    imageViewerState.setState({
        selectedImages: new Set(),
        activeImage: null,
        currentNavIndex: -1
    });
    await viewer.loadFilteredImages();
}

/**
 * Handles the "Restore" action for selected images.
 * @param {object} viewer - The main image viewer instance.
 */
export async function handleRestore(viewer) {
    // CORRECTIF : Utiliser _getTargets() pour obtenir les images concernées.
    const imagesToRestore = _getTargets();
    if (imagesToRestore.length === 0) return;
    const pathsToRestore = imagesToRestore.map(img => img.path_canon);

    if (await AIH.ask({
        title: t("iv.confirmRestore"),
        message: t('iv.confirmRestoreMsg', { count: imagesToRestore.length }),
        buttons: [
            { text: t("iv.cancel"), value: false, type: "cancel" },
            { text: t("iv.restore"), value: true, type: "confirm" }
        ],
        parentElement: document.body
    })) {
        try {
            // HolafFetch lève sur non-2xx (→ catch ci-dessous) ; tous les 2xx
            // (dont 207 multi-status) suivent le chemin de succès historique.
            const result = await GallerySource.active().restoreImages(pathsToRestore);

            AIH.ask({
                title: t("iv.restoreOperation"),
                message: result.message || t('iv.restoreProcessed'),
                buttons: [{ text: t("iv.ok"), value: true }],
                parentElement: document.body
            });
            imageViewerState.setState({
                selectedImages: new Set(),
                activeImage: null,
                currentNavIndex: -1
            });
            viewer.loadFilteredImages();
        } catch (error) {
            console.error("[Holaf ImageViewer] Error calling restore API:", error);
            if (error instanceof HolafFetchError && error.status >= 400) {
                // Non-2xx : même écran que l'ancienne branche else.
                AIH.ask({
                    title: t("iv.restoreError"),
                    message: t('iv.restoreFailed', { message: _errorMessage(error) }),
                    buttons: [{ text: t("iv.ok"), value: true }],
                    parentElement: document.body
                });
            } else {
                AIH.ask({
                    title: t("iv.apiError"),
                    message: t('iv.apiErrorRestoreMsg', { message: error.message }),
                    buttons: [{ text: t("iv.ok"), value: true }],
                    parentElement: document.body
                });
            }
        }
    }
}

/**
 * Processes the next conflict in the viewer's conflict queue for metadata operations.
 * @param {object} viewer - The main image viewer instance.
 * @param {string} operation - The name of the operation ('extract' or 'inject').
 */
async function processNextConflict(viewer, operation) {
    if (!viewer.conflictQueue || viewer.conflictQueue.length === 0) {
        viewer.isProcessingConflicts = false;
        const opDisplay = operation === 'extract' ? t('iv.opExtraction') : t('iv.opInjection');
        AIH.ask({
            title: t("iv.processFinished"),
            message: t('iv.allMetadataProcessed', { op: opDisplay.toLowerCase() }),
            buttons: [{ text: t("iv.ok") }],
            parentElement: document.body
        });
        viewer.loadFilteredImages(); // Refresh the gallery
        return;
    }

    viewer.isProcessingConflicts = true;
    const conflict = viewer.conflictQueue.shift();
    const filename = conflict.path.split('/').pop();

    const choice = await AIH.ask({
        title: t('iv.conflictOn', { filename }),
        message: t('iv.conflictMsg', { filename, error: conflict.error, details: (conflict.details || []).join("\n") }),
        buttons: [
            { text: t('iv.skip'), value: 'skip', type: 'cancel' },
            { text: t('iv.cancelAll'), value: 'cancel_all' },
            { text: t('iv.overwrite'), value: 'overwrite', type: 'danger' },
        ],
        parentElement: document.body
    });

    if (choice === 'overwrite') {
        try {
            const result = await GallerySource.active().runMetadataOperation(operation, [conflict.path], { force: true });
            if (result.results?.failures?.length > 0) {
                const errorMsg = result.results?.failures[0]?.error || result.message || t('iv.unknownErrorDuringOverwrite');
                AIH.ask({ title: t('iv.errorOverwriting', { filename }), message: errorMsg, parentElement: document.body });
            }
        } catch (e) {
             if (e instanceof HolafFetchError && e.status >= 400) {
                 // Non-2xx : même boîte de dialogue que l'ancien test !response.ok.
                 const errorMsg = e.data?.results?.failures?.[0]?.error || e.data?.message || t('iv.unknownErrorDuringOverwrite');
                 AIH.ask({ title: t('iv.errorOverwriting', { filename }), message: errorMsg, parentElement: document.body });
             } else {
                 AIH.ask({ title: t('iv.apiError'), message: t('iv.overwriteFailed', { filename, message: e.message }), parentElement: document.body });
             }
        }
    } else if (choice === 'cancel_all') {
        viewer.conflictQueue = [];
    }
    await processNextConflict(viewer, operation);
}


/**
 * Clé métier d'un item pour le provider ACTIF (contrat du registre :
 * `provider.itemKey`). C'est cette clé — et non un identifiant bricolé — que
 * l'action transmet au provider : côté serveur elle vaut `srv:<server_id>`, que
 * `image_viewer_source_remote.js#favorite()` retraduit en ids numériques.
 * @param {object} provider
 * @param {object} item
 * @returns {string|null}
 */
function _favoriteKey(provider, item) {
    if (!item) return null;
    if (provider && typeof provider.itemKey === 'function') {
        const key = provider.itemKey(item);
        if (key != null) return key;
    }
    return item.path_canon != null ? item.path_canon : null;
}

/**
 * Bascule FAVORI des items ciblés (sélection multiple, ou image active en vue
 * zoom/plein écran).
 *
 * PRINCIPE (contrat holaf-gallery) : la disponibilité du bouton est dérivée des
 * CAPACITÉS de la source active (`buttonEnabled('favorite')`) et non de son
 * identité — une source qui ne déclare pas `favorite: true` (le local) n'obtient
 * rien. Le provider porte l'appel (POST groupé côté serveur, idempotent :
 * `test_media_favorite.py`).
 *
 * DÉROULÉ :
 *   1. bascule OPTIMISTE — l'item de la COLLECTION est patché en place
 *      (`patchImagesByKeys`, clé = itemKey) et l'état visuel suit tout de suite
 *      (badge de cellule + aria-pressed). AUCUN re-fetch de la galerie :
 *      l'utilisateur n'attend pas un aller-retour réseau pour voir le résultat ;
 *   2. appel du provider ;
 *   3. SUCCÈS → toast de confirmation ; ÉCHEC → REVERT des valeurs d'origine
 *      (état visuel ET collection) + toast d'erreur. Aucun état faux ne survit
 *      à un échec.
 *
 * @param {object} viewer - instance principale de la visionneuse.
 * @returns {Promise<boolean>} true si le serveur a accepté la bascule.
 */
export async function handleToggleFavorite(viewer) {
    const targets = _getTargets().filter(Boolean);
    if (targets.length === 0) return false;

    const source = GallerySource.active();
    // Capacité requise ET provider capable : sinon no-op silencieux (aucun
    // appel à une action `null`, qui lèverait un TypeError).
    if (!buttonEnabled('favorite') || typeof source.favorite !== 'function') return false;

    const keys = targets.map((img) => _favoriteKey(source, img)).filter((key) => key != null);
    if (keys.length === 0) return false;

    // Cible de la bascule : on « met en favori » si au moins un item ne l'est pas.
    const nextFavorite = !targets.every((img) => img.favorite === true);
    const previous = targets.map((img) => img.favorite === true);

    // 1. Bascule OPTIMISTE sur la collection (état visuel immédiat).
    patchImagesByKeys(imageViewerState.getState(), keys, { favorite: nextFavorite });
    _refreshFavoriteVisuals(viewer);

    try {
        await source.favorite(keys, { favorite: nextFavorite });
    } catch (error) {
        console.error("[Holaf ImageViewer] Error calling favorite API:", error);
        // 2. REVERT : on ré-applique les valeurs d'origine, item par item (la
        // cible a pu changer d'état entre-temps, ex. delta serveur).
        keys.forEach((key, index) => {
            const original = index < previous.length ? previous[index] : !nextFavorite;
            patchImagesByKeys(imageViewerState.getState(), [key], { favorite: original });
        });
        _refreshFavoriteVisuals(viewer);
        const message = (error instanceof HolafFetchError && error.data?.message)
            ? error.data.message
            : ((error && error.message) || t('iv.unknownServerError'));
        showToast({ message: t('iv.favoriteFailed', { message }), type: 'error' });
        return false;
    }

    showToast({ message: t('iv.favoriteSaved', { count: keys.length }), type: 'success' });
    return true;
}

/**
 * Ré-aligne les éléments visuels qui portent l'état favori : les cellules
 * visibles (badge, sans rechargement de vignette) puis le bouton
 * (`disabled` + `aria-pressed`, via le calcul central).
 * @param {object} viewer
 */
function _refreshFavoriteVisuals(viewer) {
    if (typeof refreshFavoriteStates === 'function') refreshFavoriteStates();
    updateActionButtonsState(viewer);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * TAGS — ÉCRITURE (P2)
 * ─────────────────────────────────────────────────────────────────────────────
 * Aucune décision sur l'IDENTITÉ de la source : la disponibilité vient de
 * `buttonEnabled('tags')` et l'appel de l'action du provider (`updateTags`, ou
 * son alias `setTags`). Le FILTRE de tags existant (cases du panneau) n'est pas
 * touché : il filtre, il ne modifie pas.
 */

/** Longueur maximale d'un tag (même borne que `_normalize_tag` côté serveur). */
const MAX_TAG_LENGTH = 50;

/**
 * Replique LOCALE de la règle serveur (`_remove_tags` puis `_add_tags`) :
 * retrait AVANT ajout, unicité INSENSIBLE À LA CASSE avec conservation de la
 * casse de la 1re occurrence. Sert à patcher l'item SANS re-fetch : la valeur
 * calculée est celle que le serveur aurait produite.
 * @param {string[]} tags tags actuels de l'item
 * @param {{add?: string[], remove?: string[]}} delta
 * @returns {string[]} nouveaux tags
 */
export function mergeTags(tags, delta) {
    const key = (value) => String(value == null ? '' : value).trim().toLowerCase();
    const add = Array.isArray(delta && delta.add) ? delta.add : [];
    const remove = Array.isArray(delta && delta.remove) ? delta.remove : [];
    const removed = new Set(remove.map(key));
    const out = [];
    const seen = new Set();
    for (const raw of (Array.isArray(tags) ? tags : [])) {
        const tag = String(raw == null ? '' : raw).trim();
        const k = key(tag);
        if (!tag || removed.has(k) || seen.has(k)) continue;
        seen.add(k);
        out.push(tag);
    }
    for (const raw of add) {
        const tag = String(raw == null ? '' : raw).trim();
        const k = key(tag);
        if (!tag || seen.has(k)) continue;
        seen.add(k);
        out.push(tag);
    }
    return out;
}

/** Clé métier d'un item pour la source active (jamais `null` si possible). */
function _tagTargetKey(provider, item) {
    if (!item) return null;
    if (provider && typeof provider.itemKey === 'function') {
        const key = provider.itemKey(item);
        if (key != null) return key;
    }
    return item.path_canon != null ? item.path_canon : null;
}

/** Action d'écriture de tags du provider (nom du contrat ou alias), ou null. */
function _tagAction(provider) {
    if (provider && typeof provider.updateTags === 'function') return provider.updateTags.bind(provider);
    if (provider && typeof provider.setTags === 'function') return provider.setTags.bind(provider);
    return null;
}

/**
 * Applique un delta de tags à la SÉLECTION (ou à l'image active en zoom/plein
 * écran) : bascule OPTIMISTE sur la collection, appel du provider, puis toast
 * ; en cas d'échec, REVERT complet (aucun état faux ne survit).
 *
 * Les items refusés par le serveur (récap `skipped`) sont REVERTÉS aussi : le
 * message du provider signale le refus (compte non propriétaire), et l'état
 * affiché reste celui du serveur.
 *
 * @param {object} viewer
 * @param {{add?: string[], remove?: string[]}} delta
 * @returns {Promise<boolean>} true si au moins un item a été mis à jour.
 */
async function _applyTagDelta(viewer, delta) {
    const targets = _getTargets().filter(Boolean);
    if (targets.length === 0) return false;

    const source = GallerySource.active();
    const apply = _tagAction(source);
    // Capacité requise ET action présente : sinon no-op silencieux (jamais
    // d'appel à `null`, qui lèverait un TypeError).
    if (!buttonEnabled('tags') || typeof apply !== 'function') return false;

    const keys = targets.map((img) => _tagTargetKey(source, img)).filter((key) => key != null);
    if (keys.length === 0) return false;
    const previous = targets.map((img) => (Array.isArray(img.tags) ? img.tags.slice() : []));

    const _patch = (tagsFor) => {
        keys.forEach((key, index) => {
            if (index < targets.length) {
                // `tagsFor` reçoit les tags d'ORIGINE de l'item (indice aligné sur
                // `targets`) : c'est ce qui rend le REVERT exact et idempotent.
                patchImagesByKeys(imageViewerState.getState(), [key], { tags: tagsFor(previous[index]) });
            }
        });
    };

    // 1. Optimiste : l'utilisateur voit le résultat sans attendre l'aller-retour.
    _patch((originalTags) => mergeTags(originalTags, delta));

    let result;
    try {
        result = await apply(keys, delta);
    } catch (error) {
        console.error("[Holaf ImageViewer] Error calling tags API:", error);
        _patch((originalTags) => originalTags); // REVERT exact (valeurs d'origine)
        const message = _errorMessage(error);
        showToast({ message: t('iv.tagFailed', { message }), type: 'error' });
        updateActionButtonsState(viewer);
        return false;
    }

    // 2. Liste EFFECTIVEMENT envoyée (le provider normalise) : on réaligne
    //    l'état local dessus — toujours sans re-fetch de liste.
    const applied = {
        add: Array.isArray(result && result.add) ? result.add : (delta.add || []),
        remove: Array.isArray(result && result.remove) ? result.remove : (delta.remove || []),
    };
    _patch((originalTags) => mergeTags(originalTags, applied));

    // 3. Items REFUSÉS par le serveur (récap `skipped`) → retour à l'état serveur.
    const skipped = Array.isArray(result && result.skipped) ? result.skipped.map(Number) : [];
    if (skipped.length > 0) {
        targets.forEach((img, index) => {
            if (index >= keys.length) return;
            const serverId = (img && img.server_id != null) ? Number(img.server_id) : null;
            if (serverId == null || !skipped.includes(serverId)) return;
            patchImagesByKeys(imageViewerState.getState(), [keys[index]], { tags: previous[index] });
        });
    }

    const updated = Number(result && result.updated) || 0;
    if (result && result.message && updated === 0) {
        // Refus TOTAL : message du provider (compréhensible, sans trace technique).
        showToast({ message: result.message, type: 'error' });
    } else {
        showToast({ message: t('iv.tagSaved', { count: updated }), type: 'success' });
        if (result && result.message) showToast({ message: result.message, type: 'info' });
    }
    updateActionButtonsState(viewer);
    return updated > 0;
}

/**
 * Gère les tags de la sélection : saisie d'un tag à AJOUTER (`AIH.prompt`, la
 * convention du pack pour une saisie de texte) ou choix d'un tag à RETIRER
 * parmi ceux des items ciblés (`AIH.ask`, un bouton par tag).
 *
 * Le tag saisi est VALIDÉ côté client (non vide, ≤ 50 caractères) avant tout
 * appel réseau ; le serveur revalide et normalise de toute façon.
 * @param {object} viewer
 * @returns {Promise<boolean>}
 */
export async function handleEditTags(viewer) {
    const targets = _getTargets().filter(Boolean);
    if (targets.length === 0) return false;
    if (!buttonEnabled('tags') || typeof _tagAction(GallerySource.active()) !== 'function') return false;

    const choice = await AIH.ask({
        title: t('iv.tagsActionTitle'),
        message: t('iv.tagsActionMsg', { count: targets.length }),
        buttons: [
            { text: t('iv.cancel'), value: null, type: 'cancel' },
            { text: t('iv.tagAdd'), value: 'add' },
            { text: t('iv.tagRemove'), value: 'remove' },
        ],
        parentElement: document.body,
    });
    if (choice !== 'add' && choice !== 'remove') return false;

    if (choice === 'add') {
        const raw = await AIH.prompt(
            t('iv.tagAdd'),
            t('iv.tagAddMsg', { count: targets.length }),
            t('iv.addTagPlaceholder'),
        );
        const tag = String(raw == null ? '' : raw).trim();
        if (!tag) return false;
        if (tag.length > MAX_TAG_LENGTH) {
            AIH.ask({
                title: t('iv.tagAdd'),
                message: t('iv.tagInvalid', { max: MAX_TAG_LENGTH }),
                buttons: [{ text: t('iv.ok') }],
                parentElement: document.body,
            });
            return false;
        }
        return _applyTagDelta(viewer, { add: [tag], remove: [] });
    }

    // RETRAIT : un bouton par tag présent sur AU MOINS un item ciblé (union,
    // unicité insensible à la casse, ordre de première apparition).
    const seen = new Set();
    const candidates = [];
    for (const img of targets) {
        for (const raw of (Array.isArray(img.tags) ? img.tags : [])) {
            const tag = String(raw == null ? '' : raw).trim();
            const key = tag.toLowerCase();
            if (!tag || seen.has(key)) continue;
            seen.add(key);
            candidates.push(tag);
        }
    }
    if (candidates.length === 0) {
        AIH.ask({
            title: t('iv.tagRemove'),
            message: t('iv.tagRemoveNone'),
            buttons: [{ text: t('iv.ok') }],
            parentElement: document.body,
        });
        return false;
    }

    const picked = await AIH.ask({
        title: t('iv.tagRemove'),
        message: t('iv.tagRemoveMsg', { count: targets.length }),
        buttons: [
            { text: t('iv.cancel'), value: null, type: 'cancel' },
            // Le libellé du bouton est posé en `textContent` par la boîte de
            // dialogue : un nom de tag venu du serveur ne peut pas y injecter
            // de HTML.
            ...candidates.map((tag) => ({ text: tag, value: tag })),
        ],
        parentElement: document.body,
    });
    if (picked == null) return false;
    return _applyTagDelta(viewer, { add: [], remove: [String(picked)] });
}

/**
 * Handles the "Extract Metadata" action. Extracts embedded metadata from PNGs to sidecar files.
 * @param {object} viewer - The main image viewer instance.
 */
export async function handleExtractMetadata(viewer) {
    if (viewer.isProcessingConflicts) {
        AIH.ask({ title: t("iv.processBusy"), message: t("iv.processBusyMsg"), parentElement: document.body });
        return;
    }

    // CORRECTIF : Utiliser _getTargets() pour obtenir les images concernées.
    const targetImages = _getTargets();
    const pngImages = targetImages.filter(img => img.format.toLowerCase() === 'png');

    if (pngImages.length === 0) {
        AIH.ask({
            title: t("iv.invalidSelection"),
            message: t("iv.extractPngOnlyMsg"),
            buttons: [{ text: t("iv.ok") }],
            parentElement: document.body
        });
        return;
    }

    const pathsToProcess = pngImages.map(img => img.path_canon);

    try {
        // La brique lève sur non-2xx → catch ci-dessous (même boîte de dialogue
        // « API error », avec le message du corps JSON s'il existe).
        const result = await GallerySource.active().extractMetadata(pathsToProcess);

        viewer.conflictQueue = result.results?.conflicts || [];
        viewer.isProcessingConflicts = false;

        const successes = result.results?.successes || [];
        const failures = result.results?.failures || [];
        
        if (failures.length > 0) {
            const failureMessage = failures.map(f => `- ${f.path.split('/').pop()}: ${f.error}`).join('\n');
            AIH.ask({
                title: t("iv.extractionErrors"),
                message: t('iv.extractionFailedMsg', { list: failureMessage }),
                buttons: [{ text: t("iv.ok") }], parentElement: document.body
            });
        }
        
        if (viewer.conflictQueue.length > 0) {
            processNextConflict(viewer, 'extract');
        } else {
            if (successes.length > 0 && failures.length === 0) {
                 AIH.ask({
                    title: t("iv.extractionComplete"),
                    message: t('iv.extractionCompleteMsg', { count: successes.length }),
                    buttons: [{ text: t("iv.ok") }], parentElement: document.body
                });
            }
            viewer.loadFilteredImages();
        }
    } catch (error) {
        console.error("[Holaf ImageViewer] Error calling extract API:", error);
        const message = (error instanceof HolafFetchError && error.data?.message) ? error.data.message : error.message;
        AIH.ask({
            title: t("iv.apiError"),
            message: t('iv.apiErrorExtractMsg', { message }),
            buttons: [{ text: t("iv.ok") }], parentElement: document.body
        });
    }
}

/**
 * Handles the "Inject Metadata" action. Injects sidecar metadata into PNG files.
 * @param {object} viewer - The main image viewer instance.
 */
export async function handleInjectMetadata(viewer) {
    if (viewer.isProcessingConflicts) {
        AIH.ask({ title: t("iv.processBusy"), message: t("iv.processBusyMsg"), parentElement: document.body });
        return;
    }

    // CORRECTIF : Utiliser _getTargets() pour obtenir les images concernées.
    const targetImages = _getTargets();
    const pngImages = targetImages.filter(img => img.format.toLowerCase() === 'png');

    if (pngImages.length === 0) {
        AIH.ask({
            title: t("iv.invalidSelection"),
            message: t("iv.injectPngOnlyMsg"),
            buttons: [{ text: t("iv.ok") }], parentElement: document.body
        });
        return;
    }
    
    const pathsToProcess = pngImages.map(img => img.path_canon);

    try {
        // La brique lève sur non-2xx → catch ci-dessous (même boîte de dialogue
        // « API error », avec le message du corps JSON s'il existe).
        const result = await GallerySource.active().injectMetadata(pathsToProcess);

        viewer.conflictQueue = result.results?.conflicts || [];
        viewer.isProcessingConflicts = false;

        const successes = result.results?.successes || [];
        const failures = result.results?.failures || [];

        if (failures.length > 0) {
            const failureMessage = failures.map(f => `- ${f.path.split('/').pop()}: ${f.error}`).join('\n');
            AIH.ask({
                title: t("iv.injectionErrors"),
                message: t('iv.injectionFailedMsg', { list: failureMessage }),
                buttons: [{ text: t("iv.ok") }], parentElement: document.body
            });
        }
        
        if (viewer.conflictQueue.length > 0) {
            processNextConflict(viewer, 'inject');
        } else {
            if (successes.length > 0 && failures.length === 0) {
                 AIH.ask({
                    title: t("iv.injectionComplete"),
                    message: t('iv.injectionCompleteMsg', { count: successes.length }),
                    buttons: [{ text: t("iv.ok") }], parentElement: document.body
                });
            }
            viewer.loadFilteredImages();
        }

    } catch (error) {
        console.error("[Holaf ImageViewer] Error calling inject API:", error);
        const message = (error instanceof HolafFetchError && error.data?.message) ? error.data.message : error.message;
        AIH.ask({
            title: t("iv.apiError"),
            message: t('iv.apiErrorInjectMsg', { message }),
            buttons: [{ text: t("iv.ok") }], parentElement: document.body
        });
    }
}

/**
 * Shows the export options dialog.
 * @param {object} viewer - The main image viewer instance.
 * @param {object[]} imagesToExport - The array of image objects to export.
 */
function _showExportOptionsDialog(viewer, imagesToExport) {
    dialogState.openCount++; // Block main viewer keyboard shortcuts

    const overlay = document.createElement('div');
    overlay.id = 'holaf-viewer-export-dialog-overlay';
    
    const imageCount = imagesToExport.length;
    const savedSettings = viewer.settings;
    
    // --- MODIFICATION: Format Filter Logic ---
    // PARITÉ STRICTE avec le backend (holaf_image_viewer_backend/logic.py :
    // VIDEO_FORMATS / AUDIO_FORMATS). Un type absent d'ici serait pris pour une
    // IMAGE et se verrait proposer PNG/JPG/WEBP/TIFF alors que la route d'export
    // le transcode (repli mp4 / wav). Verrouillé par
    // tests/test_export_audio_formats.py::test_ui_media_type_lists_match_backend.
    const EXPORT_VIDEO_FORMATS = ['MP4', 'WEBM', 'MKV', 'AVI', 'MOV', 'M4V'];
    const EXPORT_AUDIO_FORMATS = ['WAV', 'MP3', 'OGG', 'FLAC', 'AAC', 'M4A'];
    const hasVideo = imagesToExport.some(img => EXPORT_VIDEO_FORMATS.includes(img.format));
    const hasAudio = imagesToExport.some(img => EXPORT_AUDIO_FORMATS.includes(img.format));
    const hasImage = imagesToExport.some(img => !EXPORT_VIDEO_FORMATS.includes(img.format)
        && !EXPORT_AUDIO_FORMATS.includes(img.format));
    
    // Determine default based on content type
    let defaultFormat = savedSettings.export_format;
    if (hasVideo && !['mp4', 'gif'].includes(defaultFormat)) {
        defaultFormat = 'mp4';
    } else if (hasAudio && !['wav', 'mp3'].includes(defaultFormat)) {
        defaultFormat = 'wav';
    } else if (!hasVideo && !hasAudio && hasImage && ['mp4', 'gif', 'wav', 'mp3'].includes(defaultFormat)) {
        defaultFormat = 'png';
    }

    let formatOptionsHTML = '';
    
    if (hasImage) {
        formatOptionsHTML += `
            <label><input type="radio" name="export-format" value="png" ${defaultFormat === 'png' ? 'checked' : ''}> PNG</label>
            <label><input type="radio" name="export-format" value="jpg" ${defaultFormat === 'jpg' ? 'checked' : ''}> JPG</label>
            <label><input type="radio" name="export-format" value="webp" ${defaultFormat === 'webp' ? 'checked' : ''}> WEBP</label>
            <label><input type="radio" name="export-format" value="tiff" ${defaultFormat === 'tiff' ? 'checked' : ''}> TIFF</label>
        `;
    }
    
    if (hasVideo) {
        formatOptionsHTML += `
            <label><input type="radio" name="export-format" value="mp4" ${defaultFormat === 'mp4' ? 'checked' : ''}> MP4</label>
            <label><input type="radio" name="export-format" value="gif" ${defaultFormat === 'gif' ? 'checked' : ''}> GIF</label>
        `;
    }

    if (hasAudio) {
        formatOptionsHTML += `
            <label><input type="radio" name="export-format" value="wav" ${defaultFormat === 'wav' ? 'checked' : ''}> WAV</label>
            <label><input type="radio" name="export-format" value="mp3" ${defaultFormat === 'mp3' ? 'checked' : ''}> MP3</label>
        `;
    }
    // ------------------------------------------

    overlay.innerHTML = `
        <div id="holaf-viewer-export-dialog">
            <div class="holaf-viewer-export-header">
                ${t('iv.exportingItems', { count: imageCount })}
            </div>
            <div class="holaf-viewer-export-content">
                <div class="holaf-viewer-export-option-group">
                    <label>${t('iv.format')}</label>
                    <div class="holaf-export-choices">
                        ${formatOptionsHTML}
                    </div>
                </div>

                <!-- === QUALITY / COMPRESSION OPTIONS === -->
                <div id="holaf-export-quality-group" class="holaf-viewer-export-option-group">
                    <label>${t('iv.qualityCompression')}</label>
                    <div style="display: flex; flex-direction: column; gap: 8px;">
                        <!-- JPG / WEBP Quality (les deux formats AVEC PERTE) -->
                        <div id="holaf-export-jpg-quality-row" style="display: none; align-items: center; gap: 8px;">
                            <label style="min-width: 90px;">${t('iv.lossyQuality')}</label>
                            <input type="range" id="holaf-export-jpg-quality" min="1" max="100" value="95" style="flex:1;">
                            <span id="holaf-export-jpg-quality-val" style="min-width: 32px; text-align: right;">95</span>
                        </div>
                        <!-- MP4 CRF -->
                        <div id="holaf-export-mp4-crf-row" style="display: none; align-items: center; gap: 8px; flex-wrap: wrap;">
                            <label style="min-width: 90px;">${t('iv.mp4Quality')}</label>
                            <input type="range" id="holaf-export-mp4-crf" min="0" max="51" value="23" style="flex:1; min-width: 80px;">
                            <span id="holaf-export-mp4-crf-val" style="min-width: 32px; text-align: right;">23</span>
                            <select id="holaf-export-mp4-codec" style="width: 90px;" title="${t('iv.videoCodec')}">
                                <option value="libx264" selected>H.264</option>
                                <option value="libx265">H.265</option>
                                <option value="libsvtav1">AV1</option>
                            </select>
                            <select id="holaf-export-mp4-preset" style="width: 100px;" title="${t('iv.encodingPreset')}">
                                <option value="ultrafast">Ultrafast</option>
                                <option value="superfast">Superfast</option>
                                <option value="veryfast">Veryfast</option>
                                <option value="faster">Faster</option>
                                <option value="fast" selected>Fast</option>
                                <option value="medium">Medium</option>
                                <option value="slow">Slow</option>
                            </select>
                        </div>
                        <!-- GIF FPS -->
                        <div id="holaf-export-gif-fps-row" style="display: none; align-items: center; gap: 8px;">
                            <label style="min-width: 90px;">${t('iv.gifFps')}</label>
                            <input type="range" id="holaf-export-gif-fps" min="1" max="30" value="15" style="flex:1;">
                            <span id="holaf-export-gif-fps-val" style="min-width: 32px; text-align: right;">15</span>
                        </div>
                        <!-- WAV/MP3 Info -->
                        <div id="holaf-export-audio-info-row" style="display: none;">
                            <span style="opacity: 0.6; font-size: 0.85em;">${t('iv.audioCopiedOrTranscoded')}</span>
                        </div>
                        <!-- MP3 Bitrate -->
                        <div id="holaf-export-mp3-bitrate-row" style="display: none; align-items: center; gap: 8px;">
                            <label style="min-width: 90px;">${t('iv.mp3Bitrate')}</label>
                            <input type="range" id="holaf-export-mp3-bitrate" min="64" max="320" value="192" step="32" style="flex:1;">
                            <span id="holaf-export-mp3-bitrate-val" style="min-width: 48px; text-align: right;">192kbps</span>
                        </div>
                        <!-- WAV Audio Info -->
                        <div id="holaf-export-wav-info-row" style="display: none;">
                            <span style="opacity: 0.6; font-size: 0.85em;">${t('iv.losslessAudio')}</span>
                        </div>
                        <!-- PNG/TIFF Info -->
                        <div id="holaf-export-png-info-row" style="display: none;">
                            <span style="opacity: 0.6; font-size: 0.85em;">${t('iv.losslessFormat')}</span>
                        </div>
                    </div>
                </div>

                <div class="holaf-viewer-export-option-group">
                    <label>${t('iv.metadata')}</label>
                    <div style="display: flex; flex-direction: column; gap: 10px;">
                        <label>
                            <input type="checkbox" id="holaf-export-include-meta" name="include-meta" ${savedSettings.export_include_meta ? 'checked' : ''}>
                            ${t('iv.includePromptWorkflow')}
                        </label>
                        <div id="holaf-export-meta-method-group" style="padding-left: 20px; display: flex; flex-direction: column; gap: 8px;">
                            <label><input type="radio" name="meta-method" value="embed" ${savedSettings.export_meta_method === 'embed' ? 'checked' : ''}> ${t('iv.embedInFile')}</label>
                            <label><input type="radio" name="meta-method" value="sidecar" ${savedSettings.export_meta_method === 'sidecar' ? 'checked' : ''}> ${t('iv.saveSidecar')}</label>
                        </div>
                    </div>
                </div>
            </div>
            <div class="holaf-viewer-export-footer">
                <button id="holaf-export-cancel-btn" class="comfy-button secondary">${t('iv.cancel')}</button>
                <button id="holaf-export-start-btn" class="comfy-button">${t('iv.addToExportQueue')}</button>
            </div>
        </div>
    `;

    viewer.panelElements.panelEl.appendChild(overlay);

    const includeMetaCheckbox = overlay.querySelector('#holaf-export-include-meta');
    const metaMethodGroup = overlay.querySelector('#holaf-export-meta-method-group');
    const toggleMetaMethod = () => {
        const isEnabled = includeMetaCheckbox.checked;
        metaMethodGroup.style.opacity = isEnabled ? '1' : '0.5';
        metaMethodGroup.style.pointerEvents = isEnabled ? 'auto' : 'none';
        setupKeyboardNavigation();
    };
    includeMetaCheckbox.addEventListener('change', toggleMetaMethod);

    // --- QUALITY / COMPRESSION DYNAMIC VISIBILITY ---
    const qualityGroup = overlay.querySelector('#holaf-export-quality-group');
    const jpgRow = overlay.querySelector('#holaf-export-jpg-quality-row');
    const mp4Row = overlay.querySelector('#holaf-export-mp4-crf-row');
    const gifRow = overlay.querySelector('#holaf-export-gif-fps-row');
    const wavInfoRow = overlay.querySelector('#holaf-export-wav-info-row');
    const mp3BitrateRow = overlay.querySelector('#holaf-export-mp3-bitrate-row');
    const pngInfoRow = overlay.querySelector('#holaf-export-png-info-row');
    const jpgSlider = overlay.querySelector('#holaf-export-jpg-quality');
    const jpgVal = overlay.querySelector('#holaf-export-jpg-quality-val');
    const crfSlider = overlay.querySelector('#holaf-export-mp4-crf');
    const crfVal = overlay.querySelector('#holaf-export-mp4-crf-val');
    const gifFpsSlider = overlay.querySelector('#holaf-export-gif-fps');
    const gifFpsVal = overlay.querySelector('#holaf-export-gif-fps-val');
    const mp3BitrateSlider = overlay.querySelector('#holaf-export-mp3-bitrate');
    const mp3BitrateVal = overlay.querySelector('#holaf-export-mp3-bitrate-val');

    jpgSlider.addEventListener('input', () => { jpgVal.textContent = jpgSlider.value; });
    crfSlider.addEventListener('input', () => { crfVal.textContent = crfSlider.value; });
    gifFpsSlider.addEventListener('input', () => { gifFpsVal.textContent = gifFpsSlider.value; });
    mp3BitrateSlider.addEventListener('input', () => { mp3BitrateVal.textContent = mp3BitrateSlider.value + 'kbps'; });

    const updateQualityVisibility = () => {
        const fmt = overlay.querySelector('input[name="export-format"]:checked')?.value || defaultFormat;
        // WEBP est AVEC PERTE, comme JPG : le même curseur de qualité sert aux deux
        // (clé `jpg_quality` du payload — nom historique partagé).
        jpgRow.style.display = (fmt === 'jpg' || fmt === 'webp') ? 'flex' : 'none';
        mp4Row.style.display = (fmt === 'mp4') ? 'flex' : 'none';
        gifRow.style.display = (fmt === 'gif') ? 'flex' : 'none';
        mp3BitrateRow.style.display = (fmt === 'mp3') ? 'flex' : 'none';
        wavInfoRow.style.display = (fmt === 'wav') ? 'block' : 'none';
        pngInfoRow.style.display = (fmt === 'png' || fmt === 'tiff') ? 'block' : 'none';
    };
    overlay.querySelectorAll('input[name="export-format"]').forEach(r => r.addEventListener('change', updateQualityVisibility));
    updateQualityVisibility();
    // ------------------------------------------

    // --- START: Keyboard Navigation Logic (v2 - 2D Aware) ---
    let focusableElements = [];
    let elementGrid = []; // A 2D array representing the layout
    let currentFocusCoords = { row: -1, col: -1 };

    const setupKeyboardNavigation = () => {
        const query = 'input[name="export-format"], #holaf-export-include-meta, input[name="meta-method"], #holaf-export-cancel-btn, #holaf-export-start-btn';
        const allElements = [...overlay.querySelectorAll(query)].filter(el => {
            // Filter out disabled elements
            const parentGroup = el.closest('#holaf-export-meta-method-group');
            return !(parentGroup && parentGroup.style.pointerEvents === 'none');
        });

        // The element we want to apply style/focus to is the label or the button itself.
        focusableElements = allElements.map(el => el.tagName === 'BUTTON' ? el : el.parentElement);

        // Group elements by row
        elementGrid = [];
        if (focusableElements.length > 0) {
            let currentRow = [];
            let lastY = focusableElements[0].getBoundingClientRect().top;
            focusableElements.forEach(el => {
                const elY = el.getBoundingClientRect().top;
                if (Math.abs(elY - lastY) > 10) { // Threshold for a new row
                    elementGrid.push(currentRow);
                    currentRow = [];
                }
                currentRow.push(el);
                lastY = elY;
            });
            elementGrid.push(currentRow); // Add the last row
        }

        // If the current focus is now invalid, reset it
        if (currentFocusCoords.row >= elementGrid.length || 
            (elementGrid[currentFocusCoords.row] && currentFocusCoords.col >= elementGrid[currentFocusCoords.row].length)) {
             const lastRow = elementGrid.length - 1;
             const lastCol = elementGrid[lastRow].length - 1;
             updateFocus(lastRow, lastCol);
        }
    };
    
    const updateFocus = (newRow, newCol) => {
        // Remove focus from old element
        if (currentFocusCoords.row > -1 && elementGrid[currentFocusCoords.row]?.[currentFocusCoords.col]) {
            elementGrid[currentFocusCoords.row][currentFocusCoords.col].classList.remove('holaf-dialog-item-focused');
        }
        
        // Clamp new coordinates and set focus
        const clampedRow = Math.max(0, Math.min(newRow, elementGrid.length - 1));
        const clampedCol = Math.max(0, Math.min(newCol, elementGrid[clampedRow].length - 1));
        
        const newFocusedEl = elementGrid[clampedRow][clampedCol];
        newFocusedEl.classList.add('holaf-dialog-item-focused');
        newFocusedEl.focus();
        currentFocusCoords = { row: clampedRow, col: clampedCol };
    };

    const handleKeyDown = (e) => {
        e.preventDefault();
        e.stopPropagation();

        const { row, col } = currentFocusCoords;

        switch(e.key) {
            case 'ArrowUp':
                if (row > 0) {
                    const currentElRect = elementGrid[row][col].getBoundingClientRect();
                    const prevRow = elementGrid[row - 1];
                    // Find the element in the previous row that's closest horizontally
                    let closestCol = 0;
                    let minDx = Infinity;
                    prevRow.forEach((el, index) => {
                        const dx = Math.abs(el.getBoundingClientRect().left - currentElRect.left);
                        if (dx < minDx) {
                            minDx = dx;
                            closestCol = index;
                        }
                    });
                    updateFocus(row - 1, closestCol);
                }
                break;
            case 'ArrowDown':
                if (row < elementGrid.length - 1) {
                    const currentElRect = elementGrid[row][col].getBoundingClientRect();
                    const nextRow = elementGrid[row + 1];
                    let closestCol = 0;
                    let minDx = Infinity;
                    nextRow.forEach((el, index) => {
                        const dx = Math.abs(el.getBoundingClientRect().left - currentElRect.left);
                        if (dx < minDx) {
                            minDx = dx;
                            closestCol = index;
                        }
                    });
                    updateFocus(row + 1, closestCol);
                }
                break;
            case 'ArrowRight':
                if (col < elementGrid[row].length - 1) {
                    updateFocus(row, col + 1);
                }
                break;
            case 'ArrowLeft':
                if (col > 0) {
                    updateFocus(row, col - 1);
                }
                break;
            case ' ':
            case 'Enter': {
                const focusedEl = elementGrid[row][col];
                if (focusedEl) {
                    (focusedEl.querySelector('input') || focusedEl).click();
                }
                break;
            }
            case 'Escape':
                cleanupAndClose();
                break;
        }
    };

    const cleanupAndClose = () => {
        document.removeEventListener('keydown', handleKeyDown, true);
        dialogState.openCount--;
        if(overlay) overlay.remove();
    };

    document.addEventListener('keydown', handleKeyDown, true);

    overlay.querySelector('#holaf-export-cancel-btn').addEventListener('click', cleanupAndClose);

    overlay.querySelector('#holaf-export-start-btn').addEventListener('click', async () => {
        // FIX: Capture form values BEFORE removing overlay to avoid null references on error
        const formatEl = overlay.querySelector('input[name="export-format"]:checked');
        const format = formatEl ? formatEl.value : 'png'; // Fallback
        const includeMeta = overlay.querySelector('#holaf-export-include-meta').checked;
        const metaMethod = includeMeta ? overlay.querySelector('input[name="meta-method"]:checked').value : null;

        // --- READ QUALITY / COMPRESSION SETTINGS ---
        const exportOptions = {};
        if (format === 'jpg' || format === 'webp') {
            // Les deux formats AVEC PERTE partagent le curseur de qualité.
            exportOptions.jpg_quality = parseInt(overlay.querySelector('#holaf-export-jpg-quality').value);
        } else if (format === 'mp4') {
            exportOptions.crf = parseInt(overlay.querySelector('#holaf-export-mp4-crf').value);
            exportOptions.preset = overlay.querySelector('#holaf-export-mp4-preset').value;
            exportOptions.codec = overlay.querySelector('#holaf-export-mp4-codec').value;
        } else if (format === 'gif') {
            exportOptions.gif_fps = parseInt(overlay.querySelector('#holaf-export-gif-fps').value);
        } else if (format === 'mp3') {
            exportOptions.mp3_bitrate = parseInt(overlay.querySelector('#holaf-export-mp3-bitrate').value);
        }

        // Important: cleanup removes overlay from DOM, so all DOM reads must be done above
        cleanupAndClose();

        const toastId = `export-${Date.now()}`;
        
        if (!imageViewerState.getState().status.isExporting) {
            showToast({
                id: toastId, message: t('iv.preparingExport', { count: imageCount }),
                type: 'info', duration: 0, progress: 'manual'
            });
            imageViewerState.setState({ exporting: { activeToastId: toastId } });
        }
        
        viewer.saveSettings({
            export_format: format,
            export_include_meta: includeMeta,
            export_meta_method: metaMethod
        });
        
        const payload = {
            paths_canon: imagesToExport.map(img => img.path_canon),
            export_format: format,
            include_meta: includeMeta,
            meta_method: metaMethod,
            export_options: exportOptions
        };
        
        try {
            // La brique lève sur non-2xx (→ catch : mêmes toasts d'échec) ;
            // on ne teste plus que le statut métier de la réponse.
            // FIX(vague 11) : timeout: 0 — la préparation peut être LONGUE
            // (transcodes ffmpeg vidéo/audio, batchs nombreux, tout est traité
            // AVANT la réponse). L'ancien fetch n'avait aucun timeout : le
            // défaut 30 s de la brique coupait les exports longs.
            const result = await GallerySource.active().prepareExport(payload);

            if (result.status !== 'ok') {
                throw new Error(result.message || t('iv.failedToPrepareExport'));
            }
            
            if (result.errors && result.errors.length > 0) {
                 const errorMessage = t('iv.someFilesNotPrepared', { list: result.errors.map(e => `- ${e.path.split('/').pop()}: ${e.error}`).join('<br>') });
                 showToast({ message: errorMessage, type: 'error', duration: 0, html: true });
            }

            // FIX(vague 11) : la route export-chunk sert TOUS les fichiers
            // (manifest.json inclus) en application/octet-stream. En mode JSON
            // la brique refuse ce content-type (throw « réponse non-JSON »)
            // AVANT d'avoir lu un corps pourtant valide → tout export échouait
            // ici. On repasse en raw:true + .json() explicite, à l'identique de
            // l'ancien fetch ; la brique lève toujours sur réseau/timeout, et le
            // test .ok ajoute la détection d'erreur HTTP (que l'ancien code
            // avalait en « noNewFiles »).
            const manifestResponse = await GallerySource.active().fetchExportChunk({
                exportId: result.export_id,
                filePath: 'manifest.json',
                chunkIndex: 0,
                chunkSize: 1000000,
            });
            if (!manifestResponse.ok) {
                throw new Error(`HTTP error ${manifestResponse.status} (manifest)`);
            }
            const manifest = await manifestResponse.json();

            if (manifest && manifest.length > 0) {
                const newFiles = manifest.map(file => ({ ...file, export_id: result.export_id }));
                
                const oldState = imageViewerState.getState();
                const newQueue = [...oldState.exporting.queue, ...newFiles];
                const newTotalFiles = oldState.exporting.stats.totalFiles + newFiles.length;
                imageViewerState.setState({ exporting: { queue: newQueue, stats: { ...oldState.exporting.stats, totalFiles: newTotalFiles }}});

                const activeToastId = imageViewerState.getState().exporting.activeToastId;
                if (activeToastId) {
                    updateToast(activeToastId, {
                        message: t('iv.addedToQueue', { count: newFiles.length }),
                        type: 'info'
                    });
                }
                
                if (!imageViewerState.getState().status.isExporting) {
                    imageViewerState.setState({ status: { isExporting: true }});
                    viewer.updateStatusBar();
                    viewer.processExportDownloadQueue();
                } else {
                    viewer.updateStatusBar();
                }
            } else {
                 const activeToastId = imageViewerState.getState().exporting.activeToastId;
                 if (activeToastId) {
                     updateToast(activeToastId, {
                        message: t('iv.noNewFiles'),
                        type: 'info', progress: 100
                     });
                     setTimeout(() => hideToast(activeToastId), 5000);
                 }
                 if (!imageViewerState.getState().status.isExporting) viewer.updateStatusBar();
            }
        } catch (error) {
            console.error('[Holaf ImageViewer] Export preparation failed:', error);
            // Non-2xx : même message que l'ancien throw (result.message,
            // sinon libellé i18n) ; autres erreurs : message brut.
            const message = (error instanceof HolafFetchError && error.status >= 400)
                ? (error.data?.message || t('iv.failedToPrepareExport'))
                : error.message;
            const activeToastId = imageViewerState.getState().exporting.activeToastId;
            if (activeToastId) {
                updateToast(activeToastId, {
                    message: t('iv.exportFailedStrong', { message }),
                    type: 'error', progress: 100, html: true
                });
            } else {
                showToast({ message: t('iv.exportFailed', { message }), type: 'error', duration: 0 });
            }
        }
    });

    toggleMetaMethod();
    setupKeyboardNavigation();
    const lastRow = elementGrid.length - 1;
    const lastCol = elementGrid.length > 0 ? elementGrid[lastRow].length - 1 : 0;
    updateFocus(lastRow, lastCol);
    // --- END: Keyboard Navigation Logic (v2) ---
}

/**
 * Handles the "Export" action, checking for unsaved changes first.
 * @param {object} viewer - The main image viewer instance.
 */
export async function handleExport(viewer) {
    const imagesToExport = _getTargets();
    if (imagesToExport.length === 0) return;

    const editor = viewer.editor;

    // Check if the currently edited image (if any) is part of the export batch and has unsaved changes.
    const activeImageHasUnsavedChanges = editor &&
                                         editor.hasUnsavedChanges() &&
                                         editor.activeImage &&
                                         imagesToExport.some(img => img.path_canon === editor.activeImage.path_canon);

    if (activeImageHasUnsavedChanges) {
        const choice = await AIH.ask({
            title: t("iv.unsavedChangesTitle"),
            message: t("iv.unsavedChangesMsg"),
            buttons: [
                { text: t("iv.cancel"), value: "cancel", type: "cancel" },
                { text: t("iv.exportWithoutSaving"), value: "export_without_saving" },
                { text: t("iv.saveAndExport"), value: "save_and_export", type: "confirm" }
            ],
            parentElement: viewer.panelElements.panelEl
        });

        switch (choice) {
            case "save_and_export":
                await editor.save(); // Await the save operation
                _showExportOptionsDialog(viewer, imagesToExport);
                break;
            case "export_without_saving":
                _showExportOptionsDialog(viewer, imagesToExport);
                break;
            case "cancel":
            default:
                return; // Do nothing
        }
    } else {
        // No unsaved changes, or the unsaved image is not part of the export batch.
        _showExportOptionsDialog(viewer, imagesToExport);
    }
}
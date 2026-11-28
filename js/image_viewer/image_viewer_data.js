/*
 * Copyright (C) 2025 Holaf
 * Holaf Utilities - Image Viewer data core (SHIM).
 *
 * Le cœur « données » (tableau creux + cache de fenêtres PAGE_SIZE-alignées +
 * réconciliation incrémentale) est désormais la brique VENDUE
 * js/vendor/holaf/holaf-collection.js (HolafCollection). Ce fichier n'est plus
 * qu'un ADAPTATEUR : il conserve À L'IDENTIQUE l'API publique historique
 * (PAGE_SIZE + les fonctions ci-dessous) pour ne toucher à AUCUN call-site
 * (holaf_image_viewer.js, image_viewer_gallery.js, image_viewer_navigation.js).
 *
 * La brique est générique : ici on la configure VIA LA SOURCE ACTIVE
 * (GallerySource, image_viewer_source.js) — au chargement la source est 'local'
 * (valeurs historiques inchangées) puis rebindSourceCollection() réaligne la
 * collection ET PAGE_SIZE sur la source basculée :
 *   - pageSize : pageSize de la source active (local 500, serveur 200)
 *   - mode     : 'window' (accès aléatoire par fenêtres)
 *   - getId    : item.path_canon (clé métier)
 *   - sortKey  : item.mtime (tri DESC pour l'insertion en tête)
 *
 * NOTE IMPORTANTE : les fonctions historiques reçoivent `state` (l'état de la
 * galerie, `{ images, totalCount }`) et mutent `state.images` PAR RÉFÉRENCE.
 * On ré-ancre donc la brique sur ce tableau à chaque appel via bindState() :
 * les mutations restent visibles côté hôte, et le cache de fenêtres partagé
 * (singleton) est préservé entre les appels, exactement comme avant.
 *
 * RÈGLE : ce fichier ne doit PAS contenir de logique de données propre — toute
 * correction se fait dans holaf-lib puis se re-vend via `scripts/holaf`.
 */

import { GallerySource } from './image_viewer_source.js';

// La source active fournit la configuration de la collection (pageSize, mode,
// clé métier, clé de tri). Au chargement : la source est 'local' → valeurs
// historiques (pageSize 500, mode 'window', getId = path_canon).
const source = GallerySource.active();

// `let` + liaison ESM live : rebindSourceCollection() met à jour PAGE_SIZE lors
// d'une bascule de source (local 500 ↔ serveur 200). Les importateurs
// (holaf_image_viewer.js, image_viewer_gallery.js) voient donc la valeur de la
// source ACTIVE, alignée sur le pageSize de la collection recréée.
export let PAGE_SIZE = source.pageSize;

// Collection courante, ancrée sur le provider ACTIF au moment de l'import.
// `let` (et non `const`) : rebindSourceCollection() la recrée lors d'une
// bascule de source (étape 2) — c'est le seul point de recréation.
let collection = source.createCollection();

/**
 * Ré-ancre la collection sur la source ACTIVE du registre (GallerySource).
 * À appeler APRÈS GallerySource.setActive(id) et après le vidage du cache de
 * l'ancienne collection (resetWindowCache). Appelé par applySourceSwitch lors
 * d'une bascule de source (étape 2 : local ↔ serveur).
 * La fenêtre change de taille selon la source (local 500, serveur 200) : on
 * aligne PAGE_SIZE (liaison ESM live) sur le pageSize du nouveau provider pour
 * que les lecteurs (fetchWindow → limit, calculs de fenêtre) restent cohérents.
 * @returns {object} la nouvelle collection.
 */
export function rebindSourceCollection() {
    const next = GallerySource.active();
    collection = next.createCollection();
    PAGE_SIZE = next.pageSize;
    return collection;
}

// Ré-ancre la brique sur l'état de l'hôte (tableau images par référence).
function _bind(state) {
    collection.bindState(state);
    return collection;
}

export function getWindowStart(index) {
    return collection.windowStart(index);
}

export function isWindowLoaded(start) { return collection.isWindowLoaded(start); }
export function isWindowLoading(start) { return collection.isWindowLoading(start); }
export function getLoadingPromise(start) { return collection.getLoadingPromise(start); }

export function registerLoading(start, controller, promise) {
    collection.registerLoading(start, controller, promise);
}
export function unregisterLoading(start) {
    collection.unregisterLoading(start);
}

export function setWindowLoaded(state, start, images) {
    _bind(state).setWindow(start, images);
}

export function resetWindowCache() {
    collection.resetWindowCache();
}

export function getImageAt(state, index) {
    return _bind(state).at(index);
}

export function getMissingWindowStarts(startIndex, endIndex) {
    return collection.missingStarts(startIndex, endIndex);
}

export function forEachLoadedImage(state, cb) {
    _bind(state).forEachLoaded(cb);
}

export function insertImagesAtTop(state, newImages) {
    return _bind(state).insertTop(newImages);
}

export function removeImagesByPaths(state, paths) {
    return _bind(state).removeByIds(paths);
}

/**
 * Clé métier de l'item pour la source ACTIVE (`provider.itemKey`, contrat du
 * registre : `path_canon` en local, `srv:<id>` côté serveur). Repli local sur
 * `path_canon` si le provider n'expose pas `itemKey`.
 * @param {object} item
 * @returns {string|null}
 */
function _keyOf(item) {
    if (!item) return null;
    const provider = GallerySource.active();
    const key = (provider && typeof provider.itemKey === 'function') ? provider.itemKey(item) : null;
    return key != null ? key : (item.path_canon != null ? item.path_canon : null);
}

/**
 * Item résolu de la collection par clé métier (ou `null`).
 * S'appuie sur la brique (tableau creux + `at()`), jamais sur un `find()` du
 * tableau de l'hôte : les trous (fenêtres non chargées) restent des trous.
 * @param {object} state - état de la galerie `{ images, totalCount }`.
 * @param {string} key
 * @returns {object|null}
 */
export function findImageByKey(state, key) {
    if (key == null) return null;
    const coll = _bind(state);
    for (let i = 0; i < coll.length; i++) {
        const item = coll.at(i);
        if (item === undefined) continue;
        if (_keyOf(item) === key) return item;
    }
    return null;
}

/**
 * Patche EN PLACE les items de la collection dont la clé métier est dans
 * `keys` (mutation d'objet : aucune reconstruction de collection, aucun
 * re-fetch, et les Sets de l'hôte (`selectedImages`, `activeImage`) qui portent
 * la MÊME référence voient la mise à jour).
 * Un seul parcours pour tout le lot.
 * @param {object} state - état de la galerie `{ images, totalCount }`.
 * @param {string[]} keys - clés métier des items à patcher.
 * @param {object} patch - champs à fusionner (ex. `{ favorite: true }`).
 * @returns {number} nombre d'items effectivement patchés.
 */
export function patchImagesByKeys(state, keys, patch) {
    const wanted = new Set(keys || []);
    if (wanted.size === 0 || !patch) return 0;
    const coll = _bind(state);
    let updated = 0;
    for (let i = 0; i < coll.length && wanted.size > 0; i++) {
        const item = coll.at(i);
        if (item === undefined) continue;
        const key = _keyOf(item);
        if (key == null || !wanted.has(key)) continue;
        Object.assign(item, patch);
        wanted.delete(key);
        updated++;
    }
    return updated;
}

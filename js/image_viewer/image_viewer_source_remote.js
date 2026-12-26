/*
 * Copyright (C) 2026 Holaf
 * Holaf Utilities — Image Viewer SOURCE « remote » (ÉTAPE 2)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RÔLE
 * ─────────────────────────────────────────────────────────────────────────────
 * Provider de la source « serveur AIH » : affiche dans la galerie du pack les
 * médias du serveur web AI-Helper (GET /api/media/*), au lieu du dossier output
 * local. Il respecte À L'IDENTIQUE le contrat d'interface documenté en tête de
 * image_viewer_source.js (mêmes champs/méthodes que le provider 'local'), afin
 * que TOUS les modules hôtes (holaf_image_viewer.js, image_viewer_data/
 * gallery/navigation/infopane/actions.js) fonctionnent sans branchement.
 *
 * Périmètre ÉTAPES 2 + 4 + 5 + 6 : DONNÉES + VIGNETTES (étape 2 : liste
 * paginée, options de filtres, normalisation d'item, URL/chargement de
 * vignette), PLEIN ÉCRAN + MÉTADONNÉES (étape 4 : resolveMediaUrl pour les
 * IMAGES, resolveInfo pour le panneau d'infos), FILTRES SERVEUR (étape 5 :
 * buildMediaListQuery exhaustif + fetchFilterOptions dossiers/tags avec
 * comptes, lus depuis state.ui.remote_*) et AUTO-RAFRAÎCHISSEMENT (étape 6 :
 * fetchDelta = lecture de la TÊTE de page 1 + diff contre un curseur, pour
 * insérer les nouveaux médias SANS recharger la liste — cf. ci-dessous).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * DELTA DU POLL SERVEUR (étape 6)
 * ─────────────────────────────────────────────────────────────────────────────
 * Le serveur n'a PAS d'endpoint « last-update-time » (contrairement au local) :
 * le poll serveur relit donc la TÊTE de la page 1 (mêmes filtres et même tri
 * que la vue courante, borné à REMOTE_POLL_LIMIT items) puis compare les ids
 * reçus au curseur fourni par l'hôte (`cursor.ids` = premiers ids de la
 * collection locale, `cursor.total` = total local).
 *
 *   - NOUVEAUX médias (tri « created_at_desc », le défaut) : les k items qui
 *     précèdent le premier id CONNU sont neufs → `images: head.slice(0, k)`.
 *     La cohérence est EXIGÉE : hausse du total === k (sinon des suppressions
 *     se sont glissées dans le lot → `resync_reason`).
 *   - SUPPRESSION HORS-BANDE : impossible de savoir QUELS ids ont disparu (le
 *     total baisse, la page n'en dit pas plus) → `resync_reason: 'removed'`.
 *     C'est l'hôte qui diffère la resynchronisation complète tant qu'elle
 *     perturberait (sélection, visionneuse, scroll, action en cours).
 *   - Cas ambigus (trop de nouveaux pour la tête lue `overflow`, tête connue
 *     disparue `top-missing`, tri non-descendant `sort`, local vide `no-cursor`)
 *     → `resync_reason` également.
 * Un `resync_reason` non nul est un ORDRE de resynchroniser ; `images` est
 * alors vide. Sinon `images` est le delta à insérer en tête tel quel.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CANAL SERVEUR
 * ─────────────────────────────────────────────────────────────────────────────
 * Toutes les requêtes passent par js/aih_fetch_bridge.js (remoteGet/remotePost)
 * qui résout serverUrl + apiKey (localStorage 'AIH_config' / window.AIH) et
 * injecte le Bearer à chaque appel. Un `<img src>` ne peut PAS porter le Bearer :
 * les vignettes passent donc par remoteGet(..., {raw:true}) + blob (stratégie
 * 'blob' de la brique HolafThumbCache, qui gère déjà 202 → pending et >=400 →
 * erreur typée err.status).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * MAPPING D'ITEM (local → serveur)
 * ─────────────────────────────────────────────────────────────────────────────
 * Le serveur renvoie des items `_media_json` (id, path, filename, subfolder,
 * size, created_at, kind, favorite, tags, status, trashed, has_prompt,
 * has_workflow). On les NORMALISE vers le schéma d'item local attendu par
 * l'hôte, en gardant `path_canon` comme clé métier universelle :
 *
 *   | item local (clé)    | item serveur (source)                       |
 *   |---------------------|---------------------------------------------|
 *   | path_canon          | "srv:<id>" (clé synthétique stable)         |
 *   | (nouveau) server_id | <id>                                        |
 *   | filename            | filename                                    |
 *   | subfolder           | subfolder                                   |
 *   | format              | extension de filename → MAJUSCULES           |
 *   | mtime               | Date.parse(created_at) / 1000               |
 *   | size_bytes          | size                                        |
 *   | is_trashed          | trashed                                     |
 *   | has_edit_file       | has_edits (sidecar « .edt » hérité)         |
 *   | has_edits           | has_edits (édition « .edt » côté serveur)   |
 *   | has_edition         | has_edition (version éditée miniPaint)      |
 *   | has_project         | has_project (projet à calques miniPaint)    |
 *   | thumb_rev           | thumb_rev (révision de vignette, 0 si nul)  |
 *   | kind                | kind (image|video|audio)                     |
 *   | favorite            | favorite                                     |
 *   | tags                | tags (liste de chaînes)                      |
 *   | has_prompt / _workflow | has_prompt / has_workflow                 |
 *   | width/height        | null (absents de la liste — dispo /metadata) |
 *   | duration_ms/codec   | null (absents de la liste — dispo /metadata) |
 *   | created_at          | created_at                                   |
 *   | server_status       | status (complete|trashed)                    |
 *
 * `path_canon = "srv:<id>"` permet à TOUT le code existant (getId, sélection,
 * dataset, lightbox, infopane, delta) de continuer de fonctionner : la clé est
 * juste une chaîne opaque. `format` MAJUSCULE est nécessaire aux tests
 * VIDEO_FORMATS / AUDIO_FORMATS de image_viewer_gallery.js.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ENREGISTREMENT (garde-fou cohérent avec l'étape 1)
 * ─────────────────────────────────────────────────────────────────────────────
 * Le provider n'est enregistré QUE si le serveur est configuré (serverUrl +
 * une clé UTILISABLE : un texte de masquage est blanchi par le bridge et n'est
 * jamais considéré comme une clé). Au chargement de ce module,
 * `ensureRemoteSourceRegistered()` tente l'enregistrement ; le module de switch
 * (image_viewer_source_switch.js → getRemoteStatus) le rappelle paresseusement
 * pour rattraper une config enregistrée APRÈS le démarrage de ComfyUI, sans
 * redémarrer. Sans config, le provider reste absent du registre : le garde-fou
 * de l'étape 1 refuse alors la bascule avec `reason: 'not-configured'` (clé
 * absente) ou 'masked-key' (clé = texte de masquage). Conséquence : l'option
 * « Serveur » ne s'active qu'avec une config complète et valide.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * PLEIN ÉCRAN (étape 4)
 * ─────────────────────────────────────────────────────────────────────────────
 * resolveMediaUrl(image, {signal}) implémente la résolution du média PLEIN
 * ÉCRAN. Pour une IMAGE, il télécharge le BINAIRE via le bridge
 * (remoteGet(..., {raw:true, signal})) — un `<img src>` ne peut pas porter le
 * Bearer, donc on récupère un blob puis on renvoie un objectURL `{ url, revoke }`.
 * L'hôte (image_viewer_navigation.js) appelle revoke() à chaque changement
 * d'image et à la fermeture de la visionneuse.
 *
 *   Endpoint choisi : /download (binaire ORIGINAL) et NON la grande vignette ;
 *   /preview (version ÉDITÉE, priorité éditée > .edt > original) dès que
 *   l'item porte une édition — cf. « ÉDITION EN LIGNE » ci-dessous. La
 *   vignette serveur est plafonnée à 512 px (inadaptée au plein écran) ; le
 *   mode LOCAL charge déjà l'original via /holaf/images/full, donc la parité de
 *   fidélité est conservée. Conséquence : pour une très grande image le blob +
 *   objectURL restent en mémoire jusqu'à la révocation (faite au
 *   changement/fermeture), et le téléchargement est annulable via signal.
 *
 *   Pour un média VIDÉO/AUDIO : lecture DÉSACTIVÉE en phase 1 (décision
 *   validée : vignette seulement). resolveMediaUrl REFUSE alors AVANT tout
 *   fetch (aucun binaire complet téléchargé) ; l'hôte affiche la vignette + un
 *   message. capability `mediaPlayback:false` porte cette règle.
 *
 * PANNEAU D'INFOS (étape 4)
 * ─────────────────────────────────────────────────────────────────────────────
 * resolveInfo(image, {signal}) appelle GET /api/media/<id>/metadata et NORMALISE
 * la réponse vers le MÊME schéma que la source locale ({prompt, prompt_source,
 * workflow, workflow_source, width, height, ratio}) afin que
 * image_viewer_infopane.js (buildFields/buildBlocks) fonctionne SANS branchement.
 * Spécificité serveur : `workflow` est une CHAÎNE JSON (`workflow_json`) →
 * mapRemoteMetadata la PARSE en objet (le bouton « Load workflow » l'exige) ;
 * une chaîne corrompue devient `{error:'Corrupt workflow JSON'}` (parité locale).
 * duration/duration_ms/codec sont transmis pour affichage si présents.
 *
 * CE QUI N'EST PAS ENCORE SUPPORTÉ (documenté, fail-fast ou no-op explicite)
 * ─────────────────────────────────────────────────────────────────────────────
 *   - fetchLastUpdateTime  → null  (pas de « last-update-time » serveur : le
 *                                   poll passe par fetchDelta/tête de page 1) ;
 *   - fetchThumbnailStats  → null  (pas de stats/priorisation côté serveur) ;
 *   - reportViewerActivity → no-op (pas de heartbeat serveur) ;
 *   - loadEdits            → null  (les edits « .edt » sont rendus CÔTÉ
 *                                   SERVEUR : /preview les sert déjà) ;
 *   - prioritizeThumbnails → no-op (pas de priorisation serveur) ;
 *   - extract/inject/export → null (non supportés) ;
 *   - emptyTrashcan        → null  (route existante mais SANS point d'entrée UI
 *                                   naturel en mode serveur : cf. le bloc
 *                                   « Vidage de la corbeille » plus bas).
 *   - filtres serveur (kind, dossiers OU, tags OU, favoris, dates, q nom de
 *     fichier, tri) = étape 5, IMPLÉMENTÉS ; formats/prompt/workflow search
 *     n'existent pas côté serveur et ne sont jamais émis.
 *
 * ÉCRITURES (P2) — la source n'est plus en lecture seule :
 * ─────────────────────────────────────────────────────────────────────────────
 *   - deleteImages(paths,{permanent}) → corbeille (POST /api/media/delete) ou
 *                                       purge (POST /api/media/purge) ;
 *   - restoreImages(paths)            → POST /api/media/restore ;
 *   - updateTags(paths,{add,remove})  → POST /api/media/tags (alias setTags) ;
 *   - favorite(paths,{favorite})      → POST /api/media/favorite (existant).
 * Toutes passent par les CAPACITÉS (trash/restore/tags) : l'UI ne connaît pas
 * l'identité de la source. Après une écriture qui change l'APPARTENANCE de la
 * collection, le provider note `resync_reason:'removed'` pour la prochaine
 * lecture Delta (cf. _noteCollectionChanged) — motif EXISTANT de l'étape 6.
 * `favorite` et `download` SONT supportés par le serveur et implémentés
 * (capabilities favorite/serverDownload = true).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ÉDITION EN LIGNE (PHASE 4) — la version éditée miniPaint du serveur
 * ─────────────────────────────────────────────────────────────────────────────
 * La galerie web AI-Helper sait déjà attacher un FICHIER édité à un média
 * existant (l'original n'est jamais écrasé). Le provider expose donc la même
 * capacité (`capabilities.edit = true` ET `capabilities.remoteEdition = true`,
 * qui dit à l'outil externe que l'écriture passe par l'API DISTANTE et non par
 * les routes locales /holaf/images/*) :
 *
 *   - resolveMediaUrl (IMAGE) : sert /api/media/<id>/preview — qui applique la
 *     PRIORITÉ serveur éditée > « .edt » > original — dès que l'item porte
 *     `has_edition` ou `has_edits`, avec repli HONNÊTE sur /download quand la
 *     route d'aperçu ne peut rien rendre (202 render_pending, 503
 *     render_failed/edition_unavailable, 404) ; sinon /download (inchangé) ;
 *   - saveEdition(path, {blob, ext, project}) : PUT /api/media/<id>/edition
 *     (multipart `data` + `ext` + `project`, Bearer du pack) → le média à jour
 *     (`has_edits`, `has_edition`, `has_project`, `thumb_rev`) ;
 *   - resetEdition(path) : DELETE /api/media/<id>/edition → l'original
 *     redevient la source ;
 *   - resolveEditionProject(path) : GET /api/media/<id>/project (JSON du projet
 *     à calques, `no-store`) → la réouverture repart des CALQUES ; `null` si
 *     aucun projet (404/503) afin de retomber sur l'image.
 *
 * La vignette porte le cache-buster du serveur : `?v=<thumb_rev>` (dès que
 * `thumb_rev` > 0), comme l'URL `thumb` de `_media_json`. Après une écriture,
 * l'appelant applique le retour (`thumb_rev` renvoyé) → la vignette ET la vue
 * sont rechargées sans attendre un re-poll.
 */

import { HolafThumbCache } from '../vendor/holaf/holaf-thumbcache.js';
import { HolafCollection } from '../vendor/holaf/holaf-collection.js';
// UNION FERMÉE des tris = contrat `holaf-gallery` (brique VENDUE) : le provider
// serveur N'A PAS sa propre liste, il publie celle du contrat.
import { SORT_OPTIONS } from '../vendor/holaf/holaf-gallery.js';
import { remoteGet, remotePost, remoteDelete, remoteRequest, getRemoteConfig, HolafFetchError } from '../aih_fetch_bridge.js';
import { GallerySource } from './image_viewer_source.js';
import { imageViewerState, REMOTE_FILTER_UI_KEYS } from './image_viewer_state.js';

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINTS & PARAMÈTRES DE LA SOURCE SERVEUR
// ─────────────────────────────────────────────────────────────────────────────
export const REMOTE_SOURCE_ID = 'remote';
export const REMOTE_ENDPOINTS = Object.freeze({
    list: 'media',
    folders: 'media/folders',
    tags: 'media/tags',
    favorite: 'media/favorite',
    download: (id) => `media/${id}/download`,
    thumbnail: (id) => `media/${id}/thumbnail`,
    metadata: (id) => `media/${id}/metadata`,
    // ── ÉDITION (PHASE 4) ───────────────────────────────────────────────
    // Mêmes routes que la galerie web (backend/routes/media.py) : `/preview`
    // sert la version ÉDITÉE (priorité éditée > .edt > original, jamais
    // l'original édité en place), `project` le projet à calques miniPaint,
    // `edition` l'écriture (PUT multipart) et la réinitialisation (DELETE).
    preview: (id) => `media/${id}/preview`,
    project: (id) => `media/${id}/project`,
    edition: (id) => `media/${id}/edition`,
    // ── ÉCRITURES (P2) ──────────────────────────────────────────────────
    // Mêmes routes que celles déjà servies par AI-Helper (backend/routes/
    // media.py) : `media/tags` est ici le POST GROUPÉ `{ids, add, remove}`
    // (le GET de la même URL liste les tags — les deux méthodes coexistent),
    // `media/delete` la corbeille groupée `{ids}`, `media/restore` la
    // restauration groupée `{ids}`, `media/purge` la purge DÉFINITIVE `{ids}`.
    tagsBulk: 'media/tags',
    deleteBulk: 'media/delete',
    restoreBulk: 'media/restore',
    purgeBulk: 'media/purge',
});

// Le serveur borne la pagination à 200 (route GET /api/media) → mode 'window'.
export const REMOTE_PAGE_SIZE = 200;

// Items lus à chaque tick du poll serveur (tête de page 1). Même ordre de
// grandeur que la galerie web (GALLERY_POLL_LIMIT = 30) : assez pour couvrir
// plusieurs ajouts d'un coup (node « AIH save media », rafale de génération) et
// pour retrouver la tête connue ; au-delà, la comparaison est ambiguë →
// resynchronisation DIFFÉRÉE par l'hôte (resync_reason 'overflow'). Requête
// minuscule (~30 items JSON) toutes les 10 s : négligeable devant les vignettes.
export const REMOTE_POLL_LIMIT = 30;
// Tailles de vignette autorisées côté serveur (snap vers le HAUT côté pack :
// la taille d'affichage du pack va de 80 à 300 px, cf. image_viewer_ui.js).
export const REMOTE_THUMB_SIZES = Object.freeze([128, 256, 512]);

// Valeurs de filtre proposées par l'UI serveur (étape 5). Ce sont des listes de
// VALEURS ; les libellés traduits vivent dans js/aih_strings.js (l'UI les
// mappe). `sort` par défaut = 'created_at_desc' (≡ tri historique, non émis).
// REMOTE_SORT_VALUES est la capacité `sortOptions` du provider : c'est
// directement l'UNION FERMÉE du contrat `holaf-gallery` (brique VENDUE), plus
// une copie locale — une seule liste fait foi, donc aucune dérive possible
// entre le provider serveur et le contrat.
export const REMOTE_KIND_VALUES = Object.freeze(['image', 'video', 'audio']);
export const REMOTE_SORT_VALUES = SORT_OPTIONS;
const REMOTE_THUMB_DEFAULT_SIZE = 150; // taille d'affichage par défaut du pack
const REMOTE_THUMB_CACHE_CAPACITY = 1000;
const REMOTE_THUMB_TIMEOUT_MS = 30000;
const REMOTE_THUMB_RETRY = Object.freeze({ max: 2, delayMs: 3000 });
const REMOTE_THUMB_CONCURRENCY = 6;

// Cache LOCAL des APERÇUS VIDÉO (blob → objectURL) de la source serveur.
//
// La galerie LOCALE n'a pas besoin de cache pour l'aperçu au survol : son URL
// (`/holaf/images/full?...mtime=`) est same-origin et le NAVIGATEUR la cache.
// La source serveur, elle, exige un Bearer (impossible sur un `<video src>`),
// donc l'aperçu passe par un blob téléchargé via le bridge : sans cache, chaque
// survol re-téléchargerait le média. Ce cache LRU borné (nombre d'entrées ET
// budget d'octets) sert exactement ce mécanisme : un second survol du même
// média réutilise l'objectURL au lieu de re-télécharger. Il est vidé à la
// bascule de source (pour ne pas garder en mémoire des blobs inutiles).
// Les entrées plus grosses que le budget NE sont PAS cachées (l'objectURL est
// alors révoqué par l'hôte à la fin du survol).
const REMOTE_PREVIEW_CACHE_MAX_ITEMS = 8;
const REMOTE_PREVIEW_CACHE_MAX_BYTES = 48 * 1024 * 1024;

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS PURS (exportés pour les tests)
// ─────────────────────────────────────────────────────────────────────────────

/** Extension de `filename` (sans point), '' si absente. */
export function extOfFilename(filename) {
    const name = String(filename || '');
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot === name.length - 1) return '';
    return name.slice(dot + 1);
}

/** created_at (ISO-8601) → secondes epoch (0 si illisible). */
export function mtimeFromCreatedAt(createdAt) {
    const ms = Date.parse(String(createdAt || ''));
    return Number.isFinite(ms) ? ms / 1000 : 0;
}

/**
 * Taille de vignette serveur : snap vers le HAUT dans {128,256,512}.
 *  80→128, 129→256, 257→512, 300→512 ; 0/absent→256 ; >512→512.
 * (Règle de la galerie web ; le serveur, lui, snappe à la plus PROCHE.)
 */
export function snapThumbSize(size) {
    const n = Number(size);
    if (!Number.isFinite(n) || n <= 0) return 256;
    for (const allowed of REMOTE_THUMB_SIZES) {
        if (n <= allowed) return allowed;
    }
    return REMOTE_THUMB_SIZES[REMOTE_THUMB_SIZES.length - 1];
}

/** "srv:<id>" → <id> (entier, ou null si non exploitable). */
export function serverIdFromPath(pathCanon) {
    const m = /^srv:(\d+)$/.exec(String(pathCanon || ''));
    return m ? Number(m[1]) : null;
}

/**
 * Clés métier (`path_canon` = "srv:<id>") → **ids NUMÉRIQUES** du serveur, sans
 * doublon et dans l'ordre reçu. Les routes groupées du serveur n'acceptent QUE
 * des entiers (`_parse_bulk_ids` ignore silencieusement le reste) : envoyer un
 * `path_canon` produirait un `{skipped: [...]}` incompréhensible, donc une clé
 * non convertible est ÉCARTÉE ici, jamais transmise.
 * @param {string|string[]} paths une clé ou une liste de clés métier.
 * @returns {number[]}
 */
export function serverIdsOf(paths) {
    const list = Array.isArray(paths) ? paths : [paths];
    const out = [];
    const seen = new Set();
    for (const path of list) {
        const id = serverIdFromPath(path);
        if (id == null || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

/**
 * Message d'erreur COMPRÉHENSIBLE pour un refus d'écriture serveur : le
 * garde-fou propriétaire (`_media_owner_guard`) répond 403 sur les routes
 * unitaires et IGNORE silencieusement (liste `skipped`) sur les routes
 * groupées — sans ce message, l'utilisateur verrait « 0 média traité » sans
 * explication. Aucune trace technique n'est exposée.
 * @param {number} done nombre d'items réellement traités
 * @param {number} skipped nombre d'items ignorés/refusés par le serveur
 * @param {string} refusedKey clé i18n du cas « tout refusé »
 * @param {string} partialKey clé i18n du cas « partiel »
 * @returns {string} "" quand il n'y a rien à signaler
 */
function _writeMessage(done, skipped, refusedKey, partialKey) {
    if (skipped > 0 && done > 0) return t(partialKey, { count: done, skipped });
    if (skipped > 0 && done === 0) return t(refusedKey, { count: skipped });
    return '';
}

/** Borne de longueur d'un tag : même que `_normalize_tag` côté serveur. */
const MAX_TAG_LENGTH = 50;

/**
 * Normalise une liste de tags AVANT l'envoi : chaînes rognées, vides écartées,
 * dédoublonnage INSENSIBLE À LA CASSE (la casse de la 1re occurrence est
 * conservée) — même règle que `_parse_tag_list` côté serveur, qui refuse sinon
 * l'appel en 400. Un tag de plus de 50 caractères est également écarté (l'UI
 * valide déjà la saisie, ceci est le garde-fou du provider).
 * @param {string|string[]|null} value
 * @returns {string[]}
 */
function _tagList(value) {
    const list = Array.isArray(value) ? value : (value == null ? [] : [value]);
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        const tag = String(raw == null ? '' : raw).trim();
        if (!tag || tag.length > MAX_TAG_LENGTH) continue;
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}

// Formats vidéo/audio reconnus (mêmes listes que image_viewer_navigation.js).
// Sert à décider si resolveMediaUrl peut télécharger le binaire (IMAGE) ou
// refuser (VIDÉO/AUDIO : lecture désactivée en phase 1).
const REMOTE_VIDEO_FORMATS = ['MP4', 'WEBM', 'MKV', 'AVI', 'MOV', 'M4V'];
const REMOTE_AUDIO_FORMATS = ['WAV', 'MP3', 'OGG', 'FLAC', 'AAC', 'M4A'];

/**
 * L'item est-il une IMAGE (donc affichable en plein écran) ? On se fie d'abord
 * à `kind` (fourni par le serveur), sinon au format MAJUSCULE.
 * @param {object} image
 * @returns {boolean}
 */
export function isPlayableImage(image) {
    if (!image) return false;
    if (image.kind) return image.kind === 'image';
    const fmt = String(image.format || '').toUpperCase();
    return !REMOTE_VIDEO_FORMATS.includes(fmt) && !REMOTE_AUDIO_FORMATS.includes(fmt);
}

/**
 * Racine de nom de fichier envoyée dans le multipart de l'édition : le nom
 * d'origine sans extension, sans composant de chemin (le serveur ne garde que
 * l'extension, mais un nom propre évite tout nom de fichier douteux).
 * @param {string} filename
 * @returns {string}
 */
function _editionStem(filename) {
    const base = String(filename || '').replace(/^.*[\\/]/, '');
    const stem = base.replace(/\.[A-Za-z0-9]+$/, '');
    return stem || 'image';
}

/** Extension normalisée avec son point ('' si vide). */
function _dotExt(ext) {
    const e = String(ext || '').trim();
    if (!e) return '';
    return e.startsWith('.') ? e : `.${e}`;
}

/**
 * Helper i18n local (même convention que image_viewer_actions.js) : la clé
 * brute est rendue telle quelle si le dictionnaire n'est pas chargé (Node,
 * tests unitaires) — jamais une exception.
 * @param {string} key
 * @param {object} [params]
 * @returns {string}
 */
const t = (key, params) => {
    const I = (typeof window !== 'undefined') && window.AIH && window.AIH.I18n;
    return I && typeof I.t === 'function' ? I.t(key, params) : key;
};

/**
 * Résynchronisation DIFFÉRÉE demandée par une ÉCRITURE (P2).
 *
 * Après une suppression/restauration, le provider ne peut PAS déduire quels
 * ids ont disparu d'une collection paginée : le motif `resync_reason`
 * ('removed', cf. fetchDelta) est le SEUL canal prévu par l'hôte pour exiger
 * une resynchronisation complète. On le réutilise donc tel quel :
 *   - une écriture qui change l'APPARTENANCE (`deleteImages`, `restoreImages`,
 *     purge) note 'removed' ;
 *   - `fetchDelta` le CONSOMME (une seule fois) et le remonte à l'hôte, qui
 *     décide quand resynchroniser sans perturber (sélection, scroll, vue) ;
 *   - toute lecture de PAGE (`fetchPage`) le remet à zéro : une fenêtre relue
 *     EST la resynchronisation (elle repopule la collection).
 * `null` = aucune écriture en attente (état d'avant P2).
 */
let _pendingResyncReason = null;

/** Note qu'une écriture a changé l'appartenance de la collection. */
function _noteCollectionChanged(reason = 'removed') { _pendingResyncReason = reason; }

/** Consomme la raison en attente (au plus une fois). */
function _takePendingResyncReason() {
    const reason = _pendingResyncReason;
    _pendingResyncReason = null;
    return reason;
}

/** Efface la raison en attente (une lecture de page resynchronise). */
function _clearPendingResyncReason() { _pendingResyncReason = null; }

/** Erreur d'annulation (AbortError), sans dépendre de DOMException. */
function _abortError() {
    try { return new DOMException('aborted', 'AbortError'); }
    catch (e) { const err = new Error('aborted'); err.name = 'AbortError'; return err; }
}

/**
 * Erreur typée de chargement du média, porteuse du statut HTTP (lue par l'hôte
 * pour choisir le message : 401/403 → jeton, 404 → introuvable, sinon générique).
 */
function _mediaError(status) {
    if (status === 401 || status === 403) return new HolafFetchError('jeton invalide ou expiré', { status });
    if (status === 404) return new HolafFetchError('média introuvable', { status });
    return new HolafFetchError('échec du chargement du média', { status });
}

/**
 * Normalise les métadonnées serveur (/api/media/<id>/metadata) vers le schéma
 * attendu par image_viewer_infopane.js (parité avec /holaf/images/metadata).
 * `workflow` (chaîne JSON côté serveur) est PARSÉ en objet ; une chaîne
 * corrompue devient `{error:'Corrupt workflow JSON'}` (parité locale).
 * Exporté pour les tests.
 * @param {object} data réponse JSON de /metadata
 * @returns {object}
 */
export function mapRemoteMetadata(data) {
    const d = data || {};
    let workflow = null;
    const raw = d.workflow;
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (s) {
            try { workflow = JSON.parse(s); }
            catch (e) { workflow = { error: 'Corrupt workflow JSON' }; }
        }
    } else if (raw && typeof raw === 'object') {
        workflow = raw;
    }
    return {
        prompt: d.prompt || '',
        prompt_source: '',   // le serveur n'expose pas la provenance du prompt
        workflow,
        workflow_source: '', // ni celle du workflow
        width: (d.width != null) ? d.width : null,
        height: (d.height != null) ? d.height : null,
        ratio: (d.ratio != null && d.ratio !== '') ? String(d.ratio) : null,
        duration: (d.duration != null) ? d.duration : null,
        duration_ms: (d.duration_ms != null) ? d.duration_ms : null,
        codec: d.codec || null,
    };
}

/**
 * Normalise un item `_media_json` serveur vers le schéma d'item local.
 * Cf. TABLEAU DE MAPPING en tête de fichier.
 * @param {object} raw
 * @returns {object}
 */
export function normalizeItem(raw) {
    const src = raw || {};
    const id = src.id;
    const filename = src.filename || '';
    return {
        path_canon: `srv:${id}`,
        server_id: id,
        filename,
        subfolder: src.subfolder || '',
        format: extOfFilename(filename).toUpperCase(),
        mtime: mtimeFromCreatedAt(src.created_at),
        size_bytes: Number(src.size) || 0,
        is_trashed: !!src.trashed,
        // ÉDITION : le serveur expose l'état RÉEL de l'édition. `has_edit_file`
        // est le miroir local du sidecar « .edt » (has_edits) : la pastille
        // « édition » de la grille (has_edit_file || has_edition) s'allume donc
        // pour les DEUX formes d'édition, comme en local.
        has_edit_file: !!src.has_edits,
        has_edits: !!src.has_edits,
        has_edition: !!src.has_edition,
        has_project: !!src.has_project,
        thumb_rev: Number(src.thumb_rev) > 0 ? Number(src.thumb_rev) : 0,
        kind: src.kind || '',
        favorite: !!src.favorite,
        tags: Array.isArray(src.tags) ? src.tags : [],
        has_prompt: !!src.has_prompt,
        has_workflow: !!src.has_workflow,
        width: null,
        height: null,
        duration_ms: null,
        codec: null,
        created_at: src.created_at || '',
        server_status: src.status || '',
    };
}

/**
 * Filtres EFFECTIFS de la source serveur : l'état persisté (state.ui.remote_*)
 * puis l'appel explicite qui prime clé par clé. Même fusion que fetchPage et
 * fetchDelta (une seule définition → aucune divergence possible).
 * @param {object|null} [filters]
 * @returns {object}
 */
export function mergeRemoteFilters(filters) {
    return { ...readRemoteFilters(), ...(filters || {}) };
}

/**
 * Tri effectif de la vue serveur, même priorité que `buildMediaListQuery` :
 * remote_sort → sort générique → 'created_at_desc' (défaut serveur).
 * @param {object|null} [filters] déjà fusionnés (cf. mergeRemoteFilters)
 * @returns {string}
 */
export function effectiveRemoteSort(filters) {
    const f = filters || {};
    if (Object.prototype.hasOwnProperty.call(f, 'remote_sort')) {
        const s = String(f.remote_sort || '');
        return s || 'created_at_desc';
    }
    if (f.sort != null && f.sort !== '') return String(f.sort);
    return 'created_at_desc';
}

/**
 * Lit les filtres de la source SERVEUR depuis `state.ui` (clés remote_*).
 * Ne recopie que les clés réellement PRÉSENTES : sur un état non initialisé
 * (aucune clé remote_*) il renvoie `{}`, laissant `buildMediaListQuery`
 * retomber sur les clés génériques/locales fournies par l'appelant.
 * @param {object} [stateOverride] instantané d'état (tests), sinon l'état réel.
 * @returns {object}
 */
export function readRemoteFilters(stateOverride) {
    let ui;
    if (stateOverride && stateOverride.ui) {
        ui = stateOverride.ui;
    } else {
        try { ui = imageViewerState.getState().ui || {}; } catch (e) { ui = {}; }
    }
    const out = {};
    for (const key of REMOTE_FILTER_UI_KEYS) {
        if (Object.prototype.hasOwnProperty.call(ui, key)) out[key] = ui[key];
    }
    return out;
}

/**
 * Mappe un objet de filtres vers les paramètres de GET /api/media.
 *
 * PRIORITÉ : les clés DÉDIÉES de la source serveur (remote_*) sont
 * autoritatives quand elles sont présentes ; sinon on retombe sur les clés
 * génériques puis sur les clés de l'hôte local (compat ascendante : les appels
 * directs/tests peuvent fournir folder_filters, tags_filter, filename_search…).
 *
 * Les filtres NON supportés par le serveur (formats, prompt/workflow search,
 * bool_filters, locked_folders) ne sont JAMAIS émis.
 * @param {object|null} filters
 * @returns {URLSearchParams}
 */
export function buildMediaListQuery(filters) {
    const f = filters || {};
    const has = (key) => Object.prototype.hasOwnProperty.call(f, key);
    const params = new URLSearchParams();

    // Statut (corbeille) : remote_status prioritaire, sinon générique.
    let status = (has('remote_status') && f.remote_status !== '')
        ? String(f.remote_status)
        : ((f.status != null && f.status !== '') ? String(f.status) : null);

    // TYPE (kind) : remote_kind prioritaire. 'all'/'' = pas de filtre.
    const rawKind = has('remote_kind') ? f.remote_kind : f.kind;
    const kind = (typeof rawKind === 'string') ? rawKind.trim().toLowerCase() : '';
    if (kind && kind !== 'all') params.append('kind', kind);

    // DOSSIERS (OU) : remote_subfolders prioritaire. 'root' → '' (racine) ;
    // 'trashcan' → bascule le statut sur 'trashed' (entrée Corbeille).
    const folders = has('remote_subfolders') ? f.remote_subfolders
        : (Array.isArray(f.subfolders) ? f.subfolders
            : (Array.isArray(f.folder_filters) ? f.folder_filters : null));
    if (Array.isArray(folders)) {
        for (const folder of folders) {
            if (folder === 'trashcan') { status = status || 'trashed'; continue; }
            params.append('subfolders', (folder === 'root') ? '' : String(folder));
        }
    } else if (typeof f.subfolder === 'string' && f.subfolder !== '') {
        params.append('subfolder', f.subfolder === 'root' ? '' : f.subfolder);
    }

    // TAGS (OU) : remote_tags prioritaire.
    const tags = has('remote_tags') ? f.remote_tags
        : (Array.isArray(f.tags) ? f.tags : (Array.isArray(f.tags_filter) ? f.tags_filter : null));
    if (Array.isArray(tags)) for (const tag of tags) params.append('tags', String(tag));

    // RECHERCHE (nom de fichier uniquement côté serveur).
    const q = has('remote_q') ? f.remote_q
        : ((f.filename_search != null) ? f.filename_search : f.q);
    if (q) params.append('q', String(q));

    // DATES (created_at).
    const from = has('remote_from') ? f.remote_from
        : ((f.startDate != null && f.startDate !== '') ? f.startDate : f.from);
    if (from) params.append('from', String(from));
    const to = has('remote_to') ? f.remote_to
        : ((f.endDate != null && f.endDate !== '') ? f.endDate : f.to);
    if (to) params.append('to', String(to));

    // FAVORIS : la clé dédiée est un booléen (true → ?favorite=1) ; à défaut
    // on honore le tri-état générique favorite (true/1 → 1, false/0 → 0).
    if (has('remote_favorite')) {
        if (f.remote_favorite === true || f.remote_favorite === 1 || f.remote_favorite === '1') {
            params.append('favorite', '1');
        }
    } else if (f.favorite === true || f.favorite === 1 || f.favorite === '1') {
        params.append('favorite', '1');
    } else if (f.favorite === false || f.favorite === 0 || f.favorite === '0') {
        params.append('favorite', '0');
    }

    if (status) params.append('status', String(status));

    // TRI : le défaut serveur ('created_at_desc') n'est PAS émis (URL minimale).
    const sort = has('remote_sort') ? f.remote_sort : f.sort;
    if (sort && sort !== 'created_at_desc') params.append('sort', String(sort));

    return params;
}

// ─────────────────────────────────────────────────────────────────────────────
// PROVIDER
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Télécharge le binaire ORIGINAL d'un média via le bridge (Bearer) et renvoie
 * le Blob. Gère l'annulation (signal → AbortError) et les erreurs typées.
 * Partagé par resolveMediaUrl (plein média image), son repli, et
 * resolvePreviewMediaUrl (aperçu vidéo/audio au survol).
 */
async function _downloadOriginalBlob(image, { signal = undefined } = {}) {
    const id = (image && image.server_id != null) ? image.server_id : serverIdFromPath(image && image.path_canon);
    if (id == null) throw _mediaError(404);
    if (signal && signal.aborted) throw _abortError();

    let resp;
    try {
        resp = await remoteGet(REMOTE_ENDPOINTS.download(id), { raw: true, signal });
    } catch (err) {
        if (signal && signal.aborted) throw _abortError();
        throw err;
    }
    if (signal && signal.aborted) throw _abortError();
    if (!resp || resp.ok === false) throw _mediaError(resp ? resp.status : 0);

    let blob;
    try {
        blob = await resp.blob();
    } catch (err) {
        if (signal && signal.aborted) throw _abortError();
        throw _mediaError(0);
    }
    if (signal && signal.aborted) throw _abortError();
    return blob;
}

// Statuts de /preview qui ne rendent AUCUN binaire — mais qui ne sont pas une
// erreur d'accès : 202 « render_pending » (rendu du « .edt » en cours), 503
// « render_failed » / « edition_unavailable » (stockage illisible), 404 (aucun
// aperçu). Ils déclenchent le repli HONNÊTE sur l'original (/download) :
// jamais un corps JSON servi comme image, jamais un échec sec.
const REMOTE_PREVIEW_FALLBACK_STATUSES = Object.freeze([202, 404, 503]);

/**
 * Télécharge l'APERÇU ÉDITÉ d'un média : GET /api/media/<id>/preview (Bearer).
 *
 * C'est la route qui applique la PRIORITÉ serveur « version éditée miniPaint >
 * rendu « .edt » > original » : elle sert donc la bonne image dès qu'une
 * édition existe, sans que le pack ait à savoir laquelle. L'original
 * (/download) n'est jamais modifié.
 *
 * @returns {Promise<Blob|null>} le binaire, ou `null` si la route ne peut rien
 *   rendre (cf. REMOTE_PREVIEW_FALLBACK_STATUSES) → l'appelant retombe sur
 *   /download ; les erreurs d'accès (401/403), réseau ou annulation LÈVENT.
 */
async function _downloadPreviewBlob(image, { signal = undefined } = {}) {
    const id = (image && image.server_id != null) ? image.server_id : serverIdFromPath(image && image.path_canon);
    if (id == null) return null;
    if (signal && signal.aborted) throw _abortError();

    let resp;
    try {
        resp = await remoteGet(REMOTE_ENDPOINTS.preview(id), { raw: true, signal });
    } catch (err) {
        if (signal && signal.aborted) throw _abortError();
        throw err;
    }
    if (signal && signal.aborted) throw _abortError();
    if (!resp) return null;

    // 200 SEUL porte le binaire : un 202 est un JSON « render_pending » (ok=true
    // en HTTP) — le lire comme un blob pousserait du JSON dans un <img>.
    if (resp.status !== 200) {
        if (REMOTE_PREVIEW_FALLBACK_STATUSES.includes(resp.status)) return null;
        throw _mediaError(resp.status);
    }

    let blob;
    try {
        blob = await resp.blob();
    } catch (err) {
        if (signal && signal.aborted) throw _abortError();
        throw _mediaError(0);
    }
    if (signal && signal.aborted) throw _abortError();
    return (blob && blob.size > 0) ? blob : null;
}

/**
 * L'item porte-t-il une ÉDITION que /preview doit servir en priorité ?
 * `has_edition` = version éditée miniPaint, `has_edits` = édition « .edt »
 * héritée. Les deux sont rendues CÔTÉ SERVEUR : le pack n'a rien à recomposer.
 * @param {object} image
 * @returns {boolean}
 */
export function hasServerEdition(image) {
    return !!(image && (image.has_edition || image.has_edits));
}

/** Taille d'affichage de vignette courante (state.ui.thumbnail_size). */
function currentThumbSize() {
    try {
        const ui = imageViewerState.getState().ui;
        return (ui && ui.thumbnail_size) ? ui.thumbnail_size : REMOTE_THUMB_DEFAULT_SIZE;
    } catch (e) {
        return REMOTE_THUMB_DEFAULT_SIZE;
    }
}

/**
 * Factory du provider serveur (étape 2).
 * @param {object} [overrides] — surcharge de config pour les tests
 *        (serverUrl, apiKey, pageSize, thumbSize…). Par défaut, la config est
 *        lue via getRemoteConfig() (localStorage 'AIH_config' / window.AIH).
 * @returns {object} provider respectant le contrat de image_viewer_source.js
 */
export function createRemoteSource(overrides = {}) {
    // Cache-buster des vignettes (benchmark interne / rechargement forcé).
    let _thumbnailCacheBuster = '';

    /**
     * Cache-buster EFFECTIF d'une vignette : le forçage explicite
     * (`setThumbnailCacheBuster`) PRIME ; sinon la RÉVISION du média
     * (`thumb_rev`, celle que `_media_json` met dans l'URL `thumb`) ; 0 ou
     * absent → aucun buster (URL minimale, comportement d'avant).
     * @param {object} image item normalisé
     * @returns {string}
     */
    function thumbBusterOf(image) {
        if (_thumbnailCacheBuster) return String(_thumbnailCacheBuster);
        const rev = Number(image && image.thumb_rev);
        return (Number.isFinite(rev) && rev > 0) ? String(rev) : '';
    }

    function serverUrl() {
        if (overrides.serverUrl != null) return String(overrides.serverUrl).replace(/\/+$/, '');
        try { return (getRemoteConfig().serverUrl || '').replace(/\/+$/, ''); } catch (e) { return ''; }
    }

    function thumbSize(opts) {
        if (opts && opts.size != null) return opts.size;
        if (overrides.thumbSize != null) return overrides.thumbSize;
        return currentThumbSize();
    }

    // Cache LOCAL borné des aperçus vidéo/audio (blob → objectURL). LRU par
    // ordre d'insertion + budget d'octets. Voir REMOTE_PREVIEW_CACHE_*.
    const _previewCache = new Map(); // key -> { url, size }
    function _previewCacheBytes() {
        let total = 0;
        for (const e of _previewCache.values()) total += (e.size || 0);
        return total;
    }
    function _previewCacheGet(key) {
        if (!_previewCache.has(key)) return null;
        const entry = _previewCache.get(key);
        _previewCache.delete(key);
        _previewCache.set(key, entry); // touch LRU
        return entry;
    }
    function _previewCachePut(key, entry) {
        if (_previewCache.has(key)) _previewCache.delete(key);
        _previewCache.set(key, entry);
        while (_previewCache.size > REMOTE_PREVIEW_CACHE_MAX_ITEMS
            || _previewCacheBytes() > REMOTE_PREVIEW_CACHE_MAX_BYTES) {
            const oldestKey = _previewCache.keys().next().value;
            if (oldestKey === undefined) break;
            const old = _previewCache.get(oldestKey);
            _previewCache.delete(oldestKey);
            try { URL.revokeObjectURL(old.url); } catch (e) { /* ignore */ }
            if (_previewCache.size === 0) break;
        }
    }
    function _previewCacheClear() {
        for (const e of _previewCache.values()) {
            try { URL.revokeObjectURL(e.url); } catch (err) { /* ignore */ }
        }
        _previewCache.clear();
    }

    const provider = {
        id: REMOTE_SOURCE_ID,
        label: 'Server',
        capabilities: Object.freeze({
            // ÉDITION (PHASE 4) : la version éditée miniPaint du serveur est
            // accessible — l'outil externe (miniPaint) écrit par
            // PUT /api/media/<id>/edition, réinitialise par DELETE et relit les
            // calques par GET /project (cf. « ÉDITION EN LIGNE » en tête).
            edit: true,
            // Discriminant d'ÉCRITURE : true = l'écriture de la version éditée
            // passe par l'API DISTANTE (Bearer, /api/media/<id>/edition) et
            // JAMAIS par les routes locales /holaf/images/*. Absent côté local
            // (fail-closed → routes locales, comportement historique).
            remoteEdition: true,
            // ── ÉCRITURES (P2) : trois capacités pilotent TOUTE l'UI ───────
            // Corbeille/restauration/tags sont servis par l'API online
            // (POST /api/media/delete|restore|tags) : l'UI se réactive donc par
            // le seul changement de cette matrice (aucun `if source === 'remote'`
            // nulle part, cf. contrat holaf-gallery).
            trash: true,          // POST /api/media/delete (bulk) + /purge
            restore: true,        // POST /api/media/restore (bulk)
            tags: true,           // POST /api/media/tags (bulk, {ids, add, remove})
            export: false,        // export non supporté
            extractInject: false, // pas d'extract/inject serveur
            favorite: true,       // POST /api/media/favorite (bulk)
            serverDownload: true, // GET /api/media/<id>/download
            pollDelta: true,      // poll prévu (tête de page 1, étape 6)
            // Lecture plein média (vidéo/audio) DÉSACTIVÉE en phase 1 : vignette
            // seulement. L'hôte n'appelle jamais resolveMediaUrl pour du
            // vidéo/audio et affiche un message (cf. navigation.js).
            mediaPlayback: false,
            // Aperçu VIDÉO au survol (MÊME principe que la galerie locale) :
            // le transport diffère (Bearer → blob téléchargé puis objectURL),
            // cf. resolvePreviewMediaUrl + cache local borné.
            videoPreview: true,
            // Préchargement du plein média via <img src> impossible : le Bearer
            // ne peut pas être porté par un élément. L'hôte saute le preload
            // plein (le plein écran passe par le bridge + objectURL).
            preloadFull: false,
            // Tris HONORÉS par GET /api/media?sort= (union fermée, identique à
            // `_SORT_SQL` côté serveur). L'UI construit le <select> de tri à
            // partir de CETTE liste (sortChoices), jamais d'une liste en dur.
            sortOptions: Object.freeze(REMOTE_SORT_VALUES.slice()),
        }),
        pageSize: overrides.pageSize || REMOTE_PAGE_SIZE,
        mode: 'window',

        itemKey: (item) => (item && (item.path_canon || (item.id != null ? `srv:${item.id}` : null))) || null,
        sortKey: (item) => (item && item.mtime) || 0,

        createCollection() {
            return HolafCollection.create({
                pageSize: provider.pageSize,
                mode: 'window',
                getId: provider.itemKey,
                sortKey: provider.sortKey,
            });
        },

        // ── Données ───────────────────────────────────────────────────────
        /**
         * Page paginée. Le serveur pagine par `page` (1-indexée) ; on la calcule
         * depuis `offset` (aligné sur pageSize). `limit` est borné à 200.
         * Retourne la structure consommée par l'hôte (holaf_image_viewer.js /
         * image_viewer_gallery.js) : { images, total_count, total_db_count,
         * filtered_count, generated_thumbnails_count, page, limit }.
         */
        async fetchPage({ offset = 0, limit = null, filters = null, signal = undefined } = {}) {
            // Une lecture de PAGE repopule la collection : la resynchronisation
            // demandée par une écriture précédente est donc satisfaite.
            _clearPendingResyncReason();
            const lim = Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : provider.pageSize, 1), REMOTE_PAGE_SIZE);
            const off = Math.max(0, Math.floor(Number(offset) || 0));
            const page = Math.floor(off / lim) + 1;

            const params = new URLSearchParams();
            params.set('page', String(page));
            params.set('limit', String(lim));
            // Filtres de la source serveur (state.ui remote_*) : ils
            // s'appliquent PAR DÉFAUT, mais un appel explicite (tests/direct)
            // prime sur l'état persisté (merge readRemoteFilters ← filters).
            const effective = mergeRemoteFilters(filters);
            for (const [k, v] of buildMediaListQuery(effective)) params.append(k, v);

            const data = await remoteGet(`${REMOTE_ENDPOINTS.list}?${params.toString()}`, { signal });
            const rawItems = (data && Array.isArray(data.items)) ? data.items : [];
            const images = rawItems.map(normalizeItem);
            const total = (data && Number.isFinite(Number(data.total))) ? Number(data.total) : images.length;
            return {
                images,
                total_count: total,
                total_db_count: total,
                filtered_count: total,
                // Pas de stats ni de génération anticipée côté serveur : on
                // déclare tout « généré » pour éviter le poll de stats local.
                generated_thumbnails_count: total,
                page: (data && data.page) || page,
                limit: (data && data.limit) || lim,
            };
        },

        /**
         * Delta du poll serveur (étape 6). Lit la TÊTE de la page 1 avec les
         * mêmes filtres et le même tri que la vue courante (fetchPage : limite
         * REMOTE_POLL_LIMIT, offset 0), puis la compare au curseur local.
         *
         * @param {object} [opts]
         * @param {object|null} [opts.filters] filtres explicites (l'état
         *        remote_* reste prioritaire, cf. mergeRemoteFilters).
         * @param {{ids?: string[], total?: number}|null} [opts.cursor] tête
         *        locale : ids des premiers items chargés + total local.
         * @param {AbortSignal} [opts.signal]
         * @returns {Promise<{
         *   images: Array,             // nouveaux items à insérer en tête
         *   removed_path_canons: Array,// TOUJOURS vide : ids de suppression inconnus
         *   total_count: number,       // total serveur AUTORITAIRE
         *   total_prev: number, total_delta: number,
         *   new_count: number, head_count: number,
         *   resync_reason: (string|null) // 'removed'|'overflow'|… → resync hôte
         * }>}
         */
        async fetchDelta({ filters = null, cursor = null, signal = undefined } = {}) {
            // ÉCRITURE EN ATTENTE (P2) : consommée AVANT toute lecture (fetchPage
            // efface le drapeau). Une écriture a changé l'appartenance de la
            // collection → la tête de page ne suffit plus, on l'annonce à
            // l'hôte par le canal EXISTANT `resync_reason` (motif 'removed').
            const pendingResync = _takePendingResyncReason();
            const cur = cursor || {};
            const prevIds = new Set((Array.isArray(cur.ids) ? cur.ids : []).filter(Boolean));
            const prevTotal = (Number.isFinite(Number(cur.total)) && Number(cur.total) > 0)
                ? Number(cur.total) : 0;
            const sortedDesc = effectiveRemoteSort(mergeRemoteFilters(filters)) === 'created_at_desc';

            const page = await provider.fetchPage({ offset: 0, limit: REMOTE_POLL_LIMIT, filters, signal });
            const head = Array.isArray(page.images) ? page.images : [];
            const total = Number.isFinite(Number(page.total_count)) ? Number(page.total_count) : head.length;
            const headCount = head.length;

            const result = {
                images: [],
                removed_path_canons: [], // suppression seulement déductible du total
                total_count: total,
                total_prev: prevTotal,
                total_delta: total - prevTotal,
                new_count: 0,
                head_count: headCount,
                resync_reason: null,
            };

            // Une écriture (suppression/restauration/purge) a eu lieu et aucune
            // lecture de page ne l'a encore résorbée : rien d'autre n'est
            // déductible de la page lue, on exige la resynchronisation complète.
            if (pendingResync) return { ...result, resync_reason: pendingResync };

            // La comparaison de tête n'a de sens que triée du PLUS RÉCENT au plus
            // ancien (id DESC). Un autre tri (nom, taille…) peut intercaler les
            // nouveaux n'importe où dans la liste → tout changement de total exige
            // une resynchronisation complète (différée par l'hôte).
            if (!sortedDesc) {
                result.resync_reason = (total !== prevTotal) ? 'sort' : null;
                return result;
            }

            // Collection locale vide : toute la tête est candidate à l'insertion.
            if (prevIds.size === 0) {
                if (prevTotal > 0) return { ...result, resync_reason: 'no-cursor' };
                if (total === 0 || headCount === 0) return result;
                if (total <= headCount) {
                    return { ...result, images: head.slice(0, total), new_count: total };
                }
                return { ...result, resync_reason: 'overflow' };
            }

            // Position du premier item de la tête DÉJÀ connu localement. Tout ce
            // qui le précède (indices 0..k-1) est plus récent → nouveau.
            let firstKnown = -1;
            for (let i = 0; i < headCount; i++) {
                const key = provider.itemKey(head[i]);
                if (key && prevIds.has(key)) { firstKnown = i; break; }
            }

            const growth = total - prevTotal;
            if (firstKnown === 0) {
                // Tête inchangée : une hausse malgré tout = ajouts + retraits
                // mêlés ; une baisse = suppression hors-bande. Dans les deux cas
                // il faut resynchroniser (jamais patcher à l'aveugle).
                if (growth !== 0) result.resync_reason = (growth < 0) ? 'removed' : 'mixed';
                return result;
            }
            if (firstKnown > 0) {
                // k nouveaux précèdent la tête connue. On exige que la hausse du
                // total colle EXACTEMENT (sinon des suppressions se cachent dans
                // le lot : insert + remove ne se réconcilient pas en un patch).
                if (growth === firstKnown) {
                    return { ...result, images: head.slice(0, firstKnown), new_count: firstKnown };
                }
                return { ...result, resync_reason: (growth < 0) ? 'removed' : 'mixed' };
            }
            // Tête connue introuvable : page pleine → trop de nouveaux pour la
            // borne lue ; page incomplète → l'ancienne tête a disparu (retrait
            // ou filtre modifié hors de notre vue). Les deux → resync.
            if (headCount >= REMOTE_POLL_LIMIT) return { ...result, resync_reason: 'overflow' };
            return { ...result, resync_reason: 'top-missing' };
        },

        /**
         * Options des filtres pour l'UI du pane gauche (étape 5).
         *   - dossiers : GET /api/media/folders?status= → [{path, count}]
         *     ('' → 'root') ;
         *   - tags     : GET /api/media/tags?status= → ['ciel', …] + tags_detail
         *     ([{tag, count}]) pour les comptes ;
         *   - formats  : [] (pas de notion de format serveur) ;
         *   - kinds/sorts : valeurs proposées par l'UI (REMOTE_KIND_VALUES /
         *     REMOTE_SORT_VALUES) ;
         *   - last_update_time : 0 (non supporté).
         * `status` (optionnel) permet de refléter la vue courante
         * ('' → vivants, 'trashed' → corbeille) ; par défaut, lu depuis
         * state.ui.remote_status.
         */
        async fetchFilterOptions({ signal = undefined, status = undefined } = {}) {
            let currentStatus = status;
            if (currentStatus == null) {
                try { currentStatus = imageViewerState.getState().ui.remote_status || ''; }
                catch (e) { currentStatus = ''; }
            }
            const withStatus = (base) => currentStatus
                ? `${base}${base.includes('?') ? '&' : '?'}status=${encodeURIComponent(currentStatus)}`
                : base;

            const [folders, tags] = await Promise.all([
                remoteGet(withStatus(REMOTE_ENDPOINTS.folders), { signal }),
                remoteGet(withStatus(REMOTE_ENDPOINTS.tags), { signal }),
            ]);
            const tagList = ((tags && tags.tags) || []).map((x) => ({ tag: x.tag, count: x.count }));
            return {
                subfolders: ((folders && folders.folders) || []).map((f) => ({
                    path: (f.subfolder === '' || f.subfolder == null) ? 'root' : f.subfolder,
                    count: f.count,
                })),
                formats: [],
                tags: tagList.map((x) => x.tag),
                tags_detail: tagList,
                kinds: REMOTE_KIND_VALUES.slice(),
                sorts: REMOTE_SORT_VALUES.slice(),
                last_update_time: 0,
                total: (folders && folders.total) || 0,
            };
        },

        // Non supportés (documentés) : null / no-op explicites.
        fetchLastUpdateTime() { return Promise.resolve(null); },
        fetchThumbnailStats() { return Promise.resolve(null); },
        reportViewerActivity() { return Promise.resolve(null); },
        loadEdits: null,

        // ── Vignettes ─────────────────────────────────────────────────────
        /**
         * URL absolue de la vignette serveur (snap vers le HAUT + cache-buster).
         * `size` : opts.size, sinon la taille d'affichage courante du pack.
         * Note : un `<img src>` ne peut pas porter le Bearer — cette URL sert de
         * repère ; le chargement réel passe par loadThumbnail() (fetch + blob).
         */
        buildThumbnailUrl(image, opts = {}) {
            const id = (image && image.server_id != null) ? image.server_id : serverIdFromPath(image && image.path_canon);
            const size = snapThumbSize(thumbSize(opts));
            const url = new URL(`${serverUrl()}/api/${REMOTE_ENDPOINTS.thumbnail(id)}`);
            url.searchParams.set('size', String(size));
            const buster = (opts.cacheBuster !== undefined) ? opts.cacheBuster : thumbBusterOf(image);
            if (buster) url.searchParams.set('v', String(buster));
            return url.href;
        },

        /**
         * Charge la vignette : remoteGet(..., {raw:true}) → Response. La brique
         * HolafThumbCache gère 202 (pending/retry), >=400 (erreur typée
         * err.status) et le blob → objectURL. `priority` ignoré (pas de
         * priorisation serveur) — conservé pour le contrat.
         */
        loadThumbnail(image, { signal = undefined, priority = undefined, size = undefined } = {}) {
            const id = (image && image.server_id != null) ? image.server_id : serverIdFromPath(image && image.path_canon);
            let path = `${REMOTE_ENDPOINTS.thumbnail(id)}?size=${snapThumbSize(thumbSize({ size }))}`;
            const buster = thumbBusterOf(image);
            if (buster) path += `&v=${encodeURIComponent(buster)}`;
            return remoteGet(path, { raw: true, signal });
        },

        /**
         * Cache de vignettes dédié à la source serveur : stratégie 'blob'
         * (Bearer obligatoire), capacité 1000, concurrence 4-6, retries bornés.
         * Les hooks dépendants du DOM (onPending → placeholder, onError →
         * overlay) sont injectés par l'hôte.
         */
        createThumbCache(hooks = {}) {
            return HolafThumbCache.create({
                capacity: REMOTE_THUMB_CACHE_CAPACITY,
                strategy: 'blob',
                concurrency: REMOTE_THUMB_CONCURRENCY,
                getId: (image) => provider.itemKey(image),
                load: (image, opts) => provider.loadThumbnail(image, opts),
                retry: { ...REMOTE_THUMB_RETRY },
                timeoutMs: REMOTE_THUMB_TIMEOUT_MS,
                onError: () => {},   // filet de sécurité ; l'hôte pose l'overlay
                onPending: () => {}, // 202 : l'hôte pose le placeholder
                ...hooks,
            });
        },

        /** Pas de priorisation serveur : no-op explicite. */
        prioritizeThumbnails() { return Promise.resolve(null); },

        /** Force des URL de vignette uniques (bypass cache navigateur/blob). */
        setThumbnailCacheBuster(value) { _thumbnailCacheBuster = value || ''; },

        // ── Média / infos (étape 4) ───────────────────────────────────────
        /**
         * URL du média plein écran. Pour une IMAGE, récupère le binaire via le
         * bridge (Bearer) et renvoie `{ url, revoke }` : `url` = objectURL,
         * `revoke()` libère l'objectURL (à appeler au changement d'image / à la
         * fermeture par l'hôte). Route choisie : `/api/media/<id>/preview` quand
         * l'item porte une édition (`has_edition` ou `has_edits`) — priorité
         * serveur éditée > « .edt » > original — avec repli sur `/download`
         * (202/404/503 ou blob vide) ; sinon `/download` (original). Pour un
         * VIDÉO/AUDIO, REFUSE avant tout fetch (lecture désactivée en phase 1) —
         * l'hôte ne l'appelle d'ailleurs jamais pour ces formats (capability
         * mediaPlayback:false).
         *
         * Erreurs typées (HolafFetchError) : status 401/403 (jeton), 404
         * (introuvable), 0 (réseau) ; annulation = AbortError (signal).
         * @param {object} image item normalisé (server_id / path_canon)
         * @param {{signal?: AbortSignal}} [opts]
         * @returns {Promise<{url: string, revoke: Function}>}
         */
        async resolveMediaUrl(image, { signal = undefined } = {}) {
            if (!isPlayableImage(image)) {
                // Vidéo/audio : AUCUN téléchargement du binaire complet (plein écran).
                throw new HolafFetchError('lecture vidéo/audio indisponible en mode serveur', { status: -1 });
            }
            // IMAGE ÉDITÉE (version éditée miniPaint ou « .edt ») : /preview
            // d'abord — c'est la route qui applique la priorité serveur
            // éditée > .edt > original. Repli honnête sur /download si elle ne
            // peut rien rendre (202/404/503) ; sinon l'original, inchangé.
            let blob = null;
            if (hasServerEdition(image)) {
                blob = await _downloadPreviewBlob(image, { signal });
            }
            if (!blob) blob = await _downloadOriginalBlob(image, { signal });
            const url = URL.createObjectURL(blob);
            return { url, revoke: () => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } } };
        },

        /**
         * Aperçu VIDÉO/AUDIO au survol — MÊME principe que la galerie LOCALE
         * (`<video>` muet en boucle superposé à la vignette). Transport serveur :
         * blob téléchargé via le bridge (Bearer) → objectURL, avec un CACHE LOCAL
         * borné (REMOTE_PREVIEW_CACHE_*) pour ne pas re-télécharger le média à
         * chaque survol. Pour une IMAGE, on retombe sur resolveMediaUrl.
         *
         * `revoke()` : no-op pour une entrée CACHÉE (le cache possède
         * l'objectURL et le libère à l'éviction / au vidage) ; réel si le média
         * dépasse le budget (l'hôte libère alors l'objectURL en fin de survol).
         * @returns {Promise<{url:string, revoke:Function}>}
         */
        async resolvePreviewMediaUrl(image, { signal = undefined } = {}) {
            if (isPlayableImage(image)) return provider.resolveMediaUrl(image, { signal });
            const key = provider.itemKey(image);
            if (key) {
                const hit = _previewCacheGet(key);
                if (hit) return { url: hit.url, revoke: () => {} };
            }
            const blob = await _downloadOriginalBlob(image, { signal });
            const url = URL.createObjectURL(blob);
            const size = (blob && typeof blob.size === 'number') ? blob.size : 0;
            if (key && size <= REMOTE_PREVIEW_CACHE_MAX_BYTES) {
                _previewCachePut(key, { url, size });
                return { url, revoke: () => {} };
            }
            return { url, revoke: () => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } } };
        },

        /** Vide le cache local des aperçus (toutes les entrées révoquées). */
        clearPreviewCache() { _previewCacheClear(); return provider; },

        /**
         * Métadonnées détaillées pour le panneau d'infos : GET
         * /api/media/<id>/metadata → mapRemoteMetadata() (schéma local).
         * `workflow` (chaîne JSON) est parsé pour que « Load workflow » marche.
         * @param {object} image item normalisé
         * @param {{signal?: AbortSignal}} [opts]
         * @returns {Promise<object|null>}
         */
        async resolveInfo(image, { signal = undefined } = {}) {
            const id = (image && image.server_id != null) ? image.server_id : serverIdFromPath(image && image.path_canon);
            if (id == null) throw _mediaError(404);
            const data = await remoteGet(REMOTE_ENDPOINTS.metadata(id), { signal });
            if (signal && signal.aborted) return null;
            return mapRemoteMetadata(data);
        },

        // ── Actions ───────────────────────────────────────────────────────
        // Favorite : endpoint GROUPÉ serveur POST /api/media/favorite {ids, favorite}.
        favorite(paths, { favorite = true } = {}) {
            const ids = (Array.isArray(paths) ? paths : [paths])
                .map(serverIdFromPath).filter((id) => id != null);
            return remotePost(REMOTE_ENDPOINTS.favorite, { ids, favorite: !!favorite });
        },

        // Download : URLs absolues par média (le pack ne déclenche pas encore de
        // téléchargement ; le fetch Bearer+blob sera le rôle de l'UI web/étape 4).
        download(paths) {
            const list = Array.isArray(paths) ? paths : [paths];
            return Promise.resolve(list.map((path) => {
                const id = serverIdFromPath(path);
                return { path_canon: path, server_id: id, url: `${serverUrl()}/api/${REMOTE_ENDPOINTS.download(id)}` };
            }));
        },

        // Non supportés à l'étape 2 : null (l'hôte gère les capacités).
        runMetadataOperation: null,
        extractMetadata: null,
        injectMetadata: null,
        prepareExport: null,
        exportChunkUrl: null,
        fetchExportChunk: null,

        // ── ÉCRITURES (P2) ────────────────────────────────────────────────────
        /**
         * Corbeille / suppression DÉFINITIVE des items ciblés.
         *
         * ROUTES : `permanent=false` → POST /api/media/delete `{ids}`
         * (soft delete, restaurable) ; `permanent=true` → POST /api/media/purge
         * `{ids}` (fichier + vignettes + ligne). Les deux répondent un RÉCAP
         * `{trashed|purged, skipped}` : les ids non autorisés (`_media_owner_guard`,
         * média d'autrui) sont IGNORÉS sans faire échouer l'appel.
         *
         * Le corps ne porte QUE des ids NUMÉRIQUES (`serverIdsOf(path_canon)`) :
         * les routes groupées du serveur rejettent tout le reste en silence.
         *
         * RETOUR (contrat de l'hôte, image_viewer_actions.handleDeletion) :
         *   `deleted_count` > 0 → toast de succès PUIS resynchronisation ;
         *   `message` → refus TOTAL affiché par l'hôte (dialogue), refus PARTIEL
         *   seulement remonté (l'hôte n'affiche que son toast de succès :
         *   comportement existant, non modifié pour ne pas ajouter un dialogue
         *   à chaque suppression locale).
         * Un refus TOTAL (`deleted_count` = 0) ne lève pas : il produit un
         * message compréhensible (aucune trace technique dans l'UI).
         *
         * @param {string[]} paths clés métier `srv:<id>`
         * @param {{permanent?: boolean}} [opts]
         * @returns {Promise<{deleted_count:number, skipped:number[], message:string}>}
         */
        async deleteImages(paths, { permanent = false } = {}) {
            const ids = serverIdsOf(paths);
            if (ids.length === 0) return { deleted_count: 0, skipped: [], message: t('iv.writeNoTarget') };
            const data = permanent
                ? await remotePost(REMOTE_ENDPOINTS.purgeBulk, { ids })
                : await remotePost(REMOTE_ENDPOINTS.deleteBulk, { ids });
            const done = Number((permanent ? (data && data.purged) : (data && data.trashed))) || 0;
            const skipped = Array.isArray(data && data.skipped) ? data.skipped.slice() : [];
            // L'appartenance de la collection a changé : la prochaine lecture
            // Delta doit exiger une resynchronisation (motif 'removed').
            if (done > 0) _noteCollectionChanged('removed');
            return {
                deleted_count: done,
                skipped,
                message: _writeMessage(done, skipped.length, 'iv.writeRefused', 'iv.writePartial'),
            };
        },

        /**
         * Restauration d'items de la corbeille : POST /api/media/restore `{ids}`
         * → récap `{restored, skipped}` (mêmes règles que la corbeille groupée).
         * `restored_count` sert à l'hôte pour décider du rechargement ;
         * `message` couvre le refus total/partiel (compte non propriétaire).
         * @param {string[]} paths clés métier `srv:<id>`
         * @returns {Promise<{restored_count:number, skipped:number[], message:string}>}
         */
        async restoreImages(paths) {
            const ids = serverIdsOf(paths);
            if (ids.length === 0) return { restored_count: 0, skipped: [], message: t('iv.writeNoTarget') };
            const data = await remotePost(REMOTE_ENDPOINTS.restoreBulk, { ids });
            const done = Number(data && data.restored) || 0;
            const skipped = Array.isArray(data && data.skipped) ? data.skipped.slice() : [];
            // Les items restaurés SORTENT de la vue « corbeille » (et de tout
            // filtre qui les excluait) : resynchronisation exigée.
            if (done > 0) _noteCollectionChanged('removed');
            return {
                restored_count: done,
                skipped,
                message: _writeMessage(done, skipped.length, 'iv.writeRefused', 'iv.writePartial'),
            };
        },

        /**
         * Tags GROUPÉS : POST /api/media/tags `{ids, add, remove}` (le serveur
         * applique `remove` AVANT `add`, unicité INSENSIBLE À LA CASSE, et
         * IGNORE les ids non autorisés → `{updated, skipped}`).
         *
         * `updateTags` est le nom du contrat de ce run ; `setTags` est l'alias
         * du vocabulaire de la brique holaf-gallery (`ACTION_CAPABILITIES`) :
         * même fonction, pour que P4 n'ait aucun call-site à réécrire.
         *
         * Aucun re-fetch : le serveur ne renvoie pas les items du lot, c'est
         * l'hôte qui patche les items en place (image_viewer_actions).
         * @param {string[]} paths clés métier `srv:<id>`
         * @param {{add?: string[], remove?: string[]}} [delta]
         * @returns {Promise<{updated:number, skipped:number[], add:string[], remove:string[], message:string}>}
         */
        async updateTags(paths, { add = [], remove = [] } = {}) {
            const ids = serverIdsOf(paths);
            const addList = _tagList(add);
            const removeList = _tagList(remove);
            if (ids.length === 0 || (addList.length === 0 && removeList.length === 0)) {
                return { updated: 0, skipped: [], add: addList, remove: removeList, message: t('iv.writeNoTarget') };
            }
            const data = await remotePost(REMOTE_ENDPOINTS.tagsBulk, {
                ids, add: addList, remove: removeList,
            });
            const done = Number(data && data.updated) || 0;
            const skipped = Array.isArray(data && data.skipped) ? data.skipped.slice() : [];
            return {
                updated: done,
                skipped,
                // Listes EFFECTIVEMENT envoyées (normalisées) : l'hôte patche
                // les items avec la MÊME valeur que celle reçue par le serveur.
                add: addList,
                remove: removeList,
                message: _writeMessage(done, skipped.length, 'iv.writeRefused', 'iv.writePartial'),
            };
        },

        /** Alias du vocabulaire de la brique (`ACTION_CAPABILITIES.setTags`). */
        setTags(paths, delta) {
            return provider.updateTags(paths, delta);
        },

        // ── ÉDITION EN LIGNE (PHASE 4) ──────────────────────────────────────────
        /**
         * Enregistre la VERSION ÉDITÉE d'un média : `PUT /api/media/<id>/edition`
         * (multipart : `data` = rendu de l'outil, `ext` = .png|.jpg|.webp,
         * `project` = projet à calques miniPaint, optionnel).
         *
         * Le Bearer du pack est injecté par le bridge (auth `bearer`) et
         * HolafFetch laisse passer le `FormData` TEL QUEL : aucun `Content-Type`
         * JSON n'est forcé, la frontière multipart est posée par le navigateur.
         * La route exige le propriétaire du jeton (`_media_owner_guard`).
         *
         * L'ORIGINAL n'est JAMAIS écrasé : le serveur attache un fichier édité
         * au média, incrémente `thumb_rev` et renvoie `_media_json` à jour
         * (`has_edits`, `has_edition`, `has_project`, `thumb_rev`, `thumb`).
         *
         * @param {string} pathCanon clé métier `srv:<id>`
         * @param {{blob?: Blob, ext?: string, project?: Blob|null, filename?: string}} payload
         * @returns {Promise<object|null>} `_media_json` du média à jour
         */
        async saveEdition(pathCanon, { blob = null, ext = '', project = null, filename = '' } = {}) {
            const id = serverIdFromPath(pathCanon);
            if (id == null) throw _mediaError(404);
            if (!blob || !(blob.size > 0)) {
                throw new HolafFetchError(t('iv.mpNoBlob'), { status: -1 });
            }
            const dotExt = _dotExt(ext);
            const fd = new FormData();
            fd.append('data', blob, `${_editionStem(filename)}${dotExt}`);
            if (dotExt) fd.append('ext', dotExt);
            if (project) fd.append('project', project, `${_editionStem(filename)}.json`);
            const data = await remoteRequest(REMOTE_ENDPOINTS.edition(id), { method: 'PUT', body: fd });
            return data || null;
        },

        /**
         * « Réinitialiser les modifications » : `DELETE /api/media/<id>/edition`.
         * Le serveur efface le fichier édité ET son projet à calques : l'original
         * redevient la source (l'original n'a jamais été touché).
         *
         * @param {string} pathCanon clé métier `srv:<id>`
         * @returns {Promise<object|null>} `_media_json` du média à jour
         */
        async resetEdition(pathCanon) {
            const id = serverIdFromPath(pathCanon);
            if (id == null) throw _mediaError(404);
            const data = await remoteDelete(REMOTE_ENDPOINTS.edition(id));
            return data || null;
        },

        /**
         * Projet à calques miniPaint du média : `GET /api/media/<id>/project`
         * (JSON, `Cache-Control: no-store`) → la réouverture de l'outil repart
         * des CALQUES et non du rendu aplati.
         *
         * @param {string} pathCanon clé métier `srv:<id>`
         * @param {{signal?: AbortSignal}} [opts]
         * @returns {Promise<Blob|null>} le JSON, ou `null` si la route n'en a pas
         *   (404 `project_absent`, 503 `project_unavailable`) → repli sur l'image.
         */
        async resolveEditionProject(pathCanon, { signal = undefined } = {}) {
            const id = serverIdFromPath(pathCanon);
            if (id == null) return null;
            if (signal && signal.aborted) throw _abortError();
            const resp = await remoteGet(REMOTE_ENDPOINTS.project(id), { raw: true, signal }).catch((err) => {
                if (signal && signal.aborted) throw _abortError();
                throw err;
            });
            if (signal && signal.aborted) throw _abortError();
            if (!resp) return null;
            const status = resp.status;
            if (status === 404 || status === 503) return null;
            if (status !== 200) throw _mediaError(status);
            let blob = null;
            try { blob = await resp.blob(); }
            catch (err) { if (signal && signal.aborted) throw _abortError(); throw _mediaError(0); }
            if (signal && signal.aborted) throw _abortError();
            return (blob && blob.size > 0) ? blob : null;
        },

        /**
         * Vidage de la corbeille : VOLONTAIREMENT NON EXPOSÉ côté serveur.
         *
         * La route existe (POST /api/media/purge) mais elle exige une LISTE
         * d'ids alors que le contrat `emptyTrashcan()` n'en prend aucun : il
         * faudrait d'abord PAGINER toute la corbeille (GET ?status=trashed) puis
         * purger par lots. Côté UI, aucun point d'entrée naturel n'existe en
         * mode serveur : le bouton « vider la corbeille » du panneau local
         * (holaf_image_viewer.js) n'est construit que dans la branche des
         * dossiers LOCAUX, et le panneau serveur n'a qu'une case de FILTRE
         * `#holaf-viewer-remote-trash`. On laisse donc `null` (l'hôte teste la
         * capacité ET la présence de l'action) au lieu d'ajouter du code mort.
         */
        emptyTrashcan: null,
    };

    return provider;
}

// ─────────────────────────────────────────────────────────────────────────────
// ENREGISTREMENT CONDITIONNEL
// ─────────────────────────────────────────────────────────────────────────────

/** Le serveur est-il configuré (serverUrl + token) ? (aucun appel réseau). */
export function isRemoteConfigured() {
    try {
        const cfg = getRemoteConfig();
        return !!(cfg.serverUrl && cfg.apiKey);
    } catch (e) {
        return false;
    }
}

/**
 * Enregistre le provider 'remote' SI (et seulement si) le serveur est
 * configuré. Idempotent. C'est le garde-fou de l'étape 1 (`hasProvider`) qui
 * décide ensuite d'ouvrir ou non la bascule.
 * @returns {boolean} true si le provider est (désormais) enregistré.
 */
export function ensureRemoteSourceRegistered() {
    if (!isRemoteConfigured()) return false;
    if (!GallerySource.has(REMOTE_SOURCE_ID)) {
        GallerySource.register(REMOTE_SOURCE_ID, createRemoteSource());
    }
    return true;
}

// Enregistrement au chargement (la config est lue depuis localStorage/AIH).
ensureRemoteSourceRegistered();

export default createRemoteSource;

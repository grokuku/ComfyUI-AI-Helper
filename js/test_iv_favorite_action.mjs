// Test P1.1 — BASCULE FAVORI de la galerie du pack sur la source « SERVEUR ».
// Usage : node js/test_iv_favorite_action.mjs
//
// CONTEXTE : le provider `remote` (js/image_viewer/image_viewer_source_remote.js)
// exposait déjà `favorite()` (POST groupé /api/media/favorite) et
// `capabilities.favorite = true`, mais AUCUN bouton ne l'appelait : l'UI n'avait
// qu'une CASE DE FILTRE (`#holaf-viewer-remote-favorite`, « Favoris uniquement »)
// qui FILTRE la liste. Ce test verrouille le BOUTON D'ACTION ajouté :
//
//   1. i18n : les 3 clés (bouton / toast succès / toast échec) existent en FR ET
//      en EN, avec parité stricte et AUCUN emoji (★ U+2605 est dans la plage
//      interdite \u{2600}-\u{27BF} — l'étoile est une icône SVG de la brique) ;
//   2. la disponibilité du bouton est DÉRIVÉE DES CAPACITÉS et non de l'identité
//      de la source : inactif en `local` (favorite:false), actif en `remote` ;
//      un clic en local n'émet AUCUNE requête (aucune action `null` appelée) ;
//   3. aria-pressed reflète l'état (tous les items ciblés favoris ou non), et le
//      clic appelle le provider avec la CLÉ MÉTIER (path_canon `srv:<id>`) : le
//      corps POST porte bien les ids NUMÉRIQUES du serveur, jamais le chemin brut ;
//   4. bascule OPTIMISTE : l'item de la COLLECTION est patché tout de suite
//      (état visuel : badge de cellule). AUCUN re-fetch de liste ;
//   5. ÉCHEC du provider : REVERT à l'état d'origine + toast d'erreur — aucun
//      état faux ne survit à un échec ;
//   6. la CASE DE FILTRE existante n'est ni fusionnée ni régressée (elle reste).
//
// Contrôles par mutation (voir le livrable) : retirer le revert, forcer
// caps.favorite à true, ne pas patcher l'item, ou dégrader la clé envoyée au
// serveur rendent respectivement §5, §2, §4 et §3 ROUGES.
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_favorite_action");

const dom = new JSDOM(`<!doctype html><html><body><div id="iv-ui-root"></div></body></html>`, {
    pretendToBeVisual: true,
    url: "http://localhost/",
});
const { window } = dom;
const { document } = window;
globalThis.window = window;
globalThis.document = document;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Element = window.Element;
globalThis.Event = window.Event;
globalThis.CustomEvent = window.CustomEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.MouseEvent = window.MouseEvent;
globalThis.Image = window.Image;
globalThis.requestAnimationFrame = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 0));
globalThis.cancelAnimationFrame = window.cancelAnimationFrame?.bind(window) || clearTimeout;
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.ResizeObserver = globalThis.ResizeObserver;
// Empêche holaf_api_compat.js de poller window.comfyAPI pendant 5 s.
window.comfyAPI = {
    app: { app: { registerExtension() {} } },
    api: { api: { api_base: "/" } },
};
globalThis.URL.createObjectURL = () => "blob:mock-favorite";
globalThis.URL.revokeObjectURL = () => {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };

/* ─── 1. i18n : parité FR/EN + aucun emoji, AVANT tout import du viewer ───── */
console.log("1. i18n FR/EN des 3 clés de la bascule favori");
await import("./aih_i18n.js");
await import("./aih_strings.js");
const I18n = window.AIH.I18n;
assert.ok(I18n && typeof I18n.t === "function", "AIH.I18n exposé");
const FAVORITE_KEYS = ["iv.favoriteToggle", "iv.favoriteSaved", "iv.favoriteFailed"];
const NO_EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u; // ★ U+2605 inclus
const frText = {};
const enText = {};
I18n.setLocale("fr");
for (const key of FAVORITE_KEYS) {
    frText[key] = I18n.t(key);
    assert.notStrictEqual(frText[key], key, `clé FR présente : ${key}`);
    assert.ok(frText[key].trim().length > 0, `clé FR non vide : ${key}`);
    assert.ok(!NO_EMOJI.test(frText[key]), `clé FR sans emoji : ${key} (${frText[key]})`);
}
I18n.setLocale("en");
for (const key of FAVORITE_KEYS) {
    enText[key] = I18n.t(key);
    assert.notStrictEqual(enText[key], key, `clé EN présente : ${key}`);
    assert.ok(enText[key].trim().length > 0, `clé EN non vide : ${key}`);
    assert.ok(!NO_EMOJI.test(enText[key]), `clé EN sans emoji : ${key} (${enText[key]})`);
}
// Parité stricte : même jeu de clés, mêmes marqueurs d'interpolation.
for (const key of FAVORITE_KEYS) {
    const holders = (s) => (s.match(/\{[a-zA-Z_]+\}/g) || []).sort().join(",");
    assert.strictEqual(holders(frText[key]), holders(enText[key]), `interpolations identiques FR/EN : ${key}`);
}
assert.strictEqual(I18n.t("iv.favoriteToggle"), "Favorite", "libellé EN du bouton");
I18n.setLocale("fr");
assert.strictEqual(I18n.t("iv.favoriteToggle"), "Favori", "libellé FR du bouton");
ok("3 clés FR + EN, parité stricte, aucun emoji (★ interdit respecté)");

/* ─── 2. Environnement : serveur factice + modules réels ──────────────────── */
const SERVER_URL = "https://aih.example.com";
const API_KEY = "tok-favorite";
window.localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: SERVER_URL, apiKey: API_KEY }));

const captured = [];
let favoriteStatus = 200;
const jsonResponse = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const blobResponse = () =>
    new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200, headers: { "content-type": "image/png" } });

// Lignes serveur BRUTES (schéma `_media_json`) : le provider les normalise.
// `FAVORITES` porte l'état FAVORI CÔTÉ SERVEUR : la liste le reflète et le POST
// le met à jour, comme la vraie route (idempotente, cf. test_media_favorite.py).
const FAVORITES = new Map([[42, false], [43, false]]);
const rawItems = () => [
    { id: 42, filename: "a.png", kind: "image", size: 10, created_at: "2026-10-01 10:00:00", favorite: FAVORITES.get(42) ? 1 : 0, status: "complete", trashed: 0, tags: [], has_prompt: 0, has_workflow: 0 },
    { id: 43, filename: "b.png", kind: "image", size: 20, created_at: "2026-10-01 10:00:01", favorite: FAVORITES.get(43) ? 1 : 0, status: "complete", trashed: 0, tags: [], has_prompt: 0, has_workflow: 0 },
];

globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    captured.push({ url: u, init });
    if (u.includes("/holaf/utilities/settings")) return jsonResponse({ ImageViewerUI: {} });
    if (u.includes("/holaf/image-viewer/save-settings")) return jsonResponse({ status: "ok" });
    if (u.includes("/api/media/favorite")) {
        if (favoriteStatus >= 400) return jsonResponse({ error: "favorite boom" }, favoriteStatus);
        const body = JSON.parse(init.body || "{}");
        for (const id of (body.ids || [])) FAVORITES.set(Number(id), body.favorite === true);
        return jsonResponse({ status: "ok" });
    }
    if (u.includes("/thumbnail")) return blobResponse();
    if (/\/api\/media(\?|$)/.test(u)) {
        const items = rawItems();
        return jsonResponse({ items, total: items.length, page: 1, limit: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
};
window.fetch = globalThis.fetch;

const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");
const { GallerySource } = await import("./image_viewer/image_viewer_source.js");
const remoteSource = await import("./image_viewer/image_viewer_source_remote.js");
const { normalizeItem } = remoteSource;
const { UI } = await import("./image_viewer/image_viewer_ui.js");
const { initGallery, syncGallery, refreshFavoriteStates } = await import("./image_viewer/image_viewer_gallery.js");
const { attachActionListeners, updateActionButtonsState, handleToggleFavorite } =
    await import("./image_viewer/image_viewer_actions.js");

const viewerStub = {
    settings: {},
    saveSettings() {},
    loadFilteredImages() {},
    _showZoomedView() {},
    _showFullscreenView() {},
    _updateActionButtonsState() { return updateActionButtonsState(viewerStub); },
};

UI.init(document.getElementById("iv-ui-root"), {
    getViewer: () => viewerStub,
    onFilterChange: () => {},
    onResetFilters: () => {},
});

const galleryEl = document.getElementById("holaf-viewer-gallery");
assert.ok(galleryEl, "le template UI a créé #holaf-viewer-gallery");
for (const [prop, val] of [["clientWidth", 800], ["clientHeight", 600], ["scrollTop", 0]]) {
    Object.defineProperty(galleryEl, prop, { configurable: true, get: () => val });
}
galleryEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON() {} });

const btnFavorite = document.getElementById("holaf-viewer-btn-favorite");
assert.ok(btnFavorite, "le bouton de bascule favori existe dans le groupe Actions");
assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "false", "aria-pressed initialisé à false");
assert.strictEqual(btnFavorite.title, I18n.t("iv.favoriteToggle"), "infobulle = libellé i18n (aucun emoji)");
// La CASE DE FILTRE existante est intacte (le bouton AGIT, la case FILTRE).
const filterCheckbox = document.getElementById("holaf-viewer-remote-favorite");
assert.ok(filterCheckbox, "la case de filtre « Favoris uniquement » existe toujours");
assert.notStrictEqual(btnFavorite, filterCheckbox, "bouton d'action et case de filtre sont deux contrôles distincts");

attachActionListeners(viewerStub);

const isConfigured = remoteSource.ensureRemoteSourceRegistered();
assert.strictEqual(isConfigured, true, "provider 'remote' enregistré (config serveur présente)");

const ITEMS = [
    normalizeItem({ id: 42, filename: "a.png", kind: "image", size: 10, created_at: "2026-10-01 10:00:00", favorite: 0, status: "complete" }),
    normalizeItem({ id: 43, filename: "b.png", kind: "image", size: 20, created_at: "2026-10-01 10:00:01", favorite: 0, status: "complete" }),
];
assert.deepStrictEqual(ITEMS.map((it) => it.path_canon), ["srv:42", "srv:43"], "clés métier serveur = srv:<server_id>");

const favoritePosts = () => captured.filter((c) => c.url.includes("/api/media/favorite"));
const bodyOf = (call) => JSON.parse(call.init.body || "{}");
const favoriteToasts = () => Array.from(document.querySelectorAll(".holaf-toast"));
const cellOf = (key) => galleryEl.querySelector(`[data-path-canon="${key}"]`);

/* ─── 3. Source LOCALE : bouton INACTIF (capacité favorite:false) ─────────── */
console.log("2. Source locale : bouton inactif (dérivé des CAPACITÉS)");
{
    GallerySource.setActive("local");
    imageViewerState.setState({ images: ITEMS, totalCount: ITEMS.length });
    imageViewerState.setState({
        ui: { ...imageViewerState.getState().ui, gallery_source: "local", view_mode: "gallery" },
        selectedImages: new Set([ITEMS[0]]),
    });

    captured.length = 0;
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnFavorite.disabled, true, "bouton désactivé en source locale (favorite:false)");
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "false", "aria-pressed false en local");

    btnFavorite.click();
    await sleep(20);
    assert.strictEqual(favoritePosts().length, 0, "aucune requête /api/media/favorite émise en local");
    assert.strictEqual(ITEMS[0].favorite, false, "l'item local n'est pas modifié");
    assert.strictEqual(await handleToggleFavorite(viewerStub), false, "handler = no-op hors capacité");
}
ok("local : bouton inactif, aucun appel provider, item intact");

/* ─── 4. Source SERVEUR : bouton actif, clic → ids numériques au serveur ──── */
console.log("3. Source serveur : bascule optimiste, ids serveur, état visuel");
{
    GallerySource.setActive("remote");
    imageViewerState.setState({ images: ITEMS, totalCount: ITEMS.length });
    imageViewerState.setState({
        ui: { ...imageViewerState.getState().ui, gallery_source: "remote", view_mode: "gallery" },
        selectedImages: new Set([ITEMS[0]]),
    });

    // Grille réelle (cellules + badges) sur la source serveur. La fenêtre 0 est
    // chargée par le provider (liste /api/media stubée) : les items de l'état
    // deviennent ceux normalisés par la source — c'est EUX que l'on teste.
    captured.length = 0;
    syncGallery(viewerStub, imageViewerState.getState().images);
    await sleep(120);
    // La fenêtre 0 est chargée : la grille ne la re-demandera plus (aucun bruit
    // de fetch de liste pendant la bascule).
    const dataMod = await import("./image_viewer/image_viewer_data.js");
    dataMod.setWindowLoaded(imageViewerState.getState(), 0, imageViewerState.getState().images);
    captured.length = 0;
    refreshFavoriteStates();

    const live = imageViewerState.getState().images;
    assert.deepStrictEqual(live.map((it) => it.path_canon), ["srv:42", "srv:43"], "clés métier serveur = srv:<server_id>");
    assert.ok(live.every((it) => it.favorite === false), "aucun favori au départ");

    const cell = cellOf("srv:42");
    assert.ok(cell, "cellule srv:42 rendue par la grille");
    assert.strictEqual(cell.classList.contains("holaf-favorite"), false, "badge absent avant la bascule");
    assert.ok(cell.querySelector(".holaf-viewer-favorite-badge"), "le badge favori existe dans la cellule (révélé par CSS)");

    imageViewerState.setState({ selectedImages: new Set([live[0]]) });
    captured.length = 0;
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnFavorite.disabled, false, "bouton actif en source serveur (caps.favorite = true)");
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "false", "aria-pressed false : item non favori");

    const listCallsBefore = captured.filter((c) => /\/api\/media(\?|$)/.test(c.url)).length;

    btnFavorite.click();
    await sleep(80);

    const posts = favoritePosts();
    assert.strictEqual(posts.length, 1, "UNE requête groupée /api/media/favorite");
    const body = bodyOf(posts[0]);
    assert.deepStrictEqual(body.ids, [42], "corps POST = ids NUMÉRIQUES du serveur (path_canon => server_id)");
    assert.strictEqual(body.favorite, true, "corps POST = favorite:true");
    assert.strictEqual(posts[0].init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer sur l'appel favori");

    assert.strictEqual(imageViewerState.getState().images[0].favorite, true, "l'item de la COLLECTION est patché (aucun re-fetch)");
    assert.strictEqual(live[0].favorite, true, "l'objet de la collection est bien celui de l'état (mutation en place)");
    assert.strictEqual(captured.filter((c) => /\/api\/media(\?|$)/.test(c.url)).length, listCallsBefore,
        "AUCUNE requête de liste supplémentaire (pas de re-fetch de la galerie)");
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "true", "aria-pressed passe à true");
    assert.strictEqual(cellOf("srv:42").classList.contains("holaf-favorite"), true, "badge favori visible sur la cellule");

    const lastToast = favoriteToasts().pop();
    assert.ok(lastToast, "un toast de confirmation est affiché");
    assert.ok(lastToast.classList.contains("holaf-toast--success"), "toast de type succès");
    assert.match(lastToast.textContent, /Favori mis à jour \(1\)/, "message de succès i18n");
}
ok("serveur : POST {ids:[42], favorite:true}, item patché, aria-pressed + badge à jour, aucun re-fetch");

/* ─── 5. Dé-bascule (retrait du favori) ──────────────────────────────────── */
console.log("4. Dé-bascule : retrait du favori");
{
    const live = imageViewerState.getState().images;
    captured.length = 0;
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "true", "aria-pressed true avant le retrait");

    await handleToggleFavorite(viewerStub);
    await sleep(50);

    const posts = favoritePosts();
    assert.strictEqual(posts.length, 1, "une requête pour le retrait");
    assert.strictEqual(bodyOf(posts[0]).favorite, false, "corps POST = favorite:false");
    assert.deepStrictEqual(bodyOf(posts[0]).ids, [42], "même id serveur");
    assert.strictEqual(live[0].favorite, false, "item repassé à non favori");
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "false", "aria-pressed repassé à false");
    assert.strictEqual(cellOf("srv:42").classList.contains("holaf-favorite"), false, "badge retiré");
}
ok("dé-bascule : favorite:false, item et état visuel revenus à l'état initial");

/* ─── 6. ÉCHEC du provider : REVERT + toast d'erreur ─────────────────────── */
console.log("5. Échec serveur : revert de la bascule optimiste + toast d'erreur");
{
    favoriteStatus = 500;
    const live = imageViewerState.getState().images;
    captured.length = 0;
    const before = favoriteToasts().length;

    await handleToggleFavorite(viewerStub);
    await sleep(50);

    assert.strictEqual(favoritePosts().length, 1, "la requête est bien partie (et a échoué)");
    assert.strictEqual(live[0].favorite, false, "REVERT : l'item reste non favori (aucun état faux)");
    assert.strictEqual(imageViewerState.getState().images[0].favorite, false, "REVERT dans l'état de la galerie");
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "false", "REVERT : aria-pressed false");
    assert.strictEqual(cellOf("srv:42").classList.contains("holaf-favorite"), false, "REVERT : badge absent");

    const toasts = favoriteToasts();
    assert.ok(toasts.length > before, "un toast a été ajouté");
    const errToast = toasts.find((t) => t.classList.contains("holaf-toast--error"));
    assert.ok(errToast, "toast de type ERREUR affiché");
    assert.match(errToast.textContent, /Échec de la mise à jour du favori/, "message d'erreur i18n");

    favoriteStatus = 200;
}
ok("échec : revert complet de l'item et de l'état visuel, toast d'erreur affiché");

/* ─── 7. Sélection multiple : bascule groupée ───────────────────────────── */
console.log("6. Sélection multiple : un seul appel groupé");
{
    const live = imageViewerState.getState().images;
    imageViewerState.setState({ selectedImages: new Set([live[0], live[1]]) });
    captured.length = 0;
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "false", "au moins un item non favori → non pressé");

    await handleToggleFavorite(viewerStub);
    await sleep(50);

    const posts = favoritePosts();
    assert.strictEqual(posts.length, 1, "un seul POST pour les deux items");
    assert.deepStrictEqual(bodyOf(posts[0]).ids, [42, 43], "les deux ids serveur dans le même corps");
    assert.strictEqual(live[0].favorite && live[1].favorite, true, "les deux items sont favoris");
    assert.strictEqual(btnFavorite.getAttribute("aria-pressed"), "true", "tous favoris → pressé");
    assert.strictEqual(cellOf("srv:43").classList.contains("holaf-favorite"), true, "badge sur la 2e cellule aussi");
    imageViewerState.setState({ selectedImages: new Set() });
}
ok("sélection multiple : un appel groupé, ids [42, 43], aria-pressed cohérent");

console.log(`\n✅ Test bascule favori (P1.1) : TOUS LES TESTS PASSENT (${n} contrôles)`);
// Sortie EXPLICITE : le cache de vignettes du pack peut garder des timers de
// retry en vol (aucun échec attendu ici, mais la suite JS doit rendre la main).
process.exit(0);

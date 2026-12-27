// Test jsdom — GALERIE : le CRAYON d'une vignette ouvre l'ÉDITEUR (miniPaint)
// DIRECTEMENT, le bouton « Éditer » (iv.mpSend) est PERMANENT, et le parcours
// miniatures > affichage en grand > plein écran reste intact.
// Usage : node js/test_iv_gallery_pencil.mjs
//
// CONTEXTE : il n'y a plus de « mode édition » intermédiaire. Avant, le crayon
// d'une vignette ouvrait la vue « affichage en grand » (zoom), et il fallait
// encore cliquer le bouton « Éditer » dans le panneau pour ouvrir l'outil ;
// ce panneau n'était d'ailleurs affiché QU'EN vue zoom. Désormais :
//   1. le panneau de l'éditeur (volet miniPaint + section vidéo + reset) vit EN
//      PERMANENCE dans la colonne de droite — quel que soit le mode d'affichage ;
//      sans image active ses boutons sont désactivés ET expliqués (jamais morts) ;
//   2. cliquer le CRAYON d'une vignette d'image ouvre miniPaint (window.open
//      /minipaint/) SANS passer par la vue zoom (mutant : le crayon rouvrirait
//      la vue « affichage en grand ») ;
//   3. l'icône d'une VIDÉO (🎥) ouvre toujours la vue zoom (lecture) ;
//   4. le parcours miniature > affichage en grand > plein écran est conservé :
//      double-clic sur une vignette → vue zoom ; bouton plein écran de la vue
//      zoom → plein écran (mutant : parcours cassé) ;
//   5. une source qui n'autorise pas l'édition (`edit:false`) garde la LOUPE :
//      son clic ouvre la vue zoom (jamais l'outil).
//
// jsdom est résolu par le loader partagé ; introuvable = SKIP bruyant (exit 2).
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_gallery_pencil");

const dom = new JSDOM(`<!doctype html><html><body>
  <div id="iv-ui-root"></div>
  <div id="holaf-viewer-fullscreen-overlay" style="display:none;">
    <img src="" draggable="false" />
    <video id="holaf-viewer-fs-video" style="display:none;"></video>
  </div>
</body></html>`, { pretendToBeVisual: true, url: "http://localhost/" });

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
globalThis.requestAnimationFrame = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 0));
globalThis.cancelAnimationFrame = window.cancelAnimationFrame?.bind(window) || clearTimeout;
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.ResizeObserver = globalThis.ResizeObserver;
// Empêche holaf_api_compat.js de poller window.comfyAPI pendant 5 s.
window.comfyAPI = {
    app: { app: { registerExtension() {}, loadGraphData: () => {} } },
    api: { api: { api_base: "/" } },
};
// jsdom n'implémente pas createObjectURL (vignettes en blob) → stub.
globalThis.URL.createObjectURL = () => "blob:mock-pencil";
globalThis.URL.revokeObjectURL = () => {};
// jsdom n'implémente pas play()/pause() → neutralisés (bruit console).
if (window.HTMLMediaElement) {
    window.HTMLMediaElement.prototype.pause = function () {};
    window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
}
// Image stub : capture les src (préchargement) sans jamais décoder de réseau.
class FakeImage {
    constructor() { this.onload = null; this.onerror = null; this._src = ""; }
    set src(v) { this._src = v; }
    get src() { return this._src; }
}
globalThis.Image = FakeImage;
window.Image = FakeImage;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

/* ── i18n réelle (dictionnaires FR/EN du pack) ─────────────────────────── */
await import("./aih_i18n.js");
await import("./aih_strings.js");
const I18n = window.AIH.I18n;
I18n.setLocale("fr");
const tkey = (k, p) => I18n.t(k, p);

/* ── Items : une image éditable + une vidéo ───────────────────────────── */
const ITEMS = [
    { path_canon: "out/a.png", filename: "a.png", subfolder: "out", format: "PNG", mtime: 100, edit_rev: 0 },
    { path_canon: "out/clip.mp4", filename: "clip.mp4", subfolder: "out", format: "MP4", mtime: 200, edit_rev: 0 },
];

/* ── Stubs réseau (routes LOCALES du pack + sonde du vendor) ──────────── */
const calls = [];
const jsonRes = (status, body) => new Response(JSON.stringify(body || {}), {
    status, headers: { "content-type": "application/json" },
});
const bytesRes = () => new Response(new Uint8Array([137, 80, 78, 71]), {
    status: 200, headers: { "content-type": "image/png" },
});
globalThis.fetch = window.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();
    calls.push({ url: u, method, init });
    if (u.startsWith("/minipaint/") && method === "HEAD") return new Response("", { status: 200 });
    if (u.includes("/holaf/images/thumbnail")) return bytesRes();
    if (u.includes("/holaf/images/full")) return bytesRes();
    if (u.includes("/holaf/images/list")) return jsonRes(200, { images: ITEMS, total_count: ITEMS.length });
    if (u.includes("/holaf/images/project")) return jsonRes(404, { status: "error", code: "project_absent" });
    return jsonRes(200, { status: "ok" });
};

/* ── Fenêtre d'édition simulée (window.open) ──────────────────────────── */
const openCalls = [];
let lastWin = null;
window.open = (url, name, features) => {
    openCalls.push({ url, name, features });
    const api = {
        opened: [],
        on_save: null,
        async open(src, opts) { api.opened.push({ src, opts }); },
    };
    api.miniPaint = api;
    lastWin = {
        closed: false,
        document: { marker: 1 },
        focus() {},
        close() { lastWin.closed = true; },
        miniPaint: api,
    };
    return lastWin;
};

/* ── Modules du pack ──────────────────────────────────────────────────── */
const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");
const { GallerySource, localSource } = await import("./image_viewer/image_viewer_source.js");
const { UI } = await import("./image_viewer/image_viewer_ui.js");
const Nav = await import("./image_viewer/image_viewer_navigation.js");
const { initGallery, syncGallery } = await import("./image_viewer/image_viewer_gallery.js");
const { ImageEditor } = await import("./image_viewer/image_viewer_editor.js");
const MP = await import("./image_viewer/image_viewer_minipaint.js");

/* ── Viewer factice (contrat minimal consommé par la galerie + l'éditeur) ─ */
const zoomCalls = [];
const viewer = {
    settings: {},
    saveSettings() {},
    loadFilteredImages() {},
    elements: {},
    panelElements: { panelEl: document.createElement("div") },
    zoomViewState: {},
    fullscreenViewState: {},
    editor: null,
    gallery: null,
    _updateActionButtonsState() {},
    _showZoomedView(image) { zoomCalls.push(image.path_canon); return Nav.showZoomedView(viewer, image); },
    _hideZoomedView() { return Nav.hideZoomedView(viewer); },
    _showFullscreenView() {
        const { activeImage } = imageViewerState.getState();
        if (activeImage) Nav.showFullscreenView(viewer, activeImage);
    },
    _hideFullscreenView() { return Nav.hideFullscreenView(viewer); },
};
viewer.panelElements.panelEl.style.display = "flex";

UI.init(document.getElementById("iv-ui-root"), {
    getViewer: () => viewer,
    onFilterChange: () => {},
    onResetFilters: () => {},
});
viewer.elements = UI.elements;
assert.ok(viewer.elements.rightColumn, "colonne de droite créée par l'UI");

const galleryEl = document.getElementById("holaf-viewer-gallery");
assert.ok(galleryEl, "#holaf-viewer-gallery créé par l'UI");
let galleryScrollTop = 0;
Object.defineProperty(galleryEl, "clientWidth", { configurable: true, get: () => 800 });
Object.defineProperty(galleryEl, "clientHeight", { configurable: true, get: () => 600 });
Object.defineProperty(galleryEl, "scrollTop", {
    configurable: true,
    get: () => galleryScrollTop,
    set: (v) => { galleryScrollTop = Math.max(0, Number(v) || 0); },
});
galleryEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON() {} });

const zoomView = document.getElementById("holaf-viewer-zoom-view");
assert.ok(zoomView, "#holaf-viewer-zoom-view créé par l'UI");
const fsOverlay = document.getElementById("holaf-viewer-fullscreen-overlay");
viewer.fullscreenElements = {
    overlay: fsOverlay,
    img: fsOverlay.querySelector("img"),
    video: fsOverlay.querySelector("video"),
};
// Déclaration des vues (comme le fait l'hôte à l'init du panneau).
Nav.setupZoomAndPan(viewer.zoomViewState, zoomView, zoomView.querySelector("img"));
Nav.setupZoomAndPan(viewer.fullscreenViewState, fsOverlay, fsOverlay.querySelector("img"));

/* ── Panneau de l'éditeur (permanent) + grille de la galerie ───────────── */
const editor = new ImageEditor(viewer);
viewer.editor = editor;
editor.init();
await sleep(30);            // sonde HEAD /minipaint/ → 200 (vendor présent)
assert.strictEqual(MP.minipaintState.vendor, "ok", "vendor miniPaint détecté présent");

imageViewerState.setState({ images: [], totalCount: 0, ui: { view_mode: "gallery" } });
initGallery(viewer);
imageViewerState.setState({ images: ITEMS, totalCount: ITEMS.length });
syncGallery(viewer, ITEMS);
await sleep(30);

const pane = document.getElementById("holaf-viewer-editor-pane");
const sendBtn = document.getElementById("holaf-editor-minipaint-btn");
assert.ok(pane && sendBtn, "panneau éditeur + bouton « Éditer » (iv.mpSend) présents");
// Libellé visible COURT, à UN SEUL MOT (« Éditer » / « Edit ») — l'explication
// reste dans le title / l'aria-label du bouton, jamais dans son libellé.
assert.strictEqual(sendBtn.textContent.trim(), tkey("iv.mpSend"), "libellé du bouton = clé i18n iv.mpSend");
assert.strictEqual(sendBtn.textContent.trim(), "Éditer", "libellé visible FR = « Éditer »");
I18n.setLocale("en");
assert.strictEqual(tkey("iv.mpSend"), "Edit", "libellé EN = « Edit »");
I18n.setLocale("fr");
const cellOf = (key) => galleryEl.querySelector(`[data-path-canon="${key}"]`);

/* ══ 1. Panneau PERMANENT : présent hors vue zoom, bouton jamais mort ═══ */
console.log("1. Panneau de l'éditeur permanent (hors vue zoom)");
assert.strictEqual(imageViewerState.getState().ui.view_mode, "gallery", "on est en vue galerie");
assert.notStrictEqual(pane.style.display, "none",
    "le panneau de l'éditeur est visible EN PERMANENCE (plus de mode édition)");
assert.ok(pane.contains(document.getElementById("holaf-editor-minipaint-section")),
    "le volet miniPaint est monté dans le panneau");
// Aucune image active → bouton désactivé ET expliqué (jamais un bouton mort).
assert.strictEqual(imageViewerState.getState().activeImage, null, "aucune image active au départ");
assert.strictEqual(sendBtn.disabled, true, "sans image active : bouton désactivé");
assert.strictEqual(sendBtn.title, tkey("iv.mpNoImage"), "raison expliquée dans le title");
assert.ok(sendBtn.getAttribute("aria-label").includes(tkey("iv.mpNoImage")), "raison aussi en aria-label");
// Le mode d'affichage ne conditionne PLUS la visibilité du panneau.
for (const mode of ["gallery", "zoom", "fullscreen"]) {
    imageViewerState.setState({ ui: { view_mode: mode } });
    assert.notStrictEqual(pane.style.display, "none", `panneau visible en mode « ${mode} »`);
}
imageViewerState.setState({ ui: { view_mode: "gallery" } });
ok("panneau + bouton « Éditer » (iv.mpSend) présents en galerie comme en vue zoom (désactivés + expliqués sans image)");

/* ══ 2. Le CRAYON ouvre l'ÉDITEUR directement (pas la vue zoom) ═════════ */
console.log("2. Crayon d'une vignette → éditeur (miniPaint) directement");
const imgCell = cellOf("out/a.png");
assert.ok(imgCell, "cellule de l'image rendue par la grille");
const pencil = imgCell.querySelector(".holaf-viewer-edit-icon");
assert.ok(pencil, "icône d'action de la vignette");
assert.strictEqual(pencil.getAttribute("data-holaf-action"), "edit",
    "le crayon d'une image éditable porte l'action « edit » (l'outil, pas la vue zoom)");
assert.strictEqual(pencil.textContent.trim(), "✎", "icône crayon (source éditable)");
zoomCalls.length = 0;
openCalls.length = 0;
pencil.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await sleep(60);

assert.strictEqual(openCalls.length, 1, "UN window.open (l'éditeur s'ouvre)");
assert.ok(openCalls[0].url.startsWith("/minipaint/"), `outil miniPaint ouvert (${openCalls[0].url})`);
assert.strictEqual(openCalls[0].name, "aih_minipaint_editor", "nom de fenêtre fixe (une seule session)");
assert.strictEqual(zoomCalls.length, 0,
    "la vue « affichage en grand » n'est PAS ouverte (mutant : le crayon rouvrirait la vue zoom)");
assert.strictEqual(zoomView.style.display, "none", "la vue zoom reste masquée");
assert.strictEqual(imageViewerState.getState().ui.view_mode, "gallery", "aucun basculement de mode d'affichage");
assert.strictEqual(imageViewerState.getState().activeImage.path_canon, "out/a.png",
    "l'image cliquée devient l'image active (celle que l'outil édite)");
// L'image est bien poussée dans l'outil (même canal que le bouton du volet).
await flush(); await sleep(30);
assert.strictEqual(lastWin.miniPaint.opened.length, 1, "miniPaint.open appelé pour cette image");
assert.strictEqual(lastWin.miniPaint.opened[0].src.name, "a.png", "File poussé = le média cliqué");
assert.strictEqual(sendBtn.disabled, false, "bouton « Éditer » (iv.mpSend) actif pour l'image active");
ok("clic crayon → miniPaint ouvert directement (aucune vue zoom), image active = vignette cliquée");

MP.close();
await sleep(10);
imageViewerState.setState({ activeImage: null });
await sleep(10);

/* ══ 3. L'icône d'une VIDÉO ouvre toujours la vue zoom ══════════════════ */
console.log("3. Vignette vidéo → vue « affichage en grand » (comportement conservé)");
const videoCell = cellOf("out/clip.mp4");
assert.ok(videoCell, "cellule de la vidéo rendue par la grille");
const videoIcon = videoCell.querySelector(".holaf-viewer-edit-icon");
assert.strictEqual(videoIcon.getAttribute("data-holaf-action"), "zoom", "l'icône vidéo ouvre la vue zoom");
zoomCalls.length = 0;
videoIcon.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await flush(); await sleep(20);
assert.deepStrictEqual(zoomCalls, ["out/clip.mp4"], "la vue zoom est ouverte sur la vidéo");
assert.strictEqual(imageViewerState.getState().ui.view_mode, "zoom", "mode « affichage en grand »");
assert.strictEqual(zoomView.style.display, "flex", "la vue zoom est affichée");
ok("vidéo : l'icône ouvre la vue « affichage en grand » (lecture)");

/* ══ 4. Parcours miniature → affichage en grand → plein écran ═══════════ */
console.log("4. Parcours miniature → grand → plein écran");
// Retour en galerie par Échap (ferme la vue zoom ouverte).
await Nav.handleEscape(viewer);
await flush(); await sleep(20);
assert.strictEqual(imageViewerState.getState().ui.view_mode, "gallery", "retour en galerie");

// Double-clic sur une vignette → vue « affichage en grand ».
zoomCalls.length = 0;
imgCell.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
await flush(); await sleep(20);
assert.deepStrictEqual(zoomCalls, ["out/a.png"], "double-clic → vue zoom");
assert.strictEqual(imageViewerState.getState().ui.view_mode, "zoom", "mode « affichage en grand »");
assert.strictEqual(zoomView.style.display, "flex", "la vue zoom est affichée");

// Bouton plein écran de la vue zoom → plein écran (chemin conservé).
const fsBtn = zoomView.querySelector(".holaf-viewer-zoom-fullscreen-icon");
assert.ok(fsBtn, "bouton plein écran de la vue zoom présent");
fsBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await flush(); await sleep(20);
assert.strictEqual(imageViewerState.getState().ui.view_mode, "fullscreen",
    "le plein écran s'ouvre depuis la vue zoom (parcours miniature > grand > plein écran)");
assert.notStrictEqual(fsOverlay.style.display, "none", "l'overlay plein écran est affiché");

// Échap depuis le plein écran → retour à la vue zoom (vue source), puis galerie.
await Nav.handleEscape(viewer);
await flush(); await sleep(20);
assert.strictEqual(imageViewerState.getState().ui.view_mode, "zoom", "Échap → retour à la vue zoom");
ok("miniature → affichage en grand → plein écran (et retour) conservés");

// Badge « plein écran » d'une VIGNETTE → plein écran direct (entrée conservée,
// action « fullscreen » déléguée à la grille).
await Nav.handleEscape(viewer);
await flush(); await sleep(20);
assert.strictEqual(imageViewerState.getState().ui.view_mode, "gallery", "retour en galerie");
const thumbImg = imgCell.querySelector("img");
assert.ok(thumbImg, "vignette <img> rendue dans la cellule");
thumbImg.onload?.();                        // jsdom ne décode pas : on rejoue le load
const fsBadge = imgCell.querySelector(".holaf-viewer-fullscreen-icon");
assert.ok(fsBadge, "badge plein écran ajouté à la vignette au chargement");
assert.strictEqual(fsBadge.getAttribute("data-holaf-action"), "fullscreen", "le badge porte l'action « fullscreen »");
fsBadge.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await flush(); await sleep(20);
assert.strictEqual(imageViewerState.getState().ui.view_mode, "fullscreen",
    "badge de vignette → plein écran (action « fullscreen » toujours branchée)");
await Nav.handleEscape(viewer);
await flush(); await sleep(20);
ok("badge plein écran d'une vignette → plein écran direct (entrée conservée)");

/* ══ 5. Source NON éditable : la loupe garde la vue zoom ════════════════ */
console.log("5. Source sans capacité d'édition : loupe → vue zoom");
GallerySource.register("ro-test", {
    ...localSource,
    id: "ro-test",
    capabilities: Object.freeze({ ...localSource.capabilities, edit: false }),
});
GallerySource.setActive("ro-test");
// Liste modifiée (une entrée en plus) → reconstruction complète des cellules.
const RO_ITEMS = [
    ITEMS[0],
    ITEMS[1],
    { path_canon: "out/b.png", filename: "b.png", subfolder: "out", format: "PNG", mtime: 300, edit_rev: 0 },
];
imageViewerState.setState({ images: RO_ITEMS, totalCount: RO_ITEMS.length });
syncGallery(viewer, RO_ITEMS);
await sleep(30);
const roCell = cellOf("out/b.png");
assert.ok(roCell, "cellule rendue après bascule de source");
const roIcon = roCell.querySelector(".holaf-viewer-edit-icon");
assert.strictEqual(roIcon.getAttribute("data-holaf-action"), "zoom",
    "source non éditable : la loupe ouvre la vue zoom (jamais l'outil)");
assert.strictEqual(roIcon.textContent.trim(), "🔍", "icône loupe pour une source non éditable");
assert.strictEqual(roIcon.title, tkey("iv.viewImage"), "libellé « Voir l'image »");
zoomCalls.length = 0;
openCalls.length = 0;
roIcon.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await flush(); await sleep(20);
assert.deepStrictEqual(zoomCalls, ["out/b.png"], "la vue zoom s'ouvre");
assert.strictEqual(openCalls.length, 0, "AUCUN window.open (édition indisponible sur cette source)");
assert.strictEqual(pane.style.display, "none",
    "source non éditable : le panneau de l'outil est masqué (aucun bouton mort)");
GallerySource.setActive("local");
ok("source edit:false : loupe → vue zoom, panneau masqué, aucun appel outil");

console.log(`\n✅ Test galerie : crayon → éditeur direct, bouton permanent, parcours grand/plein écran conservé (${n} groupes)`);
// Sortie EXPLICITE : le cache de vignettes peut garder des timers de retry.
process.exit(0);

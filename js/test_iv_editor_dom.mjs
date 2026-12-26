// Tests jsdom du panneau de l'éditeur APRÈS LA PHASE 5 (éditeur d'images
// désactivé au profit de miniPaint) :
//   1. sur une IMAGE : le panneau ne contient PLUS l'ancienne UI (ni liste de
//      contrôles `#holaf-editor-controls-list`, ni bouton d'ajout
//      `#holaf-editor-add-btn`, ni case « comparaison »
//      `#holaf-editor-compare-check`, ni ligne `[data-ctrl-id]`, ni overlay
//      masque/crop) ; il porte le volet miniPaint (hôte + 2 boutons) ;
//   2. AUCUN bouton mort : chaque bouton du panneau est soit branché, soit
//      désactivé ET expliqué (`title`) ;
//   3. la partie VIDÉO est INTACTE : `#holaf-editor-video-section` +
//      FPS/interpolation + bouton reset ;
//   4. `load-edits` n'est JAMAIS appelé pour une image, toujours pour une vidéo ;
//   5. vidéo : FPS → `save-edits`, interpolation IA → `process-video`,
//      reset → `delete-edits` + `rollback-video`.
//
// jsdom est résolu par le loader partagé js/test_helpers/jsdom_loader.mjs ;
// introuvable = SKIP bruyant (exit 2), jamais compté PASS.
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_editor_dom");

const dom = new JSDOM(`<!doctype html><html><body>
  <div id="holaf-viewer-zoom-view"><img src="" draggable="false" /></div>
  <div id="holaf-viewer-right-column"></div>
</body></html>`, { pretendToBeVisual: true, url: "http://localhost/" });

const { window } = dom;
const { document } = window;
globalThis.window = window;
globalThis.document = document;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.Image = window.Image;
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.CustomEvent = window.CustomEvent;
globalThis.Event = window.Event;
globalThis.ResizeObserver = window.ResizeObserver;
globalThis.MouseEvent = window.MouseEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.Blob = window.Blob;
globalThis.File = window.File;
globalThis.FormData = window.FormData;
globalThis.requestAnimationFrame = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 0));

// Empêche holaf_api_compat.js de poller window.comfyAPI pendant 5 s.
window.comfyAPI = {
    app: { app: { registerExtension() {}, loadGraphData: () => {} } },
    api: { api: { api_base: "/" } },
};

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 20; i++) await Promise.resolve();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── Stubs réseau : routes /holaf/images/* (routes LOCALES) ─────────────── */
const calls = [];
let processedVideoUrl = null;
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
});
globalThis.fetch = window.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();
    calls.push({ url: u, method, init });
    if (u.includes("/minipaint/") && method === "HEAD") return new Response("", { status: 404 });
    if (u.includes("/holaf/images/load-edits")) {
        if (u.includes(".mp4")) {
            return json({
                status: "ok",
                native_fps: 24,
                edits: { v: 2, controls: [], targetFps: null, playbackRate: 1, interpolate: false, crop: null },
                processed_video_url: processedVideoUrl,
            });
        }
        return json({ status: "empty" });
    }
    if (u.includes("/holaf/images/save-edits")) return json({ status: "ok" });
    if (u.includes("/holaf/images/delete-edits")) return json({ status: "ok" });
    if (u.includes("/holaf/images/rollback-video")) return json({ status: "ok" });
    if (u.includes("/holaf/images/process-video")) {
        processedVideoUrl = "/holaf/images/processed/clip.mp4";
        return json({ status: "ok", stats: { duration: 3 } });
    }
    return json({ status: "ok" });
};

/* ── AIH : i18n réelle + ask() stubé ────────────────────────────────────── */
window.AIH = window.AIH || {};
const askCalls = [];
window.AIH.ask = async (opts) => { askCalls.push(opts); return true; };
window.AIH.Dialog = window.AIH.Dialog || { open: () => ({ el: document.createElement("div"), close() {} }) };
globalThis.AIH = window.AIH;
await import("./aih_i18n.js");
await import("./aih_strings.js");
const I18n = window.AIH.I18n;
I18n.setLocale("fr");

const { ImageEditor } = await import("./image_viewer/image_viewer_editor.js");
const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");
const { GallerySource } = await import("./image_viewer/image_viewer_source.js");
assert.strictEqual(GallerySource.activeId(), "local", "source par défaut : local");

const rightCol = document.getElementById("holaf-viewer-right-column");
const refreshed = [];
const viewer = {
    elements: { rightColumn: rightCol },
    gallery: { refreshThumbnail: (p) => refreshed.push(p) },
};
const ed = new ImageEditor(viewer);
ed.init();
assert.ok(ed.panelEl, "panneau éditeur créé");
const panel = ed.panelEl;

const IMAGE = { path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, edit_rev: 1 };
const VIDEO = { path_canon: "out/clip.mp4", filename: "clip.mp4", format: "MP4", mtime: 20, edit_rev: 0 };

/* ─── 1. IMAGE : le panneau ne porte plus l'ancienne UI ─────────────────── */
console.log("1. Panneau IMAGE = miniPaint (plus d'ancienne UI)");
calls.length = 0;
imageViewerState.setState({ images: [IMAGE], totalCount: 1, activeImage: IMAGE, ui: { view_mode: "zoom" } });
await flush(); await flush();

assert.notStrictEqual(panel.style.display, "none", "panneau affiché en vue zoom");
// Ancienne UI image : RETIRÉE (mutant M24 : tout retour de l'ancien éditeur).
assert.strictEqual(panel.querySelector("#holaf-editor-controls-list"), null,
    "plus de liste de contrôles (#holaf-editor-controls-list)");
assert.strictEqual(panel.querySelector("#holaf-editor-add-btn"), null,
    "plus de bouton d'ajout de contrôle (#holaf-editor-add-btn)");
assert.strictEqual(panel.querySelector("#holaf-editor-compare-check"), null,
    "plus de case « comparaison » (#holaf-editor-compare-check)");
assert.strictEqual(panel.querySelectorAll("[data-ctrl-id]").length, 0, "aucune ligne [data-ctrl-id]");
assert.strictEqual(panel.querySelectorAll("[data-zone]").length, 0, "aucun slider zonal");
assert.strictEqual(panel.querySelectorAll("[data-mask-id]").length, 0, "aucune ligne de masque");
assert.strictEqual(panel.querySelector("[data-crop-row]"), null, "aucune ligne de recadrage");
// Le volet miniPaint est bien là, monté DANS le panneau.
const mpSection = panel.querySelector("#holaf-editor-minipaint-section");
assert.ok(mpSection, "volet miniPaint monté dans le panneau");
assert.ok(panel.querySelector("#holaf-editor-minipaint-btn"), "bouton « Envoyer vers l'outil » présent");
assert.ok(panel.querySelector("#holaf-editor-minipaint-reset-btn"), "bouton « Réinitialiser la version éditée » présent");
ok("image : ni liste/ajout/comparaison, ni [data-ctrl-id]/masque/crop — volet miniPaint présent");

/* ─── 2. Aucun overlay d'édition, aucun appel load-edits ────────────────── */
console.log("2. Aucun overlay masque/crop, aucun load-edits pour une image");
assert.strictEqual(document.getElementById("holaf-mask-overlay"), null, "aucun overlay de masque");
assert.strictEqual(document.getElementById("holaf-crop-overlay"), null, "aucun overlay de recadrage");
assert.strictEqual(document.getElementById("holaf-compare-canvas"), null, "aucun canvas de comparaison");
assert.ok(!calls.some((c) => c.url.includes("load-edits")),
    "load-edits JAMAIS appelé pour une image (les .edt sont rendus par le serveur)");
// La section vidéo reste masquée pour une image.
assert.strictEqual(panel.querySelector("#holaf-editor-video-section").style.display, "none",
    "section vidéo masquée pour une image");
ok("image : aucun overlay masque/crop/comparaison, aucun load-edits, section vidéo masquée");

/* ─── 3. Aucun bouton mort ──────────────────────────────────────────────── */
console.log("3. Aucun bouton mort dans le panneau");
{
    const buttons = Array.from(panel.querySelectorAll("button"));
    assert.ok(buttons.length > 0, "le panneau porte des boutons");
    for (const btn of buttons) {
        if (btn.disabled) {
            assert.ok((btn.title || "").length > 0,
                `bouton désactivé sans explication : ${btn.id || btn.textContent}`);
            assert.ok((btn.getAttribute("aria-label") || "").length > 0,
                `bouton désactivé sans aria-label : ${btn.id || btn.textContent}`);
        } else {
            assert.strictEqual(typeof btn.onclick, "function",
                `bouton actif sans handler : ${btn.id || btn.textContent}`);
        }
    }
}
ok("chaque bouton du panneau est branché, ou désactivé ET expliqué (title + aria-label)");

/* ─── 4. VIDÉO : section + FPS → save-edits, RIFE → process-video ───────── */
console.log("4. Vidéo : section intacte, FPS → save-edits, interpolation → process-video");
calls.length = 0;
imageViewerState.setState({ images: [IMAGE, VIDEO], totalCount: 2, activeImage: VIDEO, ui: { view_mode: "zoom" } });
await flush(); await flush();

assert.ok(calls.some((c) => c.url.includes("/holaf/images/load-edits") && c.url.includes("clip.mp4")),
    "load-edits APPELÉ pour une vidéo (cadence native + rendu RIFE + .edt)");
const videoSection = panel.querySelector("#holaf-editor-video-section");
assert.ok(videoSection, "section vidéo présente");
assert.strictEqual(videoSection.style.display, "block", "section vidéo AFFICHÉE pour une vidéo");
const fpsInput = videoSection.querySelector("#holaf-editor-fps-input");
const fpsSlider = videoSection.querySelector("#holaf-editor-fps-slider");
const interp = videoSection.querySelector("#holaf-editor-interpolate-check");
assert.ok(fpsInput && fpsSlider && interp, "contrôles FPS + interpolation présents");
assert.strictEqual(ed.nativeFps, 24, "cadence native lue depuis load-edits");
assert.strictEqual(String(fpsInput.value), "24", "FPS affiché = cadence native");

// FPS : 24 → 48 puis auto-save débouncé (500 ms) → POST /holaf/images/save-edits.
calls.length = 0;
fpsSlider.value = "48";
fpsSlider.dispatchEvent(new window.Event("input", { bubbles: true }));
assert.strictEqual(ed.currentState.targetFps, 48, "targetFps mis à jour par le slider");
await sleep(750); await flush();
assert.ok(calls.some((c) => c.method === "POST" && c.url === "/holaf/images/save-edits"),
    "FPS → POST /holaf/images/save-edits (M25 : la vidéo perdrait sa cadence sinon)");
// Une cadence ≠ cadence native demande un RE-TIMING (rendu) : process-video.
assert.ok(calls.some((c) => c.method === "POST" && c.url === "/holaf/images/process-video"),
    "cadence ≠ native → POST /holaf/images/process-video (rendu de la vidéo)");
ok("vidéo : FPS 24 → 48 → save-edits puis process-video (re-timing)");

// Interpolation IA (RIFE) : case cochée → FPS ×2 + nouveau process-video.
calls.length = 0;
interp.checked = true;
interp.dispatchEvent(new window.Event("change", { bubbles: true }));
assert.strictEqual(ed.currentState.interpolate, true, "interpolate activé");
assert.strictEqual(ed.currentState.targetFps, 48, "FPS porté à 2× la cadence native");
await sleep(750); await flush();
assert.ok(calls.some((c) => c.method === "POST" && c.url === "/holaf/images/save-edits"),
    "interpolation → save-edits");
assert.ok(calls.some((c) => c.method === "POST" && c.url === "/holaf/images/process-video"),
    "interpolation IA → POST /holaf/images/process-video (M25/M26 : sinon la vidéo est morte)");
ok("vidéo : interpolation IA → save-edits + process-video déclenchés");

/* ─── 5. Reset vidéo : delete-edits + rollback-video ────────────────────── */
console.log("5. Reset vidéo : delete-edits + rollback-video");
calls.length = 0;
askCalls.length = 0;
const resetBtn = panel.querySelector("#holaf-editor-reset-btn");
assert.ok(resetBtn, "bouton reset présent");
assert.strictEqual(resetBtn.disabled, false, "bouton reset actif");
resetBtn.onclick();
await sleep(50); await flush();
assert.strictEqual(askCalls.length, 1, "confirmation demandée (AIH.ask)");
assert.ok(calls.some((c) => c.method === "POST" && c.url === "/holaf/images/delete-edits"),
    "reset → POST /holaf/images/delete-edits (M26)");
assert.ok(calls.some((c) => c.method === "POST" && c.url === "/holaf/images/rollback-video"),
    "reset d'une vidéo traitée → POST /holaf/images/rollback-video (retour à l'original)");
assert.ok(refreshed.includes("out/clip.mp4"), "la vignette de la vidéo est rafraîchie");
ok("reset vidéo : confirmation → delete-edits + rollback-video + vignette rafraîchie");

/* ─── 6. Le code de l'ancien éditeur dort (pas de bouton mort) ──────────── */
console.log("6. Ancien éditeur image : code dormant, inatteignable depuis le DOM");
assert.strictEqual(typeof ed._renderControlsList, "function", "rendu de liste conservé (dormant)");
assert.strictEqual(typeof ed._addControl, "function", "ajout de contrôle conservé (dormant)");
// Dormant ≠ cassé : sans conteneur, le rendu de liste ne lève pas.
assert.doesNotThrow(() => ed._renderControlsList(), "_renderControlsList sans conteneur : no-op");
// Aucun point d'entrée DOM ne réveille l'ancien chemin : pas de #holaf-editor-add-btn.
assert.strictEqual(panel.querySelector("#holaf-editor-add-btn"), null, "aucun point d'entrée vers l'ancien picker");
ok("_renderControlsList/_addControl dormants, aucun point d'entrée DOM");

console.log(`\n✅ Test jsdom éditeur (phase 5 : panneau image = miniPaint, vidéo intacte) : ${n} groupes PASSENT`);

dom.window.close();
process.exit(0);

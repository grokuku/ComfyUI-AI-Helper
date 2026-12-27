// Test jsdom — PHASES 2 ET 3 de la bascule de l'éditeur d'images vers miniPaint.
// Usage : node js/test_iv_minipaint.mjs
//
// Verrouille le volet « Outil externe » de la visionneuse du pack
// (js/image_viewer/image_viewer_minipaint.js) :
//   1. le volet est monté DANS le panneau de l'éditeur ; ses deux libellés
//      viennent de l'i18n FR/EN et ne portent AUCUN emoji (mutant M10) ;
//   2. vendor miniPaint ABSENT (HEAD /minipaint/ → 404) : le bouton
//      « Éditer » (clé iv.mpSend) est DÉSACTIVÉ et EXPLIQUÉ (title + aria-label)
//      — jamais un bouton mort (mutant M6) ;
//   3. clic : UN `window.open('/minipaint/?lang=…', 'aih_minipaint_editor', dims)`
//      — nom de fenêtre FIXE (M8) et locale « en » → « en-gb » (M7) ;
//   4. l'image est poussée par l'API JS (`miniPaint.open(file, {name})`) après
//      UN fetch same-origin de `/holaf/images/full` — jamais `/view`, jamais
//      une URL cross-origin (M9), et AUCUN appel load-edits/save-edits ;
//   5. `window.open` → null : repli sur l'overlay iframe SANDBOXÉ (same-origin) ;
//   6. surveillance : document neuf (F5) → hook `on_save` réinstallé + image
//      repoussée ; fenêtre fermée → minuteur arrêté ;
//   7. `on_save` → `POST /holaf/images/edition` (multipart : path_canon, ext,
//      data, project) ; l'image passe à has_edition=1 avec edit_rev
//      incrémenté, la vignette est rafraîchie ; échec HTTP → promesse REJETÉE ;
//   8. « Réinitialiser la version éditée » : désactivé + expliqué sans
//      édition, sinon `DELETE /holaf/images/edition` puis has_edition=0 ;
//   9. cache-buster : `?mtime=<hash>_<edit_rev>` pour la vignette ET le plein
//      média (mutant M13).
//
// jsdom est résolu par le loader partagé ; introuvable = SKIP bruyant (exit 2).
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_minipaint");
const HERE = dirname(fileURLToPath(import.meta.url));
const PACK = resolve(HERE, "..");

const dom = new JSDOM(`<!doctype html><html><body>
  <div id="holaf-viewer-right-column"></div>
</body></html>`, { pretendToBeVisual: true, url: "http://localhost/" });

const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.localStorage = window.localStorage;
globalThis.MouseEvent = window.MouseEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.Blob = window.Blob;
globalThis.File = window.File;
globalThis.FormData = window.FormData;
globalThis.HTMLElement = window.HTMLElement;
globalThis.CustomEvent = window.CustomEvent;
globalThis.Image = window.Image;
globalThis.ResizeObserver = window.ResizeObserver;

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const flush = () => new Promise((r) => setTimeout(r, 0));

/* ── i18n réelle (dictionnaires FR/EN du pack) ──────────────────────────── */
await import("./aih_i18n.js");
await import("./aih_strings.js");
assert.ok(window.AIH && window.AIH.I18n, "AIH.I18n disponible");
const I18n = window.AIH.I18n;
const tkey = (k, p) => I18n.t(k, p);

/* ── Stubs réseau ───────────────────────────────────────────────────────── */
let calls = [];
let vendorStatus = 404;          // HEAD /minipaint/ : absent par défaut
let editionResponse = null;      // { status, body } surchargeable
let projectStatus = 404;
let imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
let imageType = "image/png";

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    blob: async () => new window.Blob([JSON.stringify(body || {})], { type: "application/json" }),
    text: async () => JSON.stringify(body || {}),
  };
}

globalThis.fetch = window.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || "GET").toUpperCase();
  calls.push({ url: u, method, init });
  if (u === "/minipaint/" && method === "HEAD") {
    return jsonRes(vendorStatus, {});
  }
  if (u.includes("/holaf/images/project")) {
    if (projectStatus !== 200) return jsonRes(projectStatus, { status: "error", code: "project_absent" });
    return jsonRes(200, { info: {}, layers: [{ id: 1, name: "layer" }] });
  }
  if (u.includes("/holaf/images/full")) {
    return {
      ok: true,
      status: 200,
      blob: async () => new window.Blob([imageBytes], { type: imageType }),
      json: async () => ({}),
      text: async () => "",
    };
  }
  if (u.includes("/holaf/images/edition")) {
    const resp = editionResponse || { status: 200, body: { status: "ok", edit_rev: 1, has_edition: 1 } };
    return jsonRes(resp.status, resp.body);
  }
  return jsonRes(404, { status: "error" });
};

/* ── Fenêtre d'édition simulée (window.open) ────────────────────────────── */
const openCalls = [];
let openReturns = "window";   // 'window' | null
let lastWin = null;

window.open = (url, name, features) => {
  openCalls.push({ url, name, features });
  if (openReturns === null) return null;
  const api = {
    opened: [],
    on_save: null,
    async open(src, opts) { api.opened.push({ src, opts }); },
    exportCalls: 0,
    export() {
      api.exportCalls++;
      return Promise.resolve(new window.Blob([JSON.stringify({ info: {}, layers: [] })], { type: "application/json" }));
    },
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

/* ── Modules du pack ────────────────────────────────────────────────────── */
const MP = await import("./image_viewer/image_viewer_minipaint.js");
const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");

const state = MP.minipaintState;

/* ══ 0. i18n : clés présentes, FR/EN symétriques, AUCUN emoji ══════════ */
console.log("0. i18n du volet");
const EMOJI_RX = /\p{Extended_Pictographic}/u;
const MP_KEYS = ["iv.mpSend", "iv.mpReset", "iv.mpUnavailable", "iv.mpBlocked"];
for (const loc of ["fr", "en"]) {
  I18n.setLocale(loc);
  for (const k of MP_KEYS) {
    const v = tkey(k);
    assert.notStrictEqual(v, k, `clé i18n manquante (${loc}) : ${k}`);
    assert.ok(!EMOJI_RX.test(v), `emoji interdit dans « ${k} » (${loc}) : ${v}`);
  }
}
// Toutes les clés iv.mp* (libellés + messages) sont sans emoji et non vides.
const stringsSrc = readFileSync(join(PACK, "js/aih_strings.js"), "utf8");
const mpKeyLines = stringsSrc.split("\n").filter((l) => /^\s*"iv\.mp[A-Za-z]*"\s*:/.test(l));
assert.ok(mpKeyLines.length >= 26, `clés iv.mp* attendues (FR+EN) : ${mpKeyLines.length}`);
for (const line of mpKeyLines) {
  assert.ok(!EMOJI_RX.test(line), `emoji dans une chaîne iv.mp* : ${line}`);
}
ok("clés iv.mpSend / iv.mpReset / iv.mpUnavailable / iv.mpBlocked présentes (FR+EN), sans emoji");

// Libellé COURT à un seul mot : « Éditer » / « Edit » (jamais un libellé long).
I18n.setLocale("fr");
assert.strictEqual(tkey("iv.mpSend"), "Éditer", "libellé FR du bouton = « Éditer »");
I18n.setLocale("en");
assert.strictEqual(tkey("iv.mpSend"), "Edit", "libellé EN du bouton = « Edit »");
for (const loc of ["fr", "en"]) {
  I18n.setLocale(loc);
  const label = tkey("iv.mpSend").trim();
  assert.strictEqual(label.split(/\s+/).length, 1, `libellé du bouton = UN SEUL mot (${loc}) : ${label}`);
  assert.ok(!EMOJI_RX.test(label), `aucun emoji dans le libellé du bouton (${loc})`);
}
I18n.setLocale("fr");
ok("libellé du bouton court : « Éditer » (FR) / « Edit » (EN)");

/* ══ 1. Volet monté DANS le panneau de l'éditeur + vendor absent ════════ */
console.log("1. Volet « Outil externe » (vendor absent)");
I18n.setLocale("fr");
vendorStatus = 404;

const { ImageEditor } = await import("./image_viewer/image_viewer_editor.js");
const viewer = { gallery: null, zoomViewState: null, elements: {} };
const ed = new ImageEditor(viewer);
ed.createPanel();
await flush(); // sonde HEAD /minipaint/ → 404

const pane = document.getElementById("holaf-viewer-editor-pane");
const section = document.getElementById("holaf-editor-minipaint-section");
assert.ok(pane && section, "le volet miniPaint est dans le panneau de l'éditeur");
assert.ok(pane.contains(section), "le volet appartient bien à #holaf-viewer-editor-pane");
// Inséré AVANT la section vidéo (ordre du panneau).
const videoSection = document.getElementById("holaf-editor-video-section");
assert.ok(
  section.compareDocumentPosition(videoSection) & window.Node.DOCUMENT_POSITION_FOLLOWING,
  "le volet est inséré avant la section vidéo"
);

const sendBtn = document.getElementById("holaf-editor-minipaint-btn");
const resetBtn = document.getElementById("holaf-editor-minipaint-reset-btn");
assert.ok(sendBtn && resetBtn, "les deux boutons du volet existent");
assert.strictEqual(sendBtn.textContent.trim(), tkey("iv.mpSend"), "libellé du bouton = iv.mpSend");
assert.strictEqual(resetBtn.textContent.trim(), tkey("iv.mpReset"), "libellé du reset = iv.mpReset");

// Une image active ne suffit PAS : le vendor est absent → bouton désactivé + expliqué.
imageViewerState.setState({
  images: [{ path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, edit_rev: 2 }],
  activeImage: { path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, edit_rev: 2 },
});
MP.refreshButtons();
assert.strictEqual(state.vendor, "absent", "vendor détecté absent (HEAD /minipaint/ → 404)");
assert.strictEqual(sendBtn.disabled, true, "M6 : bouton DÉSACTIVÉ sans vendor");
assert.strictEqual(sendBtn.title, tkey("iv.mpUnavailable"), "raison affichée dans le title");
assert.ok(sendBtn.getAttribute("aria-label").includes(tkey("iv.mpUnavailable")), "raison aussi en aria-label");
// Le reset est désactivé aussi (aucune édition + vendor absent).
assert.strictEqual(resetBtn.disabled, true, "reset désactivé sans version éditée");
// Le clic sur un bouton désactivé n'ouvre rien.
openCalls.length = 0;
MP.openForCurrentImage();
assert.strictEqual(openCalls.length, 0, "aucune fenêtre ouverte sans vendor");
assert.strictEqual(document.getElementById("holaf-minipaint-overlay"), null, "aucun overlay ouvert sans vendor");
ok("volet monté dans le panneau, bouton désactivé + expliqué sans vendor (M6)");

/* ══ 2. Vendor présent : bouton actif + ouverture de la fenêtre ═════════ */
console.log("2. Ouverture dans une nouvelle fenêtre");
vendorStatus = 200;
vendorStatus = 200;
assert.strictEqual(await MP.probeVendor(), "ok", "vendor détecté présent");
assert.strictEqual(sendBtn.disabled, false, "bouton actif quand le vendor est servi");

// Locale « en » → « en-gb » (miniPaint n'a pas de dictionnaire « en »).
I18n.setLocale("en");
assert.strictEqual(MP.minipaintLang(), "en-gb", "M7 : locale en → en-gb");
assert.strictEqual(MP.minipaintLang("fr"), "fr", "locale fr → fr");
assert.strictEqual(MP.minipaintLang("en-US"), "en-gb", "en-US → en-gb");
assert.strictEqual(MP.minipaintOpenUrl(), "/minipaint/?lang=en-gb", "URL d'ouverture");

openCalls.length = 0;
calls = [];
assert.strictEqual(MP.openForCurrentImage(), true, "ouverture acceptée");
assert.strictEqual(openCalls.length, 1, "EXACTEMENT un window.open");
assert.strictEqual(openCalls[0].url, "/minipaint/?lang=en-gb", "?lang=en-gb dans l'URL");
assert.strictEqual(openCalls[0].name, "aih_minipaint_editor", "M8 : nom de cible FIXE");
assert.ok(/width=\d+/.test(openCalls[0].features), "dimensions de la fenêtre transmises");
assert.strictEqual(state.mode, "fenetre", "mode fenêtre");
ok("clic → 1 window.open('/minipaint/?lang=en-gb', 'aih_minipaint_editor', dims) (M7, M8)");

/* ══ 3. Pousser l'image : API JS + fetch same-origin ════════════════════ */
console.log("3. Pousser l'image dans l'outil");
await flush(); await flush(); await flush();
const fullFetches = calls.filter((c) => c.url.includes("/holaf/images/full"));
assert.strictEqual(fullFetches.length, 1, "UN fetch de l'image");
const fullUrl = new URL(fullFetches[0].url);
assert.strictEqual(fullUrl.origin, "http://localhost", "M9 : URL SAME-ORIGIN");
assert.strictEqual(fullUrl.pathname, "/holaf/images/full", "M9 : /holaf/images/full (jamais /view)");
assert.strictEqual(fullUrl.searchParams.get("path_canon"), "out/img.png");
assert.strictEqual(fullUrl.searchParams.get("mtime"), "10_2", "M13 : buster mtime_edit_rev");
assert.ok(!calls.some((c) => /load-edits|save-edits|delete-edits/.test(c.url)),
  "AUCUN appel load-edits / save-edits / delete-edits");
assert.ok(!calls.some((c) => c.url.includes("/view")), "jamais la route ComfyUI /view");
const api = lastWin.miniPaint;
assert.strictEqual(api.opened.length, 1, "miniPaint.open appelé une fois");
assert.strictEqual(api.opened[0].src.name, "img.png", "File nommé d'après le média (extension du type réel)");
assert.strictEqual(typeof api.opened[0].src.size, "number", "un File (pas une URL) est poussé");
assert.strictEqual(api.on_save, MP.minipaintSaveHook, "hook on_save installé (référence stable)");
ok("1 fetch same-origin /holaf/images/full → File → miniPaint.open(file, {name}) (M9)");

/* ══ 4. Surveillance : F5 → hook réinstallé + image repoussée ═══════════ */
console.log("4. Surveillance de la fenêtre");
MP.setWatchMs(5);
calls = [];
lastWin.document = { marker: 2 };          // document NEUF (fenêtre rechargée)
lastWin.miniPaint.on_save = null;          // le hook est perdu avec le document
state.pushed = false;
assert.strictEqual(MP.watchTick(), true, "tick : API prête");
await flush(); await flush();
assert.strictEqual(lastWin.miniPaint.on_save, MP.minipaintSaveHook, "hook RÉINSTALLÉ après rechargement");
assert.strictEqual(calls.filter((c) => c.url.includes("/holaf/images/full")).length, 1,
  "image repoussée après rechargement");

// Fenêtre fermée → minuteur arrêté, état remis à zéro.
assert.ok(state.timer, "un minuteur de surveillance tourne");
lastWin.closed = true;
assert.strictEqual(MP.watchTick(), false, "tick : fenêtre fermée → arrêt");
assert.strictEqual(state.timer, null, "minuteur arrêté (aucun timer orphelin)");
assert.strictEqual(state.open, false, "session fermée");
ok("F5 → hook réinstallé + image repoussée ; fermeture → minuteur arrêté");

/* ══ 5. Retour de l'outil : on_save → POST /holaf/images/edition ════════ */
console.log("5. Retour local (on_save)");
I18n.setLocale("fr");
openCalls.length = 0; calls = [];
MP.openForCurrentImage();
await flush(); await flush();
const api2 = lastWin.miniPaint;
calls = [];
let refreshed = [];
viewer.gallery = { refreshThumbnail: (p) => refreshed.push(p) };

editionResponse = { status: 200, body: { status: "ok", edit_rev: 5, has_edition: 1, project: true } };
const saved = await MP.minipaintSaveHook({
  blob: new window.Blob([imageBytes], { type: "image/png" }),
  name: "img.png",
});
assert.strictEqual(saved.edit_rev, 5, "réponse serveur relayée");
const posts = calls.filter((c) => c.method === "POST" && c.url === "/holaf/images/edition");
assert.strictEqual(posts.length, 1, "UN POST /holaf/images/edition");
assert.strictEqual(posts[0].init.credentials, "same-origin", "requête same-origin");
const fd = posts[0].init.body;
assert.ok(fd instanceof window.FormData, "corps multipart (FormData)");
assert.strictEqual(fd.get("path_canon"), "out/img.png", "path_canon transmis");
assert.strictEqual(fd.get("ext"), ".png", "ext transmis");
const dataPart = fd.get("data");
assert.ok(dataPart && dataPart.size > 0, "part « data » non vide");
assert.ok(fd.get("project"), "projet à calques joint (part optionnelle)");
assert.ok(!calls.some((c) => /load-edits|save-edits/.test(c.url)), "aucun appel .edt");

// Retour LOCAL : l'image porte la version éditée + révision incrémentée.
const stAfter = imageViewerState.getState();
const imgAfter = stAfter.images.find((i) => i.path_canon === "out/img.png");
assert.strictEqual(imgAfter.has_edition, 1, "has_edition=1 sur l'image");
assert.strictEqual(imgAfter.edit_rev, 5, "edit_rev mis à jour");
assert.strictEqual(stAfter.activeImage.has_edition, 1, "l'image active suit");
assert.deepStrictEqual(refreshed, ["out/img.png"], "vignette rafraîchie");
assert.strictEqual(resetBtn.disabled, false, "reset devient actif dès qu'une édition existe");
ok("on_save → POST multipart /holaf/images/edition, état local mis à jour, vignette rafraîchie");

/* ══ 6. Échec d'enregistrement → promesse REJETÉE ══════════════════════ */
console.log("6. Échec d'enregistrement");
editionResponse = { status: 500, body: { status: "error", error: "disque plein" } };
let rejected = null;
try {
  await MP.minipaintSaveHook({ blob: new window.Blob([imageBytes], { type: "image/png" }), name: "img.png" });
} catch (e) { rejected = e; }
assert.ok(rejected instanceof Error, "la promesse du hook est REJETÉE (document non enregistré)");
assert.ok(/disque plein/.test(rejected.message), "message serveur relayé");
editionResponse = null;
// Blob de type refusé → refus AVANT tout appel réseau.
calls = [];
let rejected2 = null;
try {
  await MP.minipaintSaveHook({ blob: new window.Blob([imageBytes], { type: "image/gif" }), name: "img.gif" });
} catch (e) { rejected2 = e; }
assert.ok(rejected2 instanceof Error, "format non pris en charge → rejet");
assert.strictEqual(calls.filter((c) => c.url.includes("/edition")).length, 0, "aucun appel réseau sur format refusé");
ok("échec HTTP → promesse rejetée ; format refusé → refus avant réseau");

/* ══ 7. Réinitialiser la version éditée ═════════════════════════════════ */
console.log("7. Réinitialiser la version éditée");
window.AIH.ask = async () => true;   // confirmation acceptée
calls = [];
editionResponse = { status: 200, body: { status: "ok", has_edition: 0, edit_rev: 6 } };
assert.strictEqual(await MP.resetEdition(), true, "reset accepté");
const dels = calls.filter((c) => c.method === "DELETE" && c.url === "/holaf/images/edition");
assert.strictEqual(dels.length, 1, "UN DELETE /holaf/images/edition");
assert.strictEqual(JSON.parse(dels[0].init.body).path_canon, "out/img.png", "path_canon dans le corps");
const stReset = imageViewerState.getState();
assert.strictEqual(stReset.images.find((i) => i.path_canon === "out/img.png").has_edition, 0, "has_edition=0");
assert.strictEqual(stReset.images.find((i) => i.path_canon === "out/img.png").edit_rev, 6, "edit_rev incrémenté");
assert.strictEqual(resetBtn.disabled, true, "reset redevient désactivé (aucune édition)");
assert.strictEqual(resetBtn.title, tkey("iv.mpResetNone"), "raison expliquée");
// Confirmation refusée → aucun appel réseau.
calls = [];
window.AIH.ask = async () => false;
imageViewerState.setState({
  images: [{ path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, has_edition: 1, edit_rev: 6 }],
  activeImage: { path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, has_edition: 1, edit_rev: 6 },
});
assert.strictEqual(await MP.resetEdition(), false, "confirmation refusée → rien");
assert.strictEqual(calls.filter((c) => c.url.includes("/edition")).length, 0, "aucun DELETE sans confirmation");
window.AIH.ask = async () => true;
editionResponse = null;
ok("reset : confirmation, DELETE /holaf/images/edition, has_edition=0 + edit_rev, bouton ré-expliqué");

/* ══ 8. Repli si window.open rend null : overlay iframe sandboxé ════════ */
console.log("8. Repli overlay (fenêtre bloquée)");
MP.close();
imageViewerState.setState({
  images: [{ path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, edit_rev: 7 }],
  activeImage: { path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, edit_rev: 7 },
});
openReturns = null;
calls = [];
assert.strictEqual(MP.openForCurrentImage(), true, "repli accepté (jamais d'échec sec)");
const overlay = document.getElementById("holaf-minipaint-overlay");
const frame = document.getElementById("holaf-minipaint-frame");
assert.ok(overlay && frame, "overlay de repli créé");
assert.strictEqual(overlay.style.display, "flex", "overlay visible");
const sandbox = frame.getAttribute("sandbox");
assert.ok(sandbox && sandbox.includes("allow-same-origin"), "iframe same-origin (API JS requise)");
assert.ok(sandbox.includes("allow-scripts"), "iframe autorisé à exécuter le bundle");
assert.ok(sandbox.includes("allow-downloads"), "iframe autorisé à télécharger");
assert.ok(sandbox.includes("allow-modals"), "iframe autorisé à alerter");
assert.notStrictEqual(sandbox, "allow-same-origin allow-scripts allow-same-origin", "pas de doublon");
assert.strictEqual(frame.getAttribute("src"), "/minipaint/?lang=fr", "iframe monté sur /minipaint/ (langue)");
assert.strictEqual(state.mode, "overlay", "mode overlay");

// `load` de l'iframe : hook + image poussée dans l'iframe.
const frameApi = {
  opened: [],
  on_save: null,
  async open(src, opts) { frameApi.opened.push({ src, opts }); },
};
Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => ({ miniPaint: frameApi }) });
Object.defineProperty(frame, "src", { configurable: true, get: () => "/minipaint/?lang=fr" });
calls = [];
frame.dispatchEvent(new window.Event("load"));
await flush(); await flush();
assert.strictEqual(frameApi.on_save, MP.minipaintSaveHook, "hook installé dans l'iframe");
assert.strictEqual(frameApi.opened.length, 1, "image poussée dans l'iframe");
assert.strictEqual(calls.filter((c) => c.url.includes("/holaf/images/full")).length, 1, "fetch unique de l'image");
openReturns = "window";
MP.close();
assert.strictEqual(overlay.style.display, "none", "overlay masqué à la fermeture");
ok("window.open null → overlay iframe sandboxé + hook + push (jamais d'échec sec)");

/* ══ 9. Ré-édition : le PROJET À CALQUES est la source ═════════════════ */
console.log("9. Ré-édition depuis le projet à calques");
const itemWithEdition = { path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10, has_edition: 1, edit_rev: 7 };
projectStatus = 200;
calls = [];
const srcProject = await MP.fetchSource(itemWithEdition);
assert.strictEqual(srcProject.project, true, "projet JSON retenu quand une édition existe");
assert.strictEqual(srcProject.blob.name, "img.json", "nom .json (miniPaint détecte le projet)");
assert.strictEqual(calls.filter((c) => c.url.includes("/holaf/images/project")).length, 1, "1 GET /project");
assert.strictEqual(calls.filter((c) => c.url.includes("/holaf/images/full")).length, 0,
  "aucune image téléchargée quand le projet est disponible");
// Projet absent (404) → repli silencieux sur l'image.
projectStatus = 404;
calls = [];
const srcFallback = await MP.fetchSource(itemWithEdition);
assert.strictEqual(srcFallback.project, false, "404 project_absent → repli sur l'image");
assert.strictEqual(calls.filter((c) => c.url.includes("/holaf/images/full")).length, 1, "image de repli");
// Sans édition : AUCUN appel /project (pas de 404 inutile).
calls = [];
await MP.fetchSource({ path_canon: "out/img.png", filename: "img.png", format: "PNG", mtime: 10 });
assert.strictEqual(calls.filter((c) => c.url.includes("/holaf/images/project")).length, 0,
  "pas de requête /project sans version éditée");
ok("ré-édition : GET /project d'abord, repli image sur 404, aucun appel inutile");

/* ══ 10. Cache-buster versionné (vignette ET plein média) ══════════════ */
console.log("10. Cache-buster ?mtime=<hash>_<edit_rev>");
const { GallerySource } = await import("./image_viewer/image_viewer_source.js");
const local = GallerySource.active();
const imgRev = { path_canon: "p/img.png", filename: "img.png", subfolder: "s", thumb_hash: "H", mtime: 10, edit_rev: 4 };
const thumbUrl = new URL(local.buildThumbnailUrl(imgRev));
assert.strictEqual(thumbUrl.searchParams.get("mtime"), "H_4", "M13 : vignette ?mtime=<hash>_<rev>");
const fullUrl2 = new URL(local.resolveMediaUrl(imgRev));
assert.strictEqual(fullUrl2.searchParams.get("mtime"), "10_4", "M13 : plein média ?mtime=<mtime>_<rev>");
// Sans révision (média jamais édité), le cache-buster reste EXACTEMENT l'ancien.
const noRev = new URL(local.buildThumbnailUrl({ path_canon: "p/img.png", filename: "img.png", subfolder: "s", thumb_hash: "H", mtime: 10 }));
assert.strictEqual(noRev.searchParams.get("mtime"), "H", "non-régression : buster inchangé sans edit_rev");
const noRevFull = new URL(local.resolveMediaUrl({ path_canon: "p/img.png", mtime: 10 }));
assert.strictEqual(noRevFull.searchParams.get("mtime"), "10", "non-régression : /full inchangé sans edit_rev");
// Une nouvelle révision change l'URL (invalidation du cache « immutable »).
const thumbUrlB = new URL(local.buildThumbnailUrl({ ...imgRev, edit_rev: 5 }));
assert.notStrictEqual(thumbUrlB.href, thumbUrl.href, "edit_rev+1 → URL de vignette différente");
ok("vignette ET /full portent ?mtime=<hash>_<edit_rev> (M13), inchangés sans édition");

/* ══ 11. La grille tient compte de has_edition ═════════════════════════ */
console.log("11. Pastille de la grille");
const gallerySrc = readFileSync(join(PACK, "js/image_viewer/image_viewer_gallery.js"), "utf8");
assert.ok(/image\.has_edit_file \|\| image\.has_edition/.test(gallerySrc),
  "la pastille « édition » de la grille accepte has_edition (version éditée miniPaint)");
ok("la pastille de la grille accepte has_edition");

console.log(`\n✅ Test jsdom miniPaint (phases 2 et 3) : TOUS LES TESTS PASSENT (${n} groupes)`);

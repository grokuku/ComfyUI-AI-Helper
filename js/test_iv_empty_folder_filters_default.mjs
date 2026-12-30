// Test de RÉGRESSION — issue #1 « gallery show empty when launched » du pack.
// Usage : node js/test_iv_empty_folder_filters_default.mjs
//
// BUG RÉEL : sur une installation NEUVE, la galerie LOCALE était VIDE au
// lancement. Chaîne : holaf_config.py lisait `folder_filters` avec
// fallback='[]' → la clé absente de config.ini donnait `[]` → le JS recevait
// `[]` → `hasSavedFolderFilters = true` → AUCUNE case cochée → court-circuit
// « tous décochés » → 0 image (et backend `1 = 0`). Aggravant : le premier
// `show()` écrivait `folder_filters = "[]"` dans config.ini avant même que la
// liste des dossiers soit chargée (empoisonnement définitif).
//
// SÉMANTIQUE VERROUILLÉE (tri-état, décision utilisateur) :
//   clé ABSENTE / null  → « jamais choisi » → toutes les cases cochées, TOUT
//                          est affiché (requête avec `folder_filters: null`) ;
//   `[]` (bouton Aucun) → « tout décoché »  → zéro image, aucune requête,
//                          placeholder « aucune image ne correspond ».
//   `[]` N'EST JAMAIS normalisé en null (ni côté JS, ni côté backend).
//
// CE QUE CE TEST VERROUILLE (sans réseau, fetch stubé) :
//   1. install neuve (clé ABSENTE) → null → toutes les cases cochées (root
//      compris) + toutes les images rendues ;
//   2. `folder_filters = "[]"` → aucune case cochée, ZÉRO requête de liste,
//      zéro image, placeholder affiché, `[]` conservé ;
//   3. anti-empoisonnement : panneau sans listes de dossiers chargées →
//      `_saveCurrentFilterState()` n'écrit JAMAIS `folder_filters: []`
//      (le POST save-settings porte `folder_filters: null` = « pas de filtre ») ;
//   4. « Tout » → toutes les cases recochées (root compris) + images + liste
//      complète persistée ;
//   5. finition : liste de dossiers VIDE → message « Aucun dossier. »
//      (parité avec la source serveur) au lieu d'une colonne muette.
//
// Contrôles par MUTATION (harnais hors dépôt) :
//   F1 holaf_config.py revient à fallback='[]' → test backend
//      tests/test_iv_folder_filters_tristate.py rouge ;
//   F2 `[]` normalisé en null (getState ou settings) → §2 rouge ;
//   F3 repli « tout afficher » sur sélection vide → §2 rouge ;
//   F4 `_saveCurrentFilterState` sauve folder_filters sans liste chargée →
//      §3 rouge ;
//   F5 « Tout » ne recoche pas tous les dossiers → §4 rouge.
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_empty_folder_filters_default");

const dom = new JSDOM(
    `<!doctype html><html><body><div id="iv-ui-root"></div></body></html>`,
    { pretendToBeVisual: true, url: "http://localhost/" },
);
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
let objectUrls = 0;
globalThis.URL.createObjectURL = () => `blob:mock-${++objectUrls}`;
globalThis.URL.revokeObjectURL = () => {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── i18n réelle (FR) : le message « Aucun dossier. » doit venir du catalogue ─
await import("./aih_i18n.js");
window.AIH.I18n.setLocale("fr");
await import("./aih_strings.js");

// ── Serveur factice : capture (url, init) + routes locales du pack ──────────
const captured = [];
let settingsPayload = {};
let FOLDERS = [
    { path: "root", count: 1 },
    { path: "d1", count: 2 },
];
const jsonResponse = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const blobResponse = () =>
    new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200, headers: { "content-type": "image/png" } });

const LOCAL_LIST = {
    images: [
        { path_canon: "root/r.png", filename: "r.png", subfolder: "", format: "PNG", mtime: 3, size_bytes: 1, is_trashed: false, has_edit_file: false },
        { path_canon: "d1/a.png", filename: "a.png", subfolder: "d1", format: "PNG", mtime: 2, size_bytes: 1, is_trashed: false, has_edit_file: false },
    ],
    total_count: 2, filtered_count: 2, total_db_count: 2, generated_thumbnails_count: 2,
};

globalThis.fetch = async (url, init = {}) => {
    captured.push({ url: String(url), init });
    const u = String(url);
    if (u.includes("/holaf/utilities/settings")) return jsonResponse({ ImageViewerUI: settingsPayload });
    if (u.includes("/holaf/image-viewer/save-settings")) return jsonResponse({ status: "ok" });
    if (u.includes("/holaf/images/filter-options")) {
        return jsonResponse({ subfolders: FOLDERS, formats: ["PNG"], tags: [], last_update_time: 0 });
    }
    if (u.includes("/holaf/images/list")) return jsonResponse(LOCAL_LIST);
    if (u.includes("/holaf/images/last-update-time")) return jsonResponse({ last_update: 0 });
    if (u.includes("/holaf/images/thumbnail")) return blobResponse();
    throw new Error(`Unexpected fetch: ${u}`);
};
window.fetch = globalThis.fetch;
// Aucun serveur AIH configuré : la source reste LOCALE (pas de provider remote).
window.localStorage.removeItem("AIH_config");

// ── Modules réels ───────────────────────────────────────────────────────────
const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");
const { UI } = await import("./image_viewer/image_viewer_ui.js");
const { default: viewerHost } = await import("./holaf_image_viewer.js");

viewerHost.updateStatusBar = () => {};
viewerHost._updateActionButtonsState = () => {};

UI.init(document.getElementById("iv-ui-root"), {
    getViewer: () => viewerHost,
    onFilterChange: () => viewerHost.triggerFilterChange(),
    onResetFilters: () => {},
});

const galleryEl = document.getElementById("holaf-viewer-gallery");
assert.ok(galleryEl, "le template UI a créé #holaf-viewer-gallery");
for (const [prop, val] of [["clientWidth", 1000], ["clientHeight", 700], ["scrollTop", 0]]) {
    Object.defineProperty(galleryEl, prop, { configurable: true, get: () => val });
}
galleryEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 700, width: 1000, height: 700, x: 0, y: 0, toJSON() {} });

let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };
const listCalls = () => captured.filter((c) => c.url.includes("/holaf/images/list"));
const saveCalls = () => captured.filter((c) => c.url.includes("/holaf/image-viewer/save-settings"));
const lastSaveBody = () => {
    const calls = saveCalls();
    return calls.length ? JSON.parse(calls[calls.length - 1].init.body) : null;
};
const lastListBody = () => {
    const calls = listCalls();
    return calls.length ? JSON.parse(calls[calls.length - 1].init.body) : null;
};
const folderBoxes = () => [...document.querySelectorAll('#holaf-viewer-folders-filter input[type="checkbox"]')];
const cells = () => [...galleryEl.querySelectorAll("[data-path-canon]")];
const emptyMessage = () => galleryEl.querySelector(".holaf-viewer-empty-message");

// Le panneau est « ouvert » (c'est la condition pour que _saveCurrentFilterState
// écrive quelque chose) — le DOM des filtres est construit par UI.init ci-dessus.
viewerHost.panelElements = { panelEl: { style: { display: "none" } } };

/* ─── 1. Installation NEUVE : clé folder_filters ABSENTE → tout affiché ─── */
console.log("1. Installation neuve (clé absente) : tout coché + toutes les images");
{
    settingsPayload = { gallery_source: "local" }; // aucune clé folder_filters
    captured.length = 0;
    await viewerHost.loadSettings();
    assert.strictEqual(imageViewerState.getState().filters.folder_filters, null,
        "clé absente → null (jamais [], sinon galerie vide)");

    await viewerHost.loadAndPopulateFilters(true);

    const boxes = folderBoxes();
    assert.strictEqual(boxes.length, 2, "2 dossiers rendus (root + d1)");
    assert.ok(boxes.every((cb) => cb.checked), "TOUTES les cases cochées, root compris");

    const lists = listCalls();
    assert.strictEqual(lists.length, 1, "la liste est demandée (aucun court-circuit)");
    assert.strictEqual(lastListBody().folder_filters, null,
        "contrat backend : null = PAS de filtre (≠ [] qui vaut zéro image)");
    assert.strictEqual(cells().length, 2, "les 2 images sont affichées");
    assert.strictEqual(emptyMessage(), null, "aucun placeholder « aucune image »");
    assert.strictEqual(imageViewerState.getState().totalCount, 2);
}
ok("clé absente → null → toutes les cases cochées + toutes les images rendues");

/* ─── 2. « Aucun » ([]) : zéro image, aucune case cochée, placeholder ───── */
console.log("2. folder_filters = \"[]\" (bouton Aucun) : rien n'est affiché");
{
    settingsPayload = { gallery_source: "local", folder_filters: "[]" };
    captured.length = 0;
    await viewerHost.loadSettings();
    assert.deepStrictEqual(imageViewerState.getState().filters.folder_filters, [],
        "[] reste [] : jamais normalisé en null (« tout afficher »)");

    await viewerHost.loadAndPopulateFilters(true);

    const boxes = folderBoxes();
    assert.strictEqual(boxes.length, 2, "la liste des dossiers est bien rendue");
    assert.ok(boxes.every((cb) => !cb.checked), "AUCUNE case cochée");
    assert.strictEqual(listCalls().length, 0,
        "aucune requête de liste : la sélection vide ne retombe PAS sur « tout afficher »");
    assert.strictEqual(cells().length, 0, "zéro image");
    assert.strictEqual(imageViewerState.getState().totalCount, 0);
    const msg = emptyMessage();
    assert.ok(msg, "un message est affiché dans la galerie");
    assert.ok(msg.textContent.includes("Aucune image"), `message = « ${msg.textContent} »`);
}
ok("folder_filters=[] → aucune case cochée, 0 requête, 0 image, placeholder affiché");

/* ─── 3. Anti-empoisonnement : pas de sauvegarde sans liste chargée ─────── */
console.log("3. Panneau sans liste de dossiers chargée : folder_filters jamais écrit à []");
{
    settingsPayload = { gallery_source: "local" }; // install neuve → null
    captured.length = 0;
    await viewerHost.loadSettings();
    assert.strictEqual(imageViewerState.getState().filters.folder_filters, null, "état de départ : null");

    // Listes de filtres VIDES (options pas encore chargées — 1re ouverture).
    document.getElementById("holaf-viewer-folders-filter").innerHTML = "";
    document.getElementById("holaf-viewer-formats-filter").innerHTML = "";
    assert.strictEqual(folderBoxes().length, 0, "aucune case de dossier dans le DOM");

    // Exactement le chemin de show() : triggerFilterChange(true).
    viewerHost.triggerFilterChange(true);
    await sleep(1100); // debounce de sauvegarde (750 ms) + marge

    const body = lastSaveBody();
    assert.ok(body, "un POST save-settings a bien été émis");
    assert.ok("folder_filters" in body, "le corps porte la clé issue de l'état");
    assert.strictEqual(body.folder_filters, null,
        "folder_filters: null (pas de filtre) — surtout pas [] qui vide la galerie au prochain lancement");
    assert.strictEqual(imageViewerState.getState().filters.folder_filters, null,
        "l'état n'a pas été écrasé par la lecture d'un DOM vide");
}
ok("aucune écriture de folder_filters avant le chargement de la liste (pas d'empoisonnement)");

/* ─── 4. « Tout » : tout est recoché (root compris) + images ────────────── */
console.log("4. Bouton « Tout » après un « Aucun » : tous les dossiers rallumés");
{
    settingsPayload = { gallery_source: "local", folder_filters: "[]" };
    captured.length = 0;
    await viewerHost.loadSettings();
    await viewerHost.loadAndPopulateFilters(true);
    assert.ok(folderBoxes().every((cb) => !cb.checked), "état de départ : rien de coché");

    captured.length = 0;
    const allLink = UI.elements.leftPane.querySelector("#holaf-viewer-folders-select-all");
    assert.ok(allLink, "lien « Tout » présent");
    allLink.onclick({ preventDefault() {} });

    assert.ok(folderBoxes().every((cb) => cb.checked), "toutes les cases recochées (root compris)");
    await sleep(1100); // debounce de filtre (300 ms) + debounce de sauvegarde (750 ms)

    const list = lastListBody();
    assert.ok(list, "la liste est redemandée");
    assert.deepStrictEqual(list.folder_filters, ["root", "d1"], "les 2 dossiers (root inclus) sont envoyés");
    assert.strictEqual(cells().length, 2, "les 2 images sont réaffichées");
    assert.strictEqual(emptyMessage(), null, "le placeholder a disparu");
    assert.deepStrictEqual(lastSaveBody().folder_filters, ["root", "d1"],
        "« Tout » persiste la liste complète (le rechargement gardera tout)");
}
ok("« Tout » → toutes les cases cochées, images rendues, liste complète persistée");

/* ─── 5. Finition : liste de dossiers VIDE → message (pas de colonne muette) */
console.log("5. Aucun dossier dans les options : message « Aucun dossier. »");
{
    FOLDERS = [];
    settingsPayload = { gallery_source: "local" };
    captured.length = 0;
    await viewerHost.loadSettings();
    await viewerHost.loadAndPopulateFilters(true);

    const foldersEl = document.getElementById("holaf-viewer-folders-filter");
    assert.strictEqual(folderBoxes().length, 0, "aucune case");
    const msg = foldersEl.querySelector(".holaf-viewer-message");
    assert.ok(msg, "un message est rendu dans la colonne des dossiers");
    assert.ok(msg.textContent.includes("Aucun dossier"),
        `message = « ${msg.textContent} » (parité source serveur)`);
}
ok("liste de dossiers vide → message « Aucun dossier. »");

console.log(`\n✅ Test régression galerie vide au lancement (tri-état folder_filters) : ${n} groupes PASSENT`);

// jsdom (pretendToBeVisual) entretient une boucle rAF : on termine franchement.
dom.window.close();
process.exit(0);

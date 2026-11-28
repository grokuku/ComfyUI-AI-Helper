// Test P3 — TRI de la galerie du pack (sources locale ET serveur).
// Usage : node js/test_iv_sort_options.mjs
//
// Verrouille la PARITÉ de tri entre les deux galeries SANS aucune liste de
// valeurs écrite en dur dans le DOM :
//   1. union fermée `SORT_OPTIONS` == whitelist du backend du pack
//      (`LOCAL_SORT_SQL`) == `REMOTE_SORT_VALUES` du provider serveur ;
//   2. `resolveSort` / `sortChoices` (miroir local du contrat holaf-gallery) :
//      tri inconnu JAMAIS émis, sous-ensemble déclaré respecté, repli sur le
//      défaut (fail-closed) ;
//   3. les DEUX providers déclarent `sortOptions` dans leur matrice de
//      CAPACITÉS (aucun `if (source === …)` dans l'UI) ;
//   4. le <select> LOCAL est peuplé par `sortChoices` (le réduire à 2 valeurs
//      déclarées ⇒ 2 options, dans l'ordre déclaré : MUTANT « liste en dur ») ;
//   5. choisir un tri LOCAL écrit `state.filters.sort` ET l'émet réellement
//      dans le corps de POST /holaf/images/list (MUTANT « paramètre non émis ») ;
//   6. persistance : save-settings transporte `sort`, le chargement le relit
//      (clé absente → défaut) ;
//   7. le <select> SERVEUR reste peuplé par `sortChoices` et `?sort=` suit ;
//   8. libellés FR/EN de parité stricte, sans emoji (règle du pack).
//
// jsdom est résolu par le loader partagé ; introuvable = SKIP bruyant (exit 2).
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_sort_options");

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
window.comfyAPI = {
    app: { app: { registerExtension() {} } },
    api: { api: { api_base: "/" } },
};
globalThis.URL.createObjectURL = () => "blob:mock";
globalThis.URL.revokeObjectURL = () => {};

/* ── Fetch factice : capture (url, init) et route par sous-chaîne d'URL ───── */
const captured = [];
let fetchRoutes = {};
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
globalThis.fetch = async (url, init = {}) => {
    captured.push({ url: String(url), init });
    const u = String(url);
    for (const key of Object.keys(fetchRoutes)) {
        if (u.includes(key)) {
            const handler = fetchRoutes[key];
            return typeof handler === "function" ? handler(url, init) : handler;
        }
    }
    throw new Error(`Unexpected fetch: ${u}`);
};
window.fetch = globalThis.fetch;

let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const PACK_DIR = new URL("..", import.meta.url).pathname;

/* ─── 1. Union fermée partagée : contrat ↔ backend du pack ↔ provider ───── */
console.log("1. Union fermée des tris (backend pack ↔ JS ↔ provider serveur)");
const { GallerySource, SORT_OPTIONS, DEFAULT_SORT, resolveSort, sortChoices } =
    await import("./image_viewer/image_viewer_source.js");
const remoteMod = await import("./image_viewer/image_viewer_source_remote.js");
const { createRemoteSource, REMOTE_SORT_VALUES, REMOTE_SOURCE_ID } = remoteMod;
const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");

// Whitelist RÉELLE du backend du pack : on l'extrait par AST-léger (le module
// Python n'est pas importable ici — aiohttp/folder_paths absents côté node).
const pySource = readFileSync(`${PACK_DIR}holaf_image_viewer_backend/routes/image_routes.py`, "utf-8");
const block = pySource.match(/LOCAL_SORT_SQL\s*=\s*\{([\s\S]*?)\n\}/);
assert.ok(block, "LOCAL_SORT_SQL introuvable dans image_routes.py");
const backendKeys = [...block[1].matchAll(/'([a-z_]+)'\s*:/g)].map((m) => m[1]);
assert.deepStrictEqual(backendKeys, SORT_OPTIONS.slice(),
    `PARITÉ ROMPUE backend=${backendKeys} JS=${SORT_OPTIONS.slice()}`);
assert.deepStrictEqual(REMOTE_SORT_VALUES.slice(), SORT_OPTIONS.slice(),
    "le provider serveur déclare exactement l'union fermée");
assert.strictEqual(DEFAULT_SORT, "created_at_desc", "défaut = tri historique (mtime DESC)");
ok(`union fermée identique (${SORT_OPTIONS.length} tris) : backend pack, JS, provider serveur`);

// Le SQL n'est JAMAIS concaténé : la valeur reçue n'est qu'une clé de dict.
assert.ok(/resolve_order_by\(filters\)/.test(pySource), "order_by passe par resolve_order_by");
assert.ok(!/ORDER BY \{[^}]*\}\s*$/m.test(pySource.split("order_by =")[1] || ""), "pas de f-string ORDER BY");
assert.ok(/LOCAL_SORT_SQL\.get\(key, LOCAL_SORT_SQL\[DEFAULT_SORT\]\)/.test(pySource),
    "repli sur le défaut par la whitelist (valeur inconnue → défaut)");
ok("backend : ORDER BY construit uniquement par la whitelist (aucune concaténation client)");

/* ─── 2. resolveSort / sortChoices (sémantique du contrat) ──────────────── */
console.log("2. resolveSort / sortChoices");
const localCaps = GallerySource.providerOf("local").capabilities;
assert.deepStrictEqual(localCaps.sortOptions.slice(), SORT_OPTIONS.slice(), "capacité locale = 6 tris");
assert.deepStrictEqual(sortChoices(localCaps).slice(), SORT_OPTIONS.slice(), "sortChoices rend les tris déclarés");
assert.strictEqual(resolveSort("size_asc", localCaps), "size_asc", "tri déclaré conservé");
assert.strictEqual(resolveSort("boom", localCaps), DEFAULT_SORT, "tri inconnu → défaut");
assert.strictEqual(resolveSort("", localCaps), DEFAULT_SORT, "tri vide → défaut");
assert.strictEqual(resolveSort(null, localCaps), DEFAULT_SORT, "tri null → défaut");
assert.strictEqual(resolveSort("  name_asc  ", localCaps), "name_asc", "espaces rognés");
// Source qui ne déclare RIEN : fail-closed (défaut seul), jamais la liste complète.
assert.deepStrictEqual(sortChoices(null), [DEFAULT_SORT], "aucune capacité → défaut seul");
assert.deepStrictEqual(sortChoices({}), [DEFAULT_SORT], "capacités vides → défaut seul");
assert.deepStrictEqual(sortChoices({ sortOptions: ["name_asc", "hors_contrat", 42] }),
    ["name_asc"], "valeurs hors contrat ignorées (liste fermée)");
assert.strictEqual(resolveSort("size_desc", { sortOptions: ["name_asc", "size_desc"] }), "size_desc");
assert.strictEqual(resolveSort("size_desc", { sortOptions: ["name_asc"] }), "name_asc",
    "défaut non déclaré → premier tri déclaré (jamais un tri inventé)");
ok("resolveSort/sortChoices : tri inconnu jamais émis, repli fail-closed sur le défaut");

/* ─── 3. Les DEUX providers déclarent sortOptions ──────────────────────── */
console.log("3. Matrice de capacités des deux providers");
if (!GallerySource.has(REMOTE_SOURCE_ID)) {
    GallerySource.register(REMOTE_SOURCE_ID, createRemoteSource());
}
const remoteCaps = GallerySource.providerOf(REMOTE_SOURCE_ID).capabilities;
assert.deepStrictEqual(remoteCaps.sortOptions.slice(), SORT_OPTIONS.slice(), "capacité serveur = 6 tris");
ok("capacités : `sortOptions` déclaré côté LOCAL et côté SERVEUR");

/* ─── 4. UI : <select> local peuplé par les CAPACITÉS ──────────────────── */
console.log("4. <select> de tri local alimenté par sortChoices");
await import("./aih_i18n.js");
await import("./aih_strings.js");
const { UI } = await import("./image_viewer/image_viewer_ui.js");
const Settings = await import("./image_viewer/image_viewer_settings.js");

// Viewer factice : enregistre le patch ET le confie au vrai module de réglages
// (comme l'hôte du pack) pour vérifier la chaîne état → persistance.
const fakeViewer = {
    settings: {},
    saveSettings(patch) {
        fakeViewer.saved = { ...(fakeViewer.saved || {}), ...patch };
        Settings.saveSettings(fakeViewer, patch);
    },
};
let filterChanges = 0;
UI.init(document.getElementById("iv-ui-root"), {
    getViewer: () => fakeViewer,
    onFilterChange: () => { filterChanges++; },
    onResetFilters: () => {},
});

const localSort = document.getElementById("holaf-viewer-sort");
assert.ok(localSort, "#holaf-viewer-sort présent dans le pane local");
const valuesOf = (sel) => Array.from(sel.querySelectorAll("option")).map((o) => o.value);
assert.deepStrictEqual(valuesOf(localSort), SORT_OPTIONS.slice(), "options locales = tris déclarés, dans l'ordre");
assert.strictEqual(localSort.value, DEFAULT_SORT, "défaut sélectionné");
const emojiRe = /[\u{2600}-\u{27BF}]/u;
for (const opt of localSort.querySelectorAll("option")) {
    assert.ok(opt.textContent.trim().length > 0, `libellé non vide pour ${opt.value}`);
    assert.ok(!emojiRe.test(opt.textContent), `aucun emoji dans le libellé ${opt.value}`);
}
ok(`6 options locales issues des capacités (libellés i18n non vides, sans emoji)`);

// Le groupe de tri local est bien un groupe `data-src="local"` (visibilité).
const localGroup = localSort.closest("[data-src]");
assert.strictEqual(localGroup.dataset.src, "local", "le tri local vit dans un groupe local");
const remoteSort = document.getElementById("holaf-viewer-remote-sort");
assert.strictEqual(remoteSort.closest("[data-src]").dataset.src, "remote", "le tri serveur vit dans un groupe serveur");
assert.deepStrictEqual(valuesOf(remoteSort), SORT_OPTIONS.slice(), "options serveur = tris déclarés");
ok("chaque <select> est rattaché à SA source par data-src + data-sort-select");

/* ─── 5. MUTANT : réduire la capacité ⇒ le <select> suit ───────────────── */
console.log("5. Contrôle négatif : options pilotées par la capacité");
const fullCaps = localCaps;
const reduced = Object.freeze({ ...fullCaps, sortOptions: Object.freeze(["size_desc", "name_asc"]) });
GallerySource.register("local", { ...GallerySource.providerOf("local"), capabilities: reduced });
imageViewerState.setState({ filters: { sort: "size_desc" } }); // déclenche _render
assert.deepStrictEqual(valuesOf(localSort), ["size_desc", "name_asc"],
    "[M1] une liste en dur dans le DOM ne suivrait PAS la capacité déclarée");
assert.strictEqual(localSort.value, "size_desc", "sélection conservée si toujours déclarée");
// Un tri persisté devenu NON déclaré retombe sur un tri déclaré.
imageViewerState.setState({ filters: { sort: "size_asc" } });
assert.strictEqual(localSort.value, "size_desc", "tri non déclaré → repli sur un tri déclaré");
// Restaure la matrice complète (les sections suivantes en dépendent).
GallerySource.register("local", { ...GallerySource.providerOf("local"), capabilities: fullCaps });
imageViewerState.setState({ filters: { sort: DEFAULT_SORT } });
assert.deepStrictEqual(valuesOf(localSort), SORT_OPTIONS.slice(), "capacité restaurée → 6 options");
ok("[M1] options dérivées de `sortOptions` (liste en dur ⇒ ROUGE), repli sur un tri déclaré");

/* ─── 6. Choix d'un tri local : état + paramètre RÉELLEMENT émis ───────── */
console.log("6. Tri local → state.filters.sort → corps de la requête");
fetchRoutes = {
    "/holaf/image-viewer/save-settings": () => jsonResponse({ status: "ok" }),
    "/holaf/images/list": () => jsonResponse({
        images: [], total_count: 0, filtered_count: 0, total_db_count: 0, generated_thumbnails_count: 0,
    }),
};
localSort.value = "size_asc";
localSort.dispatchEvent(new window.Event("change", { bubbles: true }));
assert.strictEqual(imageViewerState.getState().filters.sort, "size_asc", "choix → state.filters.sort");
assert.strictEqual(fakeViewer.saved.sort, "size_asc", "persistance demandée au viewer (saveSettings)");
assert.ok(filterChanges > 0, "le rechargement est déclenché");

captured.length = 0;
await GallerySource.active().fetchPage({ offset: 0, limit: 10, filters: imageViewerState.getState().filters });
const body = JSON.parse(captured.at(-1).init.body);
assert.strictEqual(body.sort, "size_asc", "[M2] le tri doit être ÉMIS dans POST /holaf/images/list");
ok("[M2] tri local émis dans la requête (`sort`) + relayé à la persistance");

/* ─── 7. Persistance : save-settings transporte sort, le load le relit ─── */
console.log("7. Persistance du tri local");
fetchRoutes = {
    "/holaf/image-viewer/save-settings": () => jsonResponse({ status: "ok" }),
    "/holaf/utilities/settings": () => jsonResponse({ ImageViewerUI: { sort: "name_desc" } }),
};
captured.length = 0;
Settings.saveSettings(fakeViewer, { sort: "name_asc" });
await wait(900); // debounce de sauvegarde (750 ms)
const savedCall = captured.find((c) => c.url.includes("/save-settings"));
assert.ok(savedCall, "POST save-settings déclenché");
assert.strictEqual(JSON.parse(savedCall.init.body).sort, "name_asc", "le tri part avec les réglages");

const reloadedViewer = { settings: {} };
await Settings.loadSettings(reloadedViewer);
assert.strictEqual(imageViewerState.getState().filters.sort, "name_desc", "le tri persisté est relu");
// Clé absente (installation existante) → tri historique.
fetchRoutes = { "/holaf/utilities/settings": () => jsonResponse({ ImageViewerUI: {} }) };
await Settings.loadSettings(reloadedViewer);
assert.strictEqual(imageViewerState.getState().filters.sort, DEFAULT_SORT, "clé absente → tri par défaut");
ok("tri local persisté (save-settings) et relu (défaut si absent)");

// Le RESET des filtres locaux ramène aussi le tri au défaut (hôte du pack).
const hostSource = readFileSync(`${PACK_DIR}js/holaf_image_viewer.js`, "utf-8");
const resetBlock = hostSource.match(/_performFullReset\(resetLocks\)\s*\{[\s\S]*?\n    \}/);
assert.ok(resetBlock, "_performFullReset introuvable");
assert.ok(/sort:\s*DEFAULT_SORT/.test(resetBlock[0]), "le reset des filtres locaux réinitialise aussi le tri");
ok("reset des filtres locaux : tri ramené au défaut");

/* ─── 8. Tri serveur : toujours alimenté par sortChoices + ?sort= ──────── */
console.log("8. Tri serveur (non-régression)");
window.localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: "https://aih.example.com:8443", apiKey: "tok-123" }));
fetchRoutes = { "/api/media?": () => jsonResponse({ items: [], total: 0, page: 1, limit: 200 }) };
imageViewerState.setState({ ui: { gallery_source: "remote" } });
UI._render(imageViewerState.getState());
assert.deepStrictEqual(valuesOf(remoteSort), SORT_OPTIONS.slice(), "options serveur toujours issues des capacités");
remoteSort.value = "name_desc";
remoteSort.dispatchEvent(new window.Event("change", { bubbles: true }));
assert.strictEqual(imageViewerState.getState().ui.remote_sort, "name_desc", "choix serveur → state.ui.remote_sort");

captured.length = 0;
await GallerySource.providerOf(REMOTE_SOURCE_ID).fetchPage({
    offset: 0, limit: 10, filters: imageViewerState.getState().filters,
});
const remoteUrl = new URL(captured.at(-1).url);
assert.strictEqual(remoteUrl.searchParams.get("sort"), "name_desc", "?sort= suit le tri choisi");
// Tri par défaut : non émis (URL minimale) — comportement historique conservé.
// ET isolation : un tri LOCAL non trivial ne doit JAMAIS fuiter dans la requête
// serveur (les deux sources gardent leurs propres clés de tri).
imageViewerState.setState({ filters: { sort: "size_asc" }, ui: { remote_sort: DEFAULT_SORT } });
captured.length = 0;
await GallerySource.providerOf(REMOTE_SOURCE_ID).fetchPage({
    offset: 0, limit: 10, filters: imageViewerState.getState().filters,
});
assert.strictEqual(new URL(captured.at(-1).url).searchParams.get("sort"), null,
    "tri par défaut non émis (URL minimale) — et tri local `size_asc` NON transmis");
ok("tri serveur : options = capacités, ?sort= émis sauf pour le défaut");

/* ─── 9. Aucun test d'IDENTITÉ de source dans le tri ───────────────────── */
console.log("9. Aucun `if (source === …)` dans le code de tri");
const uiSource = readFileSync(`${PACK_DIR}js/image_viewer/image_viewer_ui.js`, "utf-8");
const sortFns = ["_populateSortSelects() {", "_renderLocalSort(state) {"];
for (const fn of sortFns) {
    const start = uiSource.indexOf(fn);
    assert.ok(start !== -1, `${fn} introuvable`);
    const end = uiSource.indexOf("\n    }", start);
    const snippet = uiSource.slice(start, end);
    assert.ok(!/===\s*['"](local|remote)['"]/.test(snippet), `${fn} ne doit tester aucune identité de source`);
    assert.ok(!/activeId\(\)\s*===/.test(snippet), `${fn} ne doit pas lire l'identité de la source active`);
}
ok("le rendu du tri ne dépend QUE des capacités (aucun test d'identité de source)");

/* ─── Sortie propre : laisse le debounce de sauvegarde se vider ────────── */
fetchRoutes = { "/holaf/image-viewer/save-settings": () => jsonResponse({ status: "ok" }) };
await wait(900);

console.log(`\n${n} blocs — PASS`);

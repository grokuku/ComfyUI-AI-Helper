// Test de l'ÉTAPE 2 — provider de source galerie « SERVEUR » (data + vignettes).
// Usage : node js/test_iv_remote_source.mjs
//
// Verrouille, SANS aucun appel réseau réel (fetch stubé), le provider
// js/image_viewer/image_viewer_source_remote.js et son branchement à l'hôte :
//   1. normalisation d'item (mapping complet, clé srv:<id>, format MAJUSCULE,
//      mtime dérivé de created_at) + itemKey/sortKey ;
//   2. snap des tailles de vignette vers le HAUT (80→128, 129→256, 257→512,
//      300→512, >512→512) ;
//   3. fetchPage : URL + query exactes par filtre, page calculée depuis offset,
//      limit borné à 200, total/items normalisés ;
//   4. buildThumbnailUrl (size snappé + cache-buster) ;
//   5. loadThumbnail (remoteGet raw:true → Response, Bearer injecté, signal) ;
//   6. createThumbCache (strategy 'blob', capacity 1000, concurrence 4-6) ;
//   7. fetchFilterOptions (dossiers → {path,count}, tags, formats vide) ;
//   8. non supporté → null / no-op ; resolveMediaUrl/resolveInfo → fail-fast ;
//  11. ÉDITION EN LIGNE (phase 4) : /preview préféré dès qu'une édition existe
//      (+ repli /download sur 202/503/404), PUT multipart de /edition AVEC
//      Bearer, DELETE /edition, GET /project, buster ?v=<thumb_rev> ;
//   9. enregistrement CONDITIONNEL du provider (config serveur requise) ;
//  10. bascule local→remote (garde-fou étape 1) → PAGE_SIZE passe à 200, la
//      grille se remplit de médias serveur et les vignettes sont demandées avec
//      le bon size + Authorization (grille réelle, jsdom) ;
//  12. contrôles négatifs (snap vers le bas, mapping absent, provider sans config).
//
// jsdom est résolu par le loader partagé ; introuvable = SKIP bruyant (exit 2).
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_remote_source");

const dom = new JSDOM(`<!doctype html><html><body>
  <div id="holaf-viewer-gallery"></div>
  <div id="holaf-viewer-statusbar"></div>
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
globalThis.Image = window.Image;
globalThis.requestAnimationFrame = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 0));
globalThis.cancelAnimationFrame = window.cancelAnimationFrame?.bind(window) || clearTimeout;
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.ResizeObserver = globalThis.ResizeObserver;
window.AIH = window.AIH || {};
window.AIH.I18n = { t: (k) => k };
globalThis.AIH = window.AIH;
// Empêche holaf_api_compat.js de poller window.comfyAPI pendant 5 s.
window.comfyAPI = {
    app: { app: { registerExtension() {} } },
    api: { api: { api_base: "/" } },
};
// jsdom n'implémente pas createObjectURL : la stratégie 'blob' de la brique
// en a besoin. On renvoie une URL factice et on compte les créations.
let objectUrls = 0;
globalThis.URL.createObjectURL = () => `blob:mock-${++objectUrls}`;
globalThis.URL.revokeObjectURL = () => {};

// ── Fetch factice : capture (url, init) et route par sous-chaîne d'URL ──────
const captured = [];
let fetchRoutes = {};
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
function thumbResponse() {
    return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200, headers: { "content-type": "image/jpeg" } });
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };

const SERVER_URL = "https://aih.example.com:8443";
const API_KEY = "tok-123";

// IMPORTANT : aucun AIH_config au chargement des modules → le provider n'est PAS
// enregistré au chargement (contrat conditionnel testé en §9).
const { GallerySource } = await import("./image_viewer/image_viewer_source.js");
const remoteMod = await import("./image_viewer/image_viewer_source_remote.js");
const switchMod = await import("./image_viewer/image_viewer_source_switch.js");
const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");
const dataMod = await import("./image_viewer/image_viewer_data.js");
const { normalizeItem, snapThumbSize, serverIdFromPath, extOfFilename, mtimeFromCreatedAt, createRemoteSource, ensureRemoteSourceRegistered, isRemoteConfigured, REMOTE_PAGE_SIZE, buildMediaListQuery, readRemoteFilters } = remoteMod;

function mediaItem(over = {}) {
    return {
        id: 7, path: "u/7.png", filename: "7.png", subfolder: "dossier", size: 2048,
        created_at: "2024-05-01T10:00:00Z", kind: "image", favorite: true,
        tags: ["ciel", "mer"], has_prompt: true, has_workflow: false,
        status: "complete", trashed: false, ...over,
    };
}

// ── Configuration serveur GLOBALE (pour remoteGet) ──────────────────────────
function setConfig(present = true) {
    if (present) window.localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: SERVER_URL, apiKey: API_KEY }));
    else window.localStorage.removeItem("AIH_config");
}

/* ─── 1. Normalisation d'item ──────────────────────────────────────────── */
console.log("1. Normalisation d'item (mapping local → serveur)");
const norm = normalizeItem(mediaItem({ id: 42, filename: "cat.PNG", subfolder: "a/b", size: 1234, created_at: "2024-05-01T10:00:00Z", trashed: true, status: "trashed", kind: "image", favorite: false, tags: ["x"], has_prompt: false, has_workflow: true }));
assert.strictEqual(norm.path_canon, "srv:42", "clé synthétique srv:<id>");
assert.strictEqual(norm.server_id, 42, "server_id conservé");
assert.strictEqual(norm.filename, "cat.PNG");
assert.strictEqual(norm.subfolder, "a/b");
assert.strictEqual(norm.format, "PNG", "format = extension MAJUSCULE");
assert.strictEqual(norm.mtime, Date.parse("2024-05-01T10:00:00Z") / 1000, "mtime dérivé de created_at");
assert.strictEqual(norm.size_bytes, 1234);
assert.strictEqual(norm.is_trashed, true, "trashed → is_trashed");
assert.strictEqual(norm.has_edit_file, false, "sans has_edits : has_edit_file false");
assert.strictEqual(norm.has_edits, false, "has_edits mappé (faux ici)");
assert.strictEqual(norm.has_edition, false, "has_edition mappé (faux ici)");
assert.strictEqual(norm.has_project, false, "has_project mappé (faux ici)");
assert.strictEqual(norm.thumb_rev, 0, "thumb_rev absent → 0");
assert.strictEqual(norm.kind, "image");
assert.strictEqual(norm.favorite, false);
assert.deepStrictEqual(norm.tags, ["x"]);
assert.strictEqual(norm.has_prompt, false);
assert.strictEqual(norm.has_workflow, true);
assert.strictEqual(norm.width, null);
assert.strictEqual(norm.height, null);
assert.strictEqual(norm.duration_ms, null);
assert.strictEqual(norm.codec, null);
assert.strictEqual(norm.created_at, "2024-05-01T10:00:00Z");
assert.strictEqual(norm.server_status, "trashed");

// PHASE 4 — l'état d'édition RÉEL du serveur est mappé (plus de `false` en dur) :
// has_edits (`.edt` hérité) → has_edit_file (miroir local) ET has_edits ;
// has_edition (version éditée miniPaint) ; has_project (calques) ; thumb_rev.
const normEd = normalizeItem(mediaItem({
    id: 43, filename: "ed.png",
    has_edits: true, has_edition: true, has_project: true, thumb_rev: 7,
}));
assert.strictEqual(normEd.has_edits, true, "has_edits mappé");
assert.strictEqual(normEd.has_edition, true, "has_edition mappé");
assert.strictEqual(normEd.has_project, true, "has_project mappé");
assert.strictEqual(normEd.thumb_rev, 7, "thumb_rev mappé (cache-buster de vignette)");
assert.strictEqual(normEd.has_edit_file, true,
    "has_edit_file = has_edits (miroir local du sidecar .edt → pastille d'édition)");
const normMini = normalizeItem(mediaItem({ id: 44, filename: "mp.png", has_edition: true, thumb_rev: "3" }));
assert.strictEqual(normMini.has_edition, true);
assert.strictEqual(normMini.has_edit_file, false, "version éditée seule → has_edit_file false (has_edition porte le voyant)");
assert.strictEqual(normMini.thumb_rev, 3, "thumb_rev numérique (chaîne serveur → nombre)");
ok("normalisation : état d'édition serveur mappé (has_edits/has_edition/has_project/thumb_rev)");
assert.strictEqual(extOfFilename("a/b/c.mp4"), "mp4", "extension sans point");
assert.strictEqual(extOfFilename("noext"), "", "sans extension → ''");
assert.strictEqual(mtimeFromCreatedAt("pas une date"), 0, "date illisible → 0");
assert.strictEqual(serverIdFromPath("srv:99"), 99);
assert.strictEqual(serverIdFromPath("local.png"), null);
const prov0 = createRemoteSource({ serverUrl: SERVER_URL, apiKey: API_KEY });
assert.strictEqual(prov0.id, "remote");
assert.strictEqual(prov0.itemKey({ id: 5 }), "srv:5", "itemKey = srv:<id>");
assert.strictEqual(prov0.itemKey({ path_canon: "srv:12" }), "srv:12");
assert.strictEqual(prov0.sortKey({ mtime: 7 }), 7, "sortKey = mtime");
assert.strictEqual(prov0.pageSize, 200, "pageSize = 200 (borne serveur)");
assert.strictEqual(prov0.mode, "window");
ok("mapping complet (srv:<id>, format MAJ, mtime, size, trashed…) + itemKey/sortKey/pageSize");

/* ─── 2. Snap des tailles de vignette (vers le HAUT) ───────────────────── */
console.log("2. snapThumbSize (vers le HAUT)");
assert.strictEqual(snapThumbSize(80), 128);
assert.strictEqual(snapThumbSize(128), 128);
assert.strictEqual(snapThumbSize(129), 256);
assert.strictEqual(snapThumbSize(256), 256);
assert.strictEqual(snapThumbSize(257), 512);
assert.strictEqual(snapThumbSize(300), 512);
assert.strictEqual(snapThumbSize(513), 512, ">512 borné à 512");
assert.strictEqual(snapThumbSize(0), 256, "0/absent → défaut 256");
// Contrôle négatif : snap vers la PLUS PROCHE donnerait 129→128 (ici 256).
assert.notStrictEqual(snapThumbSize(129), 128, "surtout PAS la taille inférieure (snap vers le haut)");
ok("80→128, 129→256, 257→512, 300→512, borné/défaut");

/* ─── 3. fetchPage : URL + query + calcul de page ──────────────────────── */
console.log("3. fetchPage (page/limit + filtres)");
setConfig(true);
const src = createRemoteSource(); // config via getRemoteConfig (localStorage)
captured.length = 0;
fetchRoutes = { "/api/media?": () => jsonResponse({ items: [mediaItem({ id: 1 }), mediaItem({ id: 2 })], total: 57, page: 1, limit: 200 }) };

let page = await src.fetchPage({ offset: 0, limit: 200, filters: { remote_subfolders: ["root"] } });
let u = new URL(captured.at(-1).url);
assert.strictEqual(u.origin, SERVER_URL, "serverUrl résolu depuis la config");
assert.strictEqual(u.pathname, "/api/media");
assert.strictEqual(u.search, "?page=1&limit=200&subfolders=", "racine 'root' → subfolders= vide");
assert.strictEqual(page.images.length, 2, "items normalisés");
assert.strictEqual(page.images[0].path_canon, "srv:1");
assert.strictEqual(page.total_count, 57, "total_count = total serveur");
assert.strictEqual(page.total_db_count, 57);
assert.strictEqual(page.generated_thumbnails_count, 57, "pas de stats serveur → tout « généré »");
assert.strictEqual(page.filtered_count, 57);
ok("fetchPage : GET /api/media, total/items normalisés, generated=total");

// Page calculée depuis offset + limit borné à 200.
captured.length = 0;
await src.fetchPage({ offset: 400, limit: 200, filters: {} });
u = new URL(captured.at(-1).url);
assert.strictEqual(u.searchParams.get("page"), "3", "offset 400 / limit 200 → page 3");
assert.strictEqual(u.searchParams.get("limit"), "200");
captured.length = 0;
await src.fetchPage({ offset: 0, limit: 999, filters: {} });
u = new URL(captured.at(-1).url);
assert.strictEqual(u.searchParams.get("limit"), "200", "limit borné à 200");
assert.strictEqual(u.searchParams.get("page"), "1");
ok("page = floor(offset/limit)+1 ; limit borné à 200");

// Fallback GÉNÉRIQUE/lOCAL de buildMediaListQuery (compat ascendante) : utilisé
// quand aucune clé remote_* n'est fournie (appels directs/tests).
{
    const q = buildMediaListQuery({ folder_filters: ["a/b", "root", "trashcan"], tags_filter: ["ciel", "mer"], filename_search: "chat", startDate: "2024-01-01", endDate: "2024-12-31", favorite: true, sort: "name_asc" });
    assert.deepStrictEqual(q.getAll("subfolders"), ["a/b", ""], "fallback folder_filters → subfolders OU");
    assert.strictEqual(q.get("status"), "trashed", "fallback 'trashcan' → status=trashed");
    assert.deepStrictEqual(q.getAll("tags"), ["ciel", "mer"]);
    assert.strictEqual(q.get("q"), "chat");
    assert.strictEqual(q.get("from"), "2024-01-01");
    assert.strictEqual(q.get("to"), "2024-12-31");
    assert.strictEqual(q.get("favorite"), "1");
    assert.strictEqual(q.get("sort"), "name_asc");
}
ok("buildMediaListQuery : fallback générique/local (folder_filters/tags_filter/filename_search…)");

// Chaque filtre mappé (clés DÉDIÉES remote_*) → query exacte.
captured.length = 0;
await src.fetchPage({
    offset: 0, limit: 200,
    filters: {
        remote_subfolders: ["a/b", "root", "trashcan"],
        remote_tags: ["ciel", "mer"],
        remote_q: "chat",
        remote_from: "2024-01-01",
        remote_to: "2024-12-31",
        remote_favorite: true,
        remote_sort: "name_asc",
        remote_kind: "image",
    },
});
u = new URL(captured.at(-1).url);
assert.deepStrictEqual(u.searchParams.getAll("subfolders"), ["a/b", ""], "dossiers OU (racine = '')");
assert.strictEqual(u.searchParams.get("status"), "trashed", "'trashcan' → status=trashed");
assert.deepStrictEqual(u.searchParams.getAll("tags"), ["ciel", "mer"], "tags OU");
assert.strictEqual(u.searchParams.get("kind"), "image", "kind ← remote_kind");
assert.strictEqual(u.searchParams.get("q"), "chat", "q ← remote_q");
assert.strictEqual(u.searchParams.get("from"), "2024-01-01", "from ← remote_from");
assert.strictEqual(u.searchParams.get("to"), "2024-12-31", "to ← remote_to");
assert.strictEqual(u.searchParams.get("favorite"), "1");
assert.strictEqual(u.searchParams.get("sort"), "name_asc");
assert.ok(!u.search.includes("locked_folders") && !u.search.includes("format_filters"), "filtres internes/non supportés absents");
ok("mapping exact de kind/dossiers/tags/q/dates/favori/tri (filtres internes exclus)");

// Contrôle négatif : en mode serveur, les clés LOCALES sont ignorées dès que
// les clés remote_* sont présentes (séparation stricte des filtres par source).
captured.length = 0;
await src.fetchPage({
    offset: 0, limit: 200,
    filters: { folder_filters: ["local-x"], tags_filter: ["local-tag"], filename_search: "local-q", startDate: "2000-01-01" },
});
u = new URL(captured.at(-1).url);
assert.strictEqual(u.searchParams.getAll("subfolders").length, 0, "folder_filters local ignoré (remote_subfolders prime)");
assert.strictEqual(u.searchParams.getAll("tags").length, 0, "tags_filter local ignoré (remote_tags prime)");
assert.strictEqual(u.searchParams.get("q"), null, "filename_search local ignoré (remote_q prime)");
assert.strictEqual(u.searchParams.get("from"), null, "startDate local ignoré (remote_from prime)");
assert.deepStrictEqual(readRemoteFilters().remote_subfolders, [], "readRemoteFilters lit les défauts remote_*");
ok("contrôle négatif : filtres locaux ignorés en présence des clés remote_*");

// Pas de config → remoteGet refuse proprement (aucune requête).
setConfig(false);
await assert.rejects(() => src.fetchPage({ offset: 0, limit: 200 }), /non configuré/, "sans config → refus explicite");
setConfig(true);
ok("sans config serveur → fetchPage refuse (HolafFetchError 'non configuré')");

/* ─── 4. buildThumbnailUrl ─────────────────────────────────────────────── */
console.log("4. buildThumbnailUrl");
const tu = new URL(src.buildThumbnailUrl({ server_id: 5 }, { size: 129 }));
assert.strictEqual(tu.pathname, "/api/media/5/thumbnail");
assert.strictEqual(tu.searchParams.get("size"), "256", "129 → 256 (snap haut)");
const tu2 = new URL(src.buildThumbnailUrl({ server_id: 5 }, { size: 80 }));
assert.strictEqual(tu2.searchParams.get("size"), "128", "80 → 128");
const tu3 = src.buildThumbnailUrl({ path_canon: "srv:9" }, { size: 300 });
assert.ok(new URL(tu3).pathname.endsWith("/api/media/9/thumbnail"), "id dérivé de srv:<id>");
assert.strictEqual(new URL(tu3).searchParams.get("size"), "512");
src.setThumbnailCacheBuster("bench42");
const tu4 = new URL(src.buildThumbnailUrl({ server_id: 5 }, { size: 256 }));
assert.strictEqual(tu4.searchParams.get("v"), "bench42", "cache-buster ajouté");
src.setThumbnailCacheBuster("");
// PHASE 4 : la RÉVISION serveur (`thumb_rev`) est le cache-buster de la vignette
// (mutant M22 : sans elle, une vignette éditée resterait l'ancienne).
const tu5 = new URL(src.buildThumbnailUrl({ server_id: 5, thumb_rev: 4 }, { size: 256 }));
assert.strictEqual(tu5.searchParams.get("v"), "4", "thumb_rev → ?v=4");
const tu6 = new URL(src.buildThumbnailUrl({ server_id: 5, thumb_rev: 0 }, { size: 256 }));
assert.strictEqual(tu6.searchParams.get("v"), null, "thumb_rev 0 → aucun ?v= (URL minimale)");
ok("buildThumbnailUrl : size snappé + cache-buster (forçage explicite OU thumb_rev)");

/* ─── 5. loadThumbnail (raw → Response, Bearer, signal) ────────────────── */
console.log("5. loadThumbnail");
captured.length = 0;
fetchRoutes = { "/thumbnail": thumbResponse };
const ac = new AbortController();
const res = await src.loadThumbnail({ server_id: 5 }, { signal: ac.signal, priority: 1 });
assert.ok(res instanceof Response, "raw:true → Response (pas de throw)");
assert.strictEqual(res.status, 200);
const lu = new URL(captured.at(-1).url);
assert.strictEqual(lu.pathname, "/api/media/5/thumbnail");
assert.strictEqual(lu.searchParams.get("size"), "256", "size d'affichage par défaut (150) → 256");
assert.strictEqual(captured.at(-1).init.method, "GET");
assert.strictEqual(captured.at(-1).init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer injecté par la brique");
assert.ok(captured.at(-1).init.signal && typeof captured.at(-1).init.signal.aborted === "boolean", "signal relayé au fetch");
ok("loadThumbnail : GET thumbnail raw, size snappé, Authorization Bearer, signal");

// Un 4xx NE lève PAS en raw (la brique thumbcache lit err.status).
captured.length = 0;
fetchRoutes = { "/thumbnail": () => new Response("nope", { status: 404 }) };
const res404 = await src.loadThumbnail({ server_id: 6 }, {});
assert.strictEqual(res404.status, 404, "404 renvoyé sans throw (géré par la brique)");
ok("loadThumbnail : 404 renvoyé sans throw (raw)");

/* ─── 6. createThumbCache ──────────────────────────────────────────────── */
console.log("6. createThumbCache");
const cache = src.createThumbCache({ concurrency: 3 });
assert.strictEqual(cache.strategyName, "blob", "stratégie blob (Bearer)");
assert.strictEqual(cache.capacity, 1000, "capacité 1000");
assert.strictEqual(cache.concurrency, 3, "concurrence surchargée par l'hôte");
const cacheDefault = src.createThumbCache();
assert.ok(cacheDefault.concurrency >= 4 && cacheDefault.concurrency <= 6, "concurrence par défaut dans 4-6");
ok("createThumbCache : blob / capacity 1000 / concurrence 4-6 (surchargeable)");

// Le cache utilise BIEN loadThumbnail du provider (URL serveur + Bearer).
setConfig(true);
captured.length = 0;
objectUrls = 0;
fetchRoutes = { "/thumbnail": thumbResponse };
const cache2 = src.createThumbCache({ concurrency: 2 });
const handle = await cache2.request({ path_canon: "srv:8", server_id: 8 });
assert.ok(String(handle).startsWith("blob:"), "valeur = object URL (strategy blob)");
assert.ok(captured.some((c) => c.url.includes("/api/media/8/thumbnail") && c.init.headers.Authorization === `Bearer ${API_KEY}`),
    "la vignette est demandée via l'URL serveur AVEC Bearer");
ok("createThumbCache : request() passe par l'URL serveur + Authorization");

/* ─── 7. fetchFilterOptions ────────────────────────────────────────────── */
console.log("7. fetchFilterOptions");
captured.length = 0;
fetchRoutes = {
    "/api/media/folders": () => jsonResponse({ folders: [{ subfolder: "", count: 3 }, { subfolder: "a/b", count: 2 }], total: 5 }),
    "/api/media/tags": () => jsonResponse({ tags: [{ tag: "ciel", count: 2 }, { tag: "mer", count: 1 }], total: 2 }),
};
const opts = await src.fetchFilterOptions();
assert.deepStrictEqual(opts.subfolders, [{ path: "root", count: 3 }, { path: "a/b", count: 2 }], "'' → 'root'");
assert.deepStrictEqual(opts.tags, ["ciel", "mer"]);
assert.deepStrictEqual(opts.formats, [], "formats vide (filtres UI = étape 5)");
assert.strictEqual(opts.last_update_time, 0, "pas de last_update_time serveur");
ok("fetchFilterOptions : dossiers {path,count} + tags + formats vide");

/* ─── 8. Non supporté → null / no-op ; étape 4 fail-fast ───────────────── */
console.log("8. Non supporté / fail-fast");
assert.strictEqual(await src.fetchLastUpdateTime(), null, "pas de last-update-time (étape 6)");
assert.strictEqual(await src.fetchThumbnailStats(), null, "pas de stats serveur");
assert.strictEqual(await src.reportViewerActivity(true), null, "pas de heartbeat");
assert.strictEqual(src.loadEdits, null,
    "loadEdits null : les edits « .edt » sont rendus CÔTÉ SERVEUR (/preview)");
assert.strictEqual(await src.prioritizeThumbnails(["srv:1"]), null, "priorisation = no-op");
for (const m of ["runMetadataOperation", "extractMetadata", "injectMetadata", "prepareExport", "exportChunkUrl", "fetchExportChunk", "emptyTrashcan"]) {
    assert.strictEqual(src[m], null, `action ${m} = null (non supportée)`);
}
// ÉCRITURES (P2) : corbeille, restauration et tags sont implémentés.
for (const m of ["deleteImages", "restoreImages", "updateTags", "setTags"]) {
    assert.strictEqual(typeof src[m], "function", `action ${m} implémentée (P2)`);
}
assert.strictEqual(typeof src.resolveMediaUrl, "function", "resolveMediaUrl implémenté (étape 4)");
assert.strictEqual(typeof src.resolveInfo, "function", "resolveInfo implémenté (étape 4)");
assert.strictEqual(src.capabilities.edit, true, "édition serveur (phase 4)");
assert.strictEqual(src.capabilities.remoteEdition, true,
    "l'écriture passe par l'API distante (JAMAIS par /holaf/images/*)");
assert.strictEqual(src.capabilities.trash, true, "corbeille serveur (P2)");
assert.strictEqual(src.capabilities.restore, true, "restauration serveur (P2)");
assert.strictEqual(src.capabilities.tags, true, "écriture de tags serveur (P2)");
assert.strictEqual(src.capabilities.export, false);
assert.strictEqual(src.capabilities.extractInject, false);
assert.strictEqual(src.capabilities.favorite, true);
assert.strictEqual(src.capabilities.serverDownload, true);
assert.strictEqual(src.capabilities.pollDelta, true);
assert.strictEqual(src.capabilities.mediaPlayback, false, "lecture vidéo/audio désactivée (serveur)");
assert.strictEqual(src.capabilities.preloadFull, false, "pas de préchargement plein média (Bearer)");
ok("null/no-op explicites + resolveMediaUrl/resolveInfo implémentés + capabilities");

// fetchDelta (étape 6) : tête de page 1 + diff contre le curseur.
captured.length = 0;
fetchRoutes = {
    "/api/media?": () => jsonResponse({
        items: [mediaItem({ id: 9, filename: "neuf.png" }), mediaItem({ id: 8, filename: "huit.png" })],
        total: 2, page: 1, limit: 30,
    }),
};
const delta = await src.fetchDelta({ filters: {}, cursor: { ids: ["srv:8"], total: 1 } });
const du = new URL(captured.at(-1).url);
assert.strictEqual(du.pathname, "/api/media");
assert.strictEqual(du.searchParams.get("page"), "1", "tête = page 1");
assert.strictEqual(du.searchParams.get("limit"), "30", "borne de tête (REMOTE_POLL_LIMIT)");
assert.strictEqual(delta.images.length, 1, "1 nouveau média (srv:9)");
assert.strictEqual(delta.images[0].path_canon, "srv:9", "item normalisé");
assert.strictEqual(delta.total_count, 2, "total serveur autoritaire");
assert.strictEqual(delta.resync_reason, null, "diff cohérent → pas de resync");
assert.deepStrictEqual(delta.removed_path_canons, [], "retraits individuels inconnus");
ok("fetchDelta : tête page 1 + nouveaux vs curseur (contrat étape 6)");

// favorite / download = réellement supportés (endpoints serveur).
captured.length = 0;
fetchRoutes = { "/api/media/favorite": () => jsonResponse({ updated: 2, skipped: [] }) };
const fav = await src.favorite(["srv:1", "srv:2"]);
assert.deepStrictEqual(fav, { updated: 2, skipped: [] });
assert.strictEqual(captured.at(-1).url, `${SERVER_URL}/api/media/favorite`);
assert.deepStrictEqual(JSON.parse(captured.at(-1).init.body), { ids: [1, 2], favorite: true });
const dl = await src.download(["srv:5"]);
assert.strictEqual(dl[0].url, `${SERVER_URL}/api/media/5/download`);
ok("favorite (bulk) + download (URLs) réellement supportés");

/* ─── 9. Enregistrement conditionnel ───────────────────────────────────── */
console.log("9. Enregistrement conditionnel du provider");
setConfig(false);
GallerySource.unregister("remote");
assert.strictEqual(isRemoteConfigured(), false, "sans config → non configuré");
assert.strictEqual(ensureRemoteSourceRegistered(), false, "sans config → PAS d'enregistrement");
assert.ok(!GallerySource.has("remote"), "provider absent du registre");
// Contrôle négatif : un provider enregistré sans config serait une entorse au garde-fou.
assert.strictEqual(switchMod.evaluateSourceSwitch("remote").reason, "not-configured");

setConfig(true);
assert.strictEqual(isRemoteConfigured(), true);
assert.strictEqual(ensureRemoteSourceRegistered(), true, "config complète → enregistré");
assert.ok(GallerySource.has("remote"), "provider 'remote' présent");
assert.strictEqual(ensureRemoteSourceRegistered(), true, "idempotent");
const remoteStatus = switchMod.getRemoteStatus();
assert.strictEqual(remoteStatus.configured, true);
assert.strictEqual(remoteStatus.hasProvider, true, "le garde-fou ouvre la bascule (hasProvider)");
assert.strictEqual(switchMod.evaluateSourceSwitch("remote").ok, true, "bascule autorisée");
ok("provider enregistré SSI serveur configuré ; garde-fou étape 1 ouvert sans autre modif");

/* ─── 10. Bascule local→remote → la grille se remplit (jsdom) ──────────── */
console.log("10. Bascule + rendu de la grille serveur");
// Serveur configuré (déjà) → on importe le viewer réel APRÈS l'enregistrement.
const { default: viewer } = await import("./holaf_image_viewer.js");

const galleryEl = document.getElementById("holaf-viewer-gallery");
Object.defineProperty(galleryEl, "clientWidth", { value: 400, configurable: true });
Object.defineProperty(galleryEl, "clientHeight", { value: 600, configurable: true });
Object.defineProperty(galleryEl, "scrollTop", { value: 0, configurable: true, writable: true });
galleryEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600, x: 0, y: 0, toJSON() {} });

captured.length = 0;
objectUrls = 0;
fetchRoutes = {
    "/api/media/folders": () => jsonResponse({ folders: [{ subfolder: "", count: 3 }], total: 3 }),
    "/api/media/tags": () => jsonResponse({ tags: [{ tag: "ciel", count: 2 }], total: 2 }),
    "/api/media/": (url) => (String(url).includes("/thumbnail") ? thumbResponse() : jsonResponse({ items: [], total: 0 })),
    "/api/media?": () => jsonResponse({
        items: [
            mediaItem({ id: 1, filename: "serveur1.png", subfolder: "", created_at: "2024-05-03T10:00:00Z" }),
            mediaItem({ id: 2, filename: "serveur2.png", subfolder: "", created_at: "2024-05-02T10:00:00Z" }),
            mediaItem({ id: 3, filename: "clip.mp4", subfolder: "", created_at: "2024-05-01T10:00:00Z", kind: "video" }),
        ],
        total: 3, page: 1, limit: 200,
    }),
};

imageViewerState.setState({ ui: { gallery_source: "local", thumbnail_size: 150 }, filters: { folder_filters: ["root"] } });
viewer.isLoading = false;
// Le panneau n'est pas ouvert dans ce test : on fournit un panelElements factice
// (suffisant : setLoadingState n'utilise que getElementById) pour que le wrapper
// viewer.syncGallery() rende RÉELLEMENT la grille.
viewer.panelElements = {};
viewer.settings = viewer.settings || {};

const switched = await switchMod.applySourceSwitch(viewer, "remote");
assert.strictEqual(switched.ok, true, "bascule acceptée");
assert.strictEqual(GallerySource.activeId(), "remote", "source active = remote");
assert.strictEqual(imageViewerState.getState().ui.gallery_source, "remote");
assert.strictEqual(dataMod.PAGE_SIZE, 200, "PAGE_SIZE aligné sur le pageSize serveur (200)");

// La grille se remplit de médias serveur.
await sleep(150);
const st = imageViewerState.getState();
assert.strictEqual(st.totalCount, 3, "total_count serveur");
assert.strictEqual(st.images.length, 3, "tableau creux dimensionné sur le total serveur");
const cells = Array.from(document.querySelectorAll("#holaf-viewer-gallery [data-path-canon]"));
assert.ok(cells.length > 0, `des cellules sont rendues (${cells.length})`);
const renderedIds = cells.map((c) => c.dataset.pathCanon);
assert.ok(renderedIds.every((id) => id.startsWith("srv:")), "cellules liées aux médias serveur (srv:<id>)");
assert.ok(renderedIds.includes("srv:1"), "le média serveur 1 est affiché");

// Les vignettes sont demandées avec le bon size + Authorization.
const thumbReqs = captured.filter((c) => c.url.includes("/api/media/") && c.url.includes("/thumbnail"));
assert.ok(thumbReqs.length > 0, `vignettes serveur demandées (${thumbReqs.length})`);
for (const req of thumbReqs) {
    const t = new URL(req.url);
    assert.strictEqual(t.searchParams.get("size"), "256", "taille d'affichage 150 → snap 256");
    assert.strictEqual(req.init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer sur chaque vignette");
}
assert.ok(objectUrls > 0, "les vignettes blob ont produit des object URLs (affichage)");
assert.ok(document.querySelectorAll("#holaf-viewer-gallery img").length > 0, "des <img> de vignette sont dessinées");
ok("bascule → PAGE_SIZE 200, grille peuplée de srv:<id>, vignettes size=256 + Bearer");

// Retour local : la source redevient locale et PAGE_SIZE repasse à 500.
const back = await switchMod.applySourceSwitch(viewer, "local");
await sleep(30);
assert.strictEqual(back.ok, true);
assert.strictEqual(GallerySource.activeId(), "local");
assert.strictEqual(dataMod.PAGE_SIZE, 500, "PAGE_SIZE revenu à 500 en local (mode local inchangé)");
ok("retour local : source et PAGE_SIZE (500) restaurés");

/* ─── 11. ÉDITION EN LIGNE (phase 4) ──────────────────────────────────── */
console.log("11. Édition en ligne : preview préféré, PUT/DELETE édition, project, buster");
{
    const pngBytes = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
    const imageResponse = () => new Response(pngBytes(), { status: 200, headers: { "content-type": "image/png" } });

    // (a) IMAGE ÉDITÉE : /preview est servi EN PRIORITÉ (mutant M21 : servir
    //     encore /download après édition laisserait l'original s'afficher).
    for (const flag of [{ has_edition: true }, { has_edits: true }]) {
        captured.length = 0;
        fetchRoutes = {
            "/api/media/1/preview": () => imageResponse(),
            "/api/media/1/download": () => imageResponse(),
        };
        const res = await src.resolveMediaUrl(normalizeItem(mediaItem({ id: 1, ...flag })), {});
        assert.ok(String(res.url).startsWith("blob:"), "objectURL rendu");
        const paths = captured.map((c) => new URL(c.url).pathname);
        assert.ok(paths.some((p) => p.endsWith("/api/media/1/preview")),
            `édition (${Object.keys(flag)[0]}) → /preview servi`);
        assert.ok(!paths.some((p) => p.endsWith("/download")),
            `édition (${Object.keys(flag)[0]}) → /download NON appelé (M21)`);
        assert.strictEqual(captured.at(-1).init.headers.Authorization, `Bearer ${API_KEY}`,
            "Bearer sur /preview");
    }
    ok("resolveMediaUrl : /preview servi dès qu'une édition existe (has_edition OU has_edits), avec Bearer");

    // (b) SANS édition : /download (comportement inchangé, aucun /preview inutile).
    captured.length = 0;
    fetchRoutes = {
        "/api/media/1/preview": () => imageResponse(),
        "/api/media/1/download": () => imageResponse(),
    };
    await src.resolveMediaUrl(normalizeItem(mediaItem({ id: 1 })), {});
    {
        const paths = captured.map((c) => new URL(c.url).pathname);
        assert.ok(paths.some((p) => p.endsWith("/api/media/1/download")), "sans édition → /download");
        assert.ok(!paths.some((p) => p.endsWith("/preview")), "sans édition → aucun /preview");
    }
    ok("resolveMediaUrl : sans édition, /download seul (aucun appel d'aperçu inutile)");

    // (c) Repli HONNÊTE : 202 (render_pending), 503 (render_failed /
    //     edition_unavailable) et 404 → l'original est servi, jamais le JSON.
    for (const status of [202, 503, 404]) {
        captured.length = 0;
        fetchRoutes = {
            "/api/media/1/preview": () => new Response(
                JSON.stringify({ code: "render_pending", status: "pending" }),
                { status, headers: { "content-type": "application/json" } }),
            "/api/media/1/download": () => imageResponse(),
        };
        const res = await src.resolveMediaUrl(normalizeItem(mediaItem({ id: 1, has_edition: true })), {});
        const paths = captured.map((c) => new URL(c.url).pathname);
        assert.ok(paths.some((p) => p.endsWith("/preview")), `préview tenté (${status})`);
        assert.ok(paths.some((p) => p.endsWith("/download")), `repli /download sur ${status}`);
        // Le blob servi est bien l'IMAGE (jamais le corps JSON du 202/503).
        assert.ok(String(res.url).startsWith("blob:"));
        assert.strictEqual(captured.at(-1).init.headers.Authorization, `Bearer ${API_KEY}`,
            "Bearer sur le repli aussi");
    }
    ok("resolveMediaUrl : 202/503/404 sur /preview → repli /download (jamais un JSON servi comme image)");

    // (d) 401/403 sur /preview : erreur typée (aucun repli silencieux).
    captured.length = 0;
    fetchRoutes = {
        "/api/media/1/preview": () => new Response("nope", { status: 401 }),
        "/api/media/1/download": () => imageResponse(),
    };
    await assert.rejects(() => src.resolveMediaUrl(normalizeItem(mediaItem({ id: 1, has_edition: true })), {}),
        (e) => e.status === 401, "401 sur /preview → erreur typée 401");
    assert.ok(!captured.some((c) => c.url.includes("/download")), "aucun repli sur 401");
    ok("resolveMediaUrl : 401/403 → erreur typée (pas de repli silencieux)");

    // (e) PUT /api/media/<id>/edition : multipart data + ext + project, Bearer,
    //     FormData NON sérialisé en JSON (aucun Content-Type forcé) → mutant M19.
    captured.length = 0;
    fetchRoutes = {
        "/api/media/12/edition": () => jsonResponse({
            id: 12, has_edits: true, has_edition: true, has_project: true, thumb_rev: 5,
        }),
    };
    const saved = await src.saveEdition("srv:12", {
        blob: pngBytes(),
        ext: ".png",
        project: new Blob([JSON.stringify({ info: {}, layers: [] })], { type: "application/json" }),
        filename: "chat.png",
    });
    {
        const req = captured.at(-1);
        assert.strictEqual(new URL(req.url).pathname, "/api/media/12/edition", "PUT /api/media/<id>/edition");
        assert.strictEqual(req.init.method, "PUT", "méthode PUT (la route accepte PUT|POST)");
        assert.strictEqual(req.init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer du pack (M19)");
        assert.ok(req.init.body instanceof FormData, "corps multipart (FormData)");
        assert.strictEqual(req.init.body.get("ext"), ".png", "part ext");
        assert.ok(req.init.body.get("data") instanceof Blob, "part data (le rendu)");
        assert.ok(req.init.body.get("project") instanceof Blob, "part project (calques)");
        assert.strictEqual(req.init.headers["Content-Type"], undefined,
            "aucun Content-Type JSON forcé (frontière multipart posée par le navigateur)");
        assert.strictEqual(saved.thumb_rev, 5, "le retour _media_json est rendu à l'appelant");
        assert.strictEqual(saved.has_edition, true);
    }
    // Sans project : la part « project » est absente (l'ancien projet est oublié).
    captured.length = 0;
    await src.saveEdition("srv:12", { blob: pngBytes(), ext: "png", filename: "chat.png" });
    assert.strictEqual(captured.at(-1).init.body.get("project"), null, "project absent quand aucun calque");
    assert.strictEqual(captured.at(-1).init.body.get("ext"), ".png", "ext normalisée avec son point");
    ok("saveEdition : PUT multipart (data/ext/project) AVEC Bearer, FormData brut, retour _media_json");

    // (f) DELETE /api/media/<id>/edition : « Réinitialiser les modifications ».
    captured.length = 0;
    fetchRoutes = {
        "/api/media/12/edition": () => jsonResponse({
            id: 12, has_edits: false, has_edition: false, has_project: false, thumb_rev: 6,
        }),
    };
    const reset = await src.resetEdition("srv:12");
    {
        const req = captured.at(-1);
        assert.strictEqual(new URL(req.url).pathname, "/api/media/12/edition");
        assert.strictEqual(req.init.method, "DELETE", "DELETE /api/media/<id>/edition");
        assert.strictEqual(req.init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer sur le DELETE");
        assert.strictEqual(reset.has_edition, false, "retour : has_edition false");
        assert.strictEqual(reset.thumb_rev, 6, "thumb_rev incrémenté par le serveur");
    }
    ok("resetEdition : DELETE /api/media/<id>/edition avec Bearer, retour _media_json");

    // (g) GET /api/media/<id>/project : projet à calques (200) ou null (404/503).
    captured.length = 0;
    fetchRoutes = { "/api/media/12/project": () => jsonResponse({ info: {}, layers: [{ id: 1 }] }) };
    const proj = await src.resolveEditionProject("srv:12");
    assert.ok(proj instanceof Blob && proj.size > 0, "projet à calques rendu en Blob");
    assert.strictEqual(new URL(captured.at(-1).url).pathname, "/api/media/12/project");
    assert.strictEqual(captured.at(-1).init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer sur /project");
    for (const status of [404, 503]) {
        fetchRoutes = { "/api/media/12/project": () => jsonResponse({ code: "project_absent" }, status) };
        assert.strictEqual(await src.resolveEditionProject("srv:12"), null,
            `${status} sur /project → null (repli image)`);
    }
    fetchRoutes = { "/api/media/12/project": () => new Response("nope", { status: 401 }) };
    await assert.rejects(() => src.resolveEditionProject("srv:12"), (e) => e.status === 401,
        "401 sur /project → erreur typée");
    ok("resolveEditionProject : GET /project (Bearer) → Blob ; 404/503 → null ; 401 → erreur typée");

    // (h) loadThumbnail porte le cache-buster thumb_rev (mutant M22).
    captured.length = 0;
    fetchRoutes = { "/thumbnail": thumbResponse };
    await src.loadThumbnail({ server_id: 5, thumb_rev: 9 }, {});
    {
        const u = new URL(captured.at(-1).url);
        assert.strictEqual(u.searchParams.get("v"), "9", "loadThumbnail : ?v=<thumb_rev>");
        assert.strictEqual(u.searchParams.get("size"), "256");
    }
    captured.length = 0;
    await src.loadThumbnail({ server_id: 5, thumb_rev: 0 }, {});
    assert.strictEqual(new URL(captured.at(-1).url).searchParams.get("v"), null,
        "sans révision : aucun ?v=" );
    ok("loadThumbnail : cache-buster = thumb_rev (vignette éditée rechargée)");

    // (i) Endpoints exposés (le volet miniPaint s'appuie dessus).
    assert.strictEqual(remoteMod.REMOTE_ENDPOINTS.preview(3), "media/3/preview");
    assert.strictEqual(remoteMod.REMOTE_ENDPOINTS.project(3), "media/3/project");
    assert.strictEqual(remoteMod.REMOTE_ENDPOINTS.edition(3), "media/3/edition");
    assert.strictEqual(remoteMod.hasServerEdition({ has_edition: true }), true);
    assert.strictEqual(remoteMod.hasServerEdition({ has_edits: true }), true);
    assert.strictEqual(remoteMod.hasServerEdition({}), false);
    ok("REMOTE_ENDPOINTS : preview/project/edition + hasServerEdition");
}

/* ─── 12. Contrôles négatifs ───────────────────────────────────────────── */
console.log("12. Contrôles négatifs");
// (a) snap vers le bas → rouge : la valeur 129 doit être 256, jamais 128.
assert.notStrictEqual(snapThumbSize(129), 128);
// (b) mapping absent → rouge : path_canon doit être srv:<id> (pas l'id brut).
assert.strictEqual(normalizeItem({ id: 1, filename: "a.png" }).path_canon, "srv:1");
assert.notStrictEqual(normalizeItem({ id: 1, filename: "a.png" }).path_canon, 1);
// (c) provider enregistré sans config → rouge : non configuré ⇒ non enregistré.
setConfig(false);
GallerySource.unregister("remote");
assert.strictEqual(ensureRemoteSourceRegistered(), false, "sans config : pas d'enregistrement (contrôle)");
assert.strictEqual(GallerySource.has("remote"), false);
setConfig(true);
ensureRemoteSourceRegistered();
ok("contrôles négatifs : snap vers le haut, mapping srv:<id>, enregistrement conditionnel");

console.log(`\n✅ Test provider de source serveur (étape 2) : ${n} groupes PASSENT`);

// jsdom (pretendToBeVisual) entretient une boucle rAF : on termine franchement
// une fois tous les assertions passées (aucun handle ni requête ne doit survivre).
dom.window.close();
process.exit(0);

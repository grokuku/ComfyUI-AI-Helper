// Test P2 — ÉCRITURES de la galerie du pack sur la source « SERVEUR ».
// Usage : node js/test_iv_remote_write_actions.mjs
//
// CONTEXTE : jusqu'à P2 la source `remote` était en LECTURE SEULE
// (`capabilities.trash = false`, `deleteImages/restoreImages = null`). Ce test
// verrouille la bascule, qui doit être pilotée UNIQUEMENT par les CAPACITÉS
// (aucun `if (source === 'remote')` dans l'UI) :
//
//   1. i18n : les clés ajoutées existent en FR ET en EN, avec parité stricte des
//      interpolations et AUCUN emoji (★ U+2605 tombe dans \u{2600}-\u{27BF}) ;
//   2. source LOCALE : le bouton TAGS reste INACTIF (capacité `tags` absente,
//      contrat fail-closed) et n'émet AUCUNE écriture serveur ; une suppression
//      locale part vers l'endpoint LOCAL, jamais vers /api/media/* ;
//   3. source SERVEUR : les boutons Supprimer / Restaurer / Tags sont ACTIFS par
//      le seul effet des capacités — aucun code UI nouveau ;
//   4. `deleteImages` envoie les ids NUMÉRIQUES du serveur (jamais le
//      `path_canon`) puis déclenche la resynchronisation de l'hôte ET le motif
//      `resync_reason:'removed'` (consommé une seule fois) ;
//   5. CONFIRMATION avant suppression (annuler ⇒ aucune requête) et avant
//      restauration (convention existante du pack : `AIH.ask`) ;
//   6. `updateTags` émet `{ids, add, remove}` (jamais une concaténation) et
//      patche l'item EN PLACE, sans re-fetch de la liste ;
//   7. ÉCHEC serveur (403 « Accès refusé » du garde propriétaire, 500) : message
//      COMPRÉHENSIBLE, aucun état optimiste persistant (revert), aucune trace
//      technique dans l'UI ;
//   8. RETOUR ARRIÈRE : capacités remises à false + méthodes à null (état
//      d'avant P2) ⇒ boutons inactifs, ZÉRO requête d'écriture.
//
// Contrôles par mutation (voir le livrable) : suppression sans confirmation (m1),
// `caps.trash` sorti du gating (m2), resync oublié après suppression (m3), ids
// envoyés en `path_canon` (m4) et `updateTags` qui concatène au lieu d'émettre
// `{add, remove}` (m5) rendent respectivement §5, §3, §4, §4 et §6 ROUGES.
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_iv_remote_write_actions");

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
globalThis.URL.createObjectURL = () => "blob:mock-write";
globalThis.URL.revokeObjectURL = () => {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };

/* ─── 1. i18n : parité FR/EN + aucun emoji, AVANT tout import du viewer ───── */
console.log("1. i18n FR/EN des clés d'écriture (tags + refus serveur)");
await import("./aih_i18n.js");
await import("./aih_strings.js");
const I18n = window.AIH.I18n;
assert.ok(I18n && typeof I18n.t === "function", "AIH.I18n exposé");
const WRITE_KEYS = [
    "iv.tagsActionShort", "iv.tagsActionTitle", "iv.tagsActionMsg",
    "iv.tagAdd", "iv.tagAddMsg", "iv.tagRemove", "iv.tagRemoveMsg",
    "iv.tagRemoveNone", "iv.tagInvalid", "iv.tagSaved", "iv.tagFailed",
    "iv.writeRefused", "iv.writePartial", "iv.writeNoTarget",
];
const NO_EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u; // ★ U+2605 inclus
const holders = (s) => (s.match(/\{[a-zA-Z_]+\}/g) || []).sort().join(",");
const frText = {};
const enText = {};
I18n.setLocale("fr");
for (const key of WRITE_KEYS) {
    frText[key] = I18n.t(key);
    assert.notStrictEqual(frText[key], key, `clé FR présente : ${key}`);
    assert.ok(frText[key].trim().length > 0, `clé FR non vide : ${key}`);
    assert.ok(!NO_EMOJI.test(frText[key]), `clé FR sans emoji : ${key} (${frText[key]})`);
}
I18n.setLocale("en");
for (const key of WRITE_KEYS) {
    enText[key] = I18n.t(key);
    assert.notStrictEqual(enText[key], key, `clé EN présente : ${key}`);
    assert.ok(enText[key].trim().length > 0, `clé EN non vide : ${key}`);
    assert.ok(!NO_EMOJI.test(enText[key]), `clé EN sans emoji : ${key} (${enText[key]})`);
}
for (const key of WRITE_KEYS) {
    assert.strictEqual(holders(frText[key]), holders(enText[key]), `interpolations identiques FR/EN : ${key}`);
}
I18n.setLocale("fr");
assert.strictEqual(I18n.t("iv.tagAdd"), "Ajouter un tag");
assert.strictEqual(I18n.t("iv.writeNoTarget"), "Aucun média valide à traiter.");
I18n.setLocale("en");
assert.strictEqual(I18n.t("iv.tagAdd"), "Add a tag");
I18n.setLocale("fr");
ok(`${WRITE_KEYS.length} clés FR + EN, parité stricte, aucun emoji (★ interdit respecté)`);

/* ─── 2. Environnement : serveur factice + modules réels ──────────────────── */
const SERVER_URL = "https://aih.example.com";
const API_KEY = "tok-write";
window.localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: SERVER_URL, apiKey: API_KEY }));

const captured = [];
const jsonResponse = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const blobResponse = () =>
    new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200, headers: { "content-type": "image/png" } });

// État SERVEUR simulé : les routes d'écriture le mutent, la liste le reflète —
// comme le vrai backend (récap `{trashed|restored|updated, skipped}`).
const writeStatus = { delete: 200, restore: 200, tags: 200 };
const deleteRecap = { trashed: 0, skipped: [] };
const restoreRecap = { restored: 0, skipped: [] };
const tagsRecap = { updated: 0, skipped: [] };
const SERVER_ITEMS = [
    { id: 42, filename: "a.png", kind: "image", size: 10, created_at: "2026-10-01 10:00:00", favorite: 0, status: "complete", trashed: 0, tags: ["Ciel"], has_prompt: 0, has_workflow: 0 },
    { id: 43, filename: "b.png", kind: "image", size: 20, created_at: "2026-10-01 10:00:01", favorite: 0, status: "complete", trashed: 0, tags: [], has_prompt: 0, has_workflow: 0 },
];
const rawItems = () => SERVER_ITEMS.map((it) => ({ ...it, tags: it.tags.slice() }));

globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    captured.push({ url: u, init });
    if (u.includes("/holaf/utilities/settings")) return jsonResponse({ ImageViewerUI: {} });
    if (u.includes("/holaf/image-viewer/save-settings")) return jsonResponse({ status: "ok" });
    // ── Écritures LOCALES (jamais appelées en mode serveur) ──
    if (u.includes("/holaf/images/delete")) return jsonResponse({ deleted_count: 1, message: "local ok" });
    if (u.includes("/holaf/images/restore")) return jsonResponse({ restored_count: 1, message: "local ok" });
    // ── Écritures SERVEUR ──
    if (u.endsWith("/api/media/delete")) {
        if (writeStatus.delete >= 400) return jsonResponse({ error: "Accès refusé" }, writeStatus.delete);
        const body = JSON.parse(init.body || "{}");
        if (deleteRecap.skipped.length === 0) {
            for (const it of SERVER_ITEMS) if (body.ids.includes(it.id)) { it.status = "trashed"; it.trashed = 1; }
            return jsonResponse({ trashed: body.ids.length, skipped: [] });
        }
        return jsonResponse({ ...deleteRecap });
    }
    if (u.endsWith("/api/media/restore")) {
        if (writeStatus.restore >= 400) return jsonResponse({ error: "Accès refusé" }, writeStatus.restore);
        const body = JSON.parse(init.body || "{}");
        if (restoreRecap.skipped.length === 0) {
            for (const it of SERVER_ITEMS) if (body.ids.includes(it.id)) { it.status = "complete"; it.trashed = 0; }
            return jsonResponse({ restored: body.ids.length, skipped: [] });
        }
        return jsonResponse({ ...restoreRecap });
    }
    if (u.endsWith("/api/media/tags")) {
        if (writeStatus.tags >= 400) return jsonResponse({ error: "Accès refusé" }, writeStatus.tags);
        const body = JSON.parse(init.body || "{}");
        if (tagsRecap.skipped.length === 0) {
            for (const it of SERVER_ITEMS) {
                if (!body.ids.includes(it.id)) continue;
                const rm = new Set((body.remove || []).map((x) => x.toLowerCase()));
                it.tags = it.tags.filter((x) => !rm.has(x.toLowerCase()));
                const seen = new Set(it.tags.map((x) => x.toLowerCase()));
                for (const tag of (body.add || [])) {
                    if (seen.has(tag.toLowerCase())) continue;
                    seen.add(tag.toLowerCase());
                    it.tags.push(tag);
                }
            }
            return jsonResponse({ updated: body.ids.length, skipped: [] });
        }
        return jsonResponse({ ...tagsRecap });
    }
    if (u.includes("/thumbnail")) return blobResponse();
    if (/\/api\/media(\?|$)/.test(u)) {
        const items = rawItems();
        return jsonResponse({ items, total: items.length, page: 1, limit: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
};
window.fetch = globalThis.fetch;

// Boîte de dialogue STUBBÉE (le module aih_dialog.js n'est pas chargé ici) :
// on enregistre les appels et on répond par une file d'attente.
const dialogs = { ask: [], prompt: [], answers: [], promptAnswers: [] };
window.AIH = window.AIH || {};
globalThis.AIH = window.AIH; // les modules référencent AIH (global) ET window.AIH
window.AIH.ask = async (opts) => {
    dialogs.ask.push(opts);
    return dialogs.answers.length ? dialogs.answers.shift() : true;
};
window.AIH.prompt = async (title, message, placeholder) => {
    dialogs.prompt.push({ title, message, placeholder });
    return dialogs.promptAnswers.length ? dialogs.promptAnswers.shift() : null;
};
const resetDialogs = () => { dialogs.ask.length = 0; dialogs.prompt.length = 0; dialogs.answers.length = 0; dialogs.promptAnswers.length = 0; };

const { imageViewerState } = await import("./image_viewer/image_viewer_state.js");
const { GallerySource } = await import("./image_viewer/image_viewer_source.js");
const remoteSource = await import("./image_viewer/image_viewer_source_remote.js");
const { normalizeItem } = remoteSource;
const dataMod = await import("./image_viewer/image_viewer_data.js");
const { UI } = await import("./image_viewer/image_viewer_ui.js");
const { attachActionListeners, updateActionButtonsState, handleDelete, handleRestore, handleEditTags, mergeTags } =
    await import("./image_viewer/image_viewer_actions.js");

let loadFilteredImagesCalls = 0;
const viewerStub = {
    settings: {},
    saveSettings() {},
    loadFilteredImages() { loadFilteredImagesCalls++; return Promise.resolve(); },
    _showZoomedView() {},
    _showFullscreenView() {},
    _updateActionButtonsState() { return updateActionButtonsState(viewerStub); },
};

UI.init(document.getElementById("iv-ui-root"), {
    getViewer: () => viewerStub,
    onFilterChange: () => {},
    onResetFilters: () => {},
});

const btnDelete = document.getElementById("holaf-viewer-btn-delete");
const btnRestore = document.getElementById("holaf-viewer-btn-restore");
const btnTags = document.getElementById("holaf-viewer-btn-tags");
assert.ok(btnDelete && btnRestore, "les boutons Supprimer / Restaurer existent dans le groupe Actions");
assert.ok(btnTags, "le bouton Tags existe dans le groupe Actions");
assert.strictEqual(btnTags.title, I18n.t("iv.tagsActionTitle"), "infobulle du bouton Tags = libellé i18n");
assert.strictEqual(btnTags.textContent.trim(), I18n.t("iv.tagsActionShort"), "libellé du bouton Tags = i18n (aucun emoji)");
assert.ok(btnTags.querySelector("svg"), "l'icône du bouton Tags vient de la brique (aih_icons)");

attachActionListeners(viewerStub);

const isConfigured = remoteSource.ensureRemoteSourceRegistered();
assert.strictEqual(isConfigured, true, "provider 'remote' enregistré (config serveur présente)");
// Instance du provider serveur (les helpers de resync sont au niveau du MODULE :
// une instance créée ici partage le même état que celle du registre).
const remote = remoteSource.default();
assert.strictEqual(remote.id, "remote");

const writeCalls = (needle) => captured.filter((c) => c.url.includes(needle));
const serverWrites = () => captured.filter((c) => /\/api\/media\/(delete|restore|tags|purge)$/.test(c.url));
const listCalls = () => captured.filter((c) => /\/api\/media(\?|$)/.test(c.url));
const bodyOf = (call) => JSON.parse(call.init.body || "{}");

/** Installe les items de l'état ET la fenêtre 0 (sinon `at()` renvoie un trou). */
function setItems(items) {
    imageViewerState.setState({ images: items, totalCount: items.length });
    dataMod.setWindowLoaded(imageViewerState.getState(), 0, imageViewerState.getState().images);
}

/* ─── 3. Source LOCALE : bouton Tags inactif, aucune écriture SERVEUR ────── */
console.log("2. Source locale : bouton Tags inactif (capacité absente), aucune écriture serveur");
{
    GallerySource.setActive("local");
    dataMod.rebindSourceCollection();
    const LOCAL_ITEMS = [
        { path_canon: "loc/1.png", filename: "1.png", subfolder: "loc", format: "PNG", mtime: 2, is_trashed: false, tags: [] },
        { path_canon: "loc/2.png", filename: "2.png", subfolder: "loc", format: "PNG", mtime: 1, is_trashed: false, tags: [] },
    ];
    setItems(LOCAL_ITEMS);
    imageViewerState.setState({
        ui: { ...imageViewerState.getState().ui, gallery_source: "local", view_mode: "gallery" },
        selectedImages: new Set([LOCAL_ITEMS[0]]),
    });

    captured.length = 0;
    resetDialogs();
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnTags.disabled, true, "bouton Tags DÉSACTIVÉ en local (capacité `tags` absente)");
    // Le local, lui, SAIT supprimer/restaurer : le gating n'est pas un « tout ou
    // rien », il suit la matrice du provider.
    assert.strictEqual(btnDelete.disabled, false, "Supprimer actif en local (trash:true, item vivant)");
    assert.strictEqual(btnRestore.disabled, true, "Restaurer inactif en local sur un item vivant (gating d'item)");

    // Clic sur Tags : aucun dialogue, aucune requête.
    btnTags.click();
    await sleep(20);
    assert.strictEqual(dialogs.ask.length, 0, "aucun dialogue ouvert par un clic sur Tags en local");
    assert.strictEqual(captured.length, 0, "aucune requête émise par un clic sur Tags en local");
    assert.strictEqual(await handleEditTags(viewerStub), false, "handler = no-op hors capacité");

    // Suppression LOCALE : elle part vers l'endpoint local, JAMAIS vers l'API.
    dialogs.answers.push(true);
    await handleDelete(viewerStub);
    await sleep(20);
    assert.strictEqual(writeCalls("/holaf/images/delete").length, 1, "suppression locale → /holaf/images/delete");
    assert.strictEqual(serverWrites().length, 0, "AUCUNE écriture serveur en mode local");
}
ok("local : Tags inactif et sans effet, suppression locale non détournée vers /api/media/*");

/* ─── 4. Source SERVEUR : boutons actifs par les CAPACITÉS seules ─────────── */
console.log("3. Source serveur : Supprimer / Restaurer / Tags actifs (capacités)");
SERVER_ITEMS[0].status = "complete"; SERVER_ITEMS[0].trashed = 0;
SERVER_ITEMS[1].status = "complete"; SERVER_ITEMS[1].trashed = 0;
SERVER_ITEMS[0].tags = ["Ciel"]; SERVER_ITEMS[1].tags = [];
let REMOTE_ITEMS = [];
{
    GallerySource.setActive("remote");
    dataMod.rebindSourceCollection();
    REMOTE_ITEMS = rawItems().map(normalizeItem);
    setItems(REMOTE_ITEMS);
    imageViewerState.setState({
        ui: { ...imageViewerState.getState().ui, gallery_source: "remote", view_mode: "gallery" },
        selectedImages: new Set([imageViewerState.getState().images[0]]),
    });

    captured.length = 0;
    resetDialogs();
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnDelete.disabled, false, "Supprimer ACTIF en mode serveur (caps.trash = true)");
    assert.strictEqual(btnRestore.disabled, true, "Restaurer inactif : l'item sélectionné n'est pas en corbeille");
    assert.strictEqual(btnTags.disabled, false, "Tags ACTIF en mode serveur (caps.tags = true)");
    assert.strictEqual(captured.length, 0, "l'état des boutons n'émet aucune requête");
}
ok("serveur : les trois boutons se réactivent par la seule matrice de capacités");

/* ─── 5. Suppression : confirmation + ids numériques + resync ────────────── */
console.log("4. Suppression serveur : confirmation, ids numériques, resync 'removed'");
{
    // (a) ANNULATION → aucune requête (la confirmation est OBLIGATOIRE).
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push(false);
    loadFilteredImagesCalls = 0;
    await handleDelete(viewerStub);
    await sleep(20);
    assert.strictEqual(dialogs.ask.length, 1, "une confirmation est demandée avant la suppression");
    assert.strictEqual(dialogs.ask[0].title, I18n.t("iv.confirmDelete"), "titre = confirmation de suppression i18n");
    assert.strictEqual(serverWrites().length, 0, "ANNULER n'émet AUCUNE requête d'écriture");
    assert.strictEqual(loadFilteredImagesCalls, 0, "ANNULER ne resynchronise pas la galerie");

    // (b) CONFIRMATION → POST {ids: [42]} puis resynchronisation.
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push(true);
    loadFilteredImagesCalls = 0;
    await handleDelete(viewerStub);
    await sleep(20);

    const posts = writeCalls("/api/media/delete");
    assert.strictEqual(posts.length, 1, "UNE requête POST /api/media/delete");
    const body = bodyOf(posts[0]);
    assert.deepStrictEqual(body.ids, [42], "corps = ids NUMÉRIQUES du serveur (42), jamais 'srv:42'");
    assert.ok(body.ids.every((id) => typeof id === "number"), "les ids sont des NOMBRES (pas des chaînes)");
    assert.strictEqual(body.paths_canon, undefined, "aucun path_canon dans le corps (routes groupées = ids)");
    assert.strictEqual(posts[0].init.headers.Authorization, `Bearer ${API_KEY}`, "Bearer sur l'appel d'écriture");
    assert.strictEqual(loadFilteredImagesCalls, 1, "RESYNC : l'hôte recharge la liste après la suppression");

    // Le motif `resync_reason` de l'étape 6 porte la raison de l'écriture…
    // (curseur ALIGNÉ sur la liste du stub : la tête n'a pas bougé, seul
    // l'écriture justifie la resynchronisation).
    const cursor = { ids: ["srv:42", "srv:43"], total: 2 };
    const delta = await remote.fetchDelta({ filters: {}, cursor });
    assert.strictEqual(delta.resync_reason, "removed", "fetchDelta signale resync_reason 'removed' après la suppression");
    // … et il est CONSOMMÉ une seule fois (pas de boucle de resynchronisation).
    const delta2 = await remote.fetchDelta({ filters: {}, cursor });
    assert.strictEqual(delta2.resync_reason, null, "la raison est consommée : la lecture suivante est normale");
}
ok("suppression : confirmation obligatoire, POST {ids:[42]}, resync une seule fois avec la raison 'removed'");

/* ─── 6. Restauration : confirmation + ids numériques + refus explicite ──── */
console.log("5. Restauration serveur : confirmation, ids numériques, refus explicite");
{
    // Item en corbeille → bouton Restaurer actif.
    const trashedItem = imageViewerState.getState().images[0];
    trashedItem.is_trashed = true;
    imageViewerState.setState({ selectedImages: new Set([trashedItem]) });
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnRestore.disabled, false, "Restaurer actif sur un item en corbeille");
    assert.strictEqual(btnDelete.disabled, true, "Supprimer inactif sur un item déjà en corbeille (gating d'item)");

    captured.length = 0;
    resetDialogs();
    dialogs.answers.push(true);
    await handleRestore(viewerStub);
    await sleep(20);
    assert.strictEqual(dialogs.ask[0].title, I18n.t("iv.confirmRestore"), "confirmation demandée avant la restauration (convention du pack)");
    const posts = writeCalls("/api/media/restore");
    assert.strictEqual(posts.length, 1, "une requête POST /api/media/restore");
    assert.deepStrictEqual(bodyOf(posts[0]).ids, [42], "corps = ids NUMÉRIQUES du serveur");

    // Refus SILENCIEUX de la route groupée (récap `skipped` : média d'un autre
    // compte) → le message affiché dit POURQUOI, sans trace technique.
    imageViewerState.setState({ selectedImages: new Set([imageViewerState.getState().images[0]]) });
    restoreRecap.skipped = [42];
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push(true);
    await handleRestore(viewerStub);
    await sleep(20);
    const refused = dialogs.ask.find((d) => typeof d.message === "string" && /refusé/.test(d.message));
    assert.ok(refused, "restauration refusée → message compréhensible");
    assert.match(refused.message, /propriétaire différent|introuvable/, "le message dit pourquoi le serveur a refusé");
    restoreRecap.skipped = [];
}
ok("restauration : confirmée, ids numériques envoyés, refus serveur expliqué");

/* ─── 7. Tags : {ids, add, remove} et patch sans re-fetch ─────────────────── */
console.log("6. Tags serveur : {add}/{remove} et item patché sans re-fetch");
{
    const items = imageViewerState.getState().images;
    items[0].is_trashed = false;
    imageViewerState.setState({ selectedImages: new Set([items[0]]) });

    // (a) AJOUT.
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push("add");
    dialogs.promptAnswers.push("Mer");
    const before = listCalls().length;
    assert.strictEqual(await handleEditTags(viewerStub), true, "ajout de tag effectué");

    assert.strictEqual(dialogs.prompt.length, 1, "la saisie passe par AIH.prompt (convention du pack)");
    assert.strictEqual(dialogs.prompt[0].title, I18n.t("iv.tagAdd"), "titre du champ = libellé i18n");
    assert.strictEqual(dialogs.prompt[0].placeholder, I18n.t("iv.addTagPlaceholder"), "placeholder = libellé i18n");

    const posts = writeCalls("/api/media/tags");
    assert.strictEqual(posts.length, 1, "une requête POST /api/media/tags");
    const body = bodyOf(posts[0]);
    assert.deepStrictEqual(body.ids, [42], "corps = ids numériques");
    assert.deepStrictEqual(body.add, ["Mer"], "corps = {add: ['Mer']} (jamais une concaténation)");
    assert.deepStrictEqual(body.remove, [], "corps = remove vide sur un ajout");
    assert.ok(Array.isArray(body.add) && Array.isArray(body.remove), "add/remove sont des LISTES");
    assert.strictEqual(listCalls().length, before, "AUCUN re-fetch de la liste après un ajout de tag");
    assert.deepStrictEqual(items[0].tags, ["Ciel", "Mer"], "item patché EN PLACE (tags serveur d'origine + ajout)");

    const lastToast = Array.from(document.querySelectorAll(".holaf-toast")).pop();
    assert.ok(lastToast && lastToast.classList.contains("holaf-toast--success"), "toast de succès affiché");
    assert.match(lastToast.textContent, /Tags mis à jour \(1\)/, "message de succès i18n");

    // (b) RETRAIT : un bouton par tag existant, puis {remove:[…]}.
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push("remove", "Ciel");
    assert.strictEqual(await handleEditTags(viewerStub), true, "retrait de tag effectué");
    const rmPosts = writeCalls("/api/media/tags");
    assert.strictEqual(rmPosts.length, 1, "une requête pour le retrait");
    assert.deepStrictEqual(bodyOf(rmPosts[0]).remove, ["Ciel"], "corps = {remove: ['Ciel']}");
    assert.deepStrictEqual(bodyOf(rmPosts[0]).add, [], "corps = add vide sur un retrait");
    assert.deepStrictEqual(items[0].tags, ["Mer"], "retrait appliqué à l'item, sans re-fetch");

    // (c) Aucun tag à retirer → message, aucune requête.
    captured.length = 0;
    resetDialogs();
    const bare = imageViewerState.getState().images[1];
    imageViewerState.setState({ selectedImages: new Set([bare]) });
    dialogs.answers.push("remove");
    assert.strictEqual(await handleEditTags(viewerStub), false, "rien à retirer → no-op");
    assert.strictEqual(serverWrites().length, 0, "aucune requête quand il n'y a rien à retirer");
    assert.ok(dialogs.ask.some((d) => d.message === I18n.t("iv.tagRemoveNone")), "message i18n « aucun tag à retirer »");

    // (d) Fusion LOCALE = règle serveur (retrait AVANT ajout, unicité NOCASE).
    assert.deepStrictEqual(mergeTags(["Ciel", "Mer"], { add: ["ciel"], remove: [] }), ["Ciel", "Mer"],
        "unicité insensible à la casse : la casse de la 1re saisie est conservée");
    assert.deepStrictEqual(mergeTags(["Ciel", "Mer"], { add: ["Ciel"], remove: ["Ciel"] }), ["Mer", "Ciel"],
        "remove s'applique AVANT add (parité serveur)");
}
ok("tags : {ids, add, remove} corrects, items patchés en place, zéro re-fetch");

/* ─── 8. Échecs serveur : message clair + aucun état optimiste persistant ── */
console.log("7. Échecs serveur : message compréhensible, revert complet");
{
    const items = imageViewerState.getState().images;
    items[0].is_trashed = false;
    items[0].tags = ["Mer"];
    imageViewerState.setState({ selectedImages: new Set([items[0]]) });

    // (a) 403 « Accès refusé » (garde propriétaire) sur l'écriture de TAGS.
    writeStatus.tags = 403;
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push("add");
    dialogs.promptAnswers.push("Soleil");
    assert.strictEqual(await handleEditTags(viewerStub), false, "l'échec renvoie false");
    assert.deepStrictEqual(items[0].tags, ["Mer"], "REVERT : l'item garde ses tags d'origine (aucun état faux)");
    const errToast = Array.from(document.querySelectorAll(".holaf-toast"))
        .filter((el) => el.classList.contains("holaf-toast--error")).pop();
    assert.ok(errToast, "toast d'ERREUR affiché");
    assert.match(errToast.textContent, /Accès refusé/, "le refus serveur est affiché EN CLAIR (pas de trace technique)");
    assert.ok(!/at .*\.js:|Error:|undefined/.test(errToast.textContent), "aucune pile ni valeur technique dans le message");

    // (b) 500 sur la SUPPRESSION → dialogue d'erreur clair, collection intacte.
    writeStatus.tags = 200;
    writeStatus.delete = 500;
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push(true);
    loadFilteredImagesCalls = 0;
    const deleted = await handleDelete(viewerStub);
    await sleep(20);
    assert.strictEqual(deleted, undefined, "l'échec ne propage pas de succès");
    assert.strictEqual(loadFilteredImagesCalls, 0, "aucune resynchronisation sur un échec");
    const failDialog = dialogs.ask.find((d) => d.title === I18n.t("iv.serverError"));
    assert.ok(failDialog, "dialogue « Erreur serveur » affiché (titre i18n)");
    assert.match(failDialog.message, /Échec de la suppression des images/, "message i18n de suppression en échec");
    assert.match(failDialog.message, /Accès refusé/, "raison serveur conservée dans le message");
    assert.strictEqual(imageViewerState.getState().images[0].is_trashed, false, "aucun état optimiste : l'item reste vivant");
    writeStatus.delete = 200;

    // (c) Refus SILENCIEUX de la route groupée (récap `skipped`) → message clair.
    deleteRecap.skipped = [42];
    captured.length = 0;
    resetDialogs();
    dialogs.answers.push(true);
    await handleDelete(viewerStub);
    await sleep(20);
    const refusal = dialogs.ask.find((d) => typeof d.message === "string" && /refusé/.test(d.message));
    assert.ok(refusal, "un refus TOTAL produit un message compréhensible (récap `skipped`)");
    assert.match(refusal.message, /propriétaire différent|introuvable/, "le message dit POURQUOI le serveur a refusé");
    deleteRecap.skipped = [];
}
ok("échecs : message clair (403/500/récap) et aucun état optimiste persistant");

/* ─── 9. RETOUR ARRIÈRE : capacités false + méthodes null = avant P2 ─────── */
console.log("8. Retour arrière : capacités false et méthodes null ⇒ zéro écriture");
{
    // Reprofilage FIDÈLE de l'état d'avant P2 : matrice fail-closed + actions null.
    const readOnly = Object.assign({}, remote, {
        id: "remote-readonly",
        capabilities: Object.freeze({
            ...remote.capabilities,
            trash: false,
            restore: false,
            tags: false,
        }),
        deleteImages: null,
        restoreImages: null,
        updateTags: null,
        setTags: null,
    });
    GallerySource.register("remote-readonly", readOnly);
    GallerySource.setActive("remote-readonly");
    dataMod.rebindSourceCollection();

    const items = rawItems().map(normalizeItem);
    setItems(items);
    imageViewerState.setState({
        ui: { ...imageViewerState.getState().ui, gallery_source: "remote", view_mode: "gallery" },
        selectedImages: new Set([imageViewerState.getState().images[0]]),
    });

    captured.length = 0;
    resetDialogs();
    updateActionButtonsState(viewerStub);
    assert.strictEqual(btnDelete.disabled, true, "Supprimer désactivé (caps.trash = false)");
    assert.strictEqual(btnRestore.disabled, true, "Restaurer désactivé (caps.restore = false)");
    assert.strictEqual(btnTags.disabled, true, "Tags désactivé (caps.tags = false)");

    btnDelete.click();
    btnRestore.click();
    btnTags.click();
    await sleep(20);
    assert.strictEqual(dialogs.ask.length, 0, "aucun dialogue (donc aucune action) déclenché");
    assert.strictEqual(captured.length, 0, "ZÉRO requête : comportement strictement identique à avant P2");
    assert.strictEqual(await handleEditTags(viewerStub), false, "handler tags = no-op sans capacité");
    assert.strictEqual(readOnly.emptyTrashcan, null, "emptyTrashcan reste null (aucun point d'entrée UI en mode serveur)");

    GallerySource.setActive("remote");
    GallerySource.unregister("remote-readonly");
    dataMod.rebindSourceCollection();
}
ok("retour arrière : boutons inactifs, aucune requête, aucune action null appelée");

console.log(`\n✅ Test écritures serveur (P2) : TOUS LES TESTS PASSENT (${n} contrôles)`);
// Sortie EXPLICITE : les timers du cache de vignettes / des toasts peuvent
// maintenir la boucle d'événements (convention des tests du pack).
process.exit(0);

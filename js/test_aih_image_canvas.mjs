// ─────────────────────────────────────────────────────────────────────────
// UI de la node autonome « AIH Image Canvas » (js/holaf_image_canvas.js).
//
// Ce test charge les VRAIS modules du pack comme ComfyUI (04_aih_widget_base +
// aih_strings, puis l'extension via AIH.waitForApp) dans jsdom, et exige :
//   1. l'extension « AIH.ImageCanvas » est enregistrée ;
//   2. pour nodeData.name = "AIHImageCanvas" (clé Python) → UN DOM widget
//      « aih_image_canvas_ui » NON sérialisé (widgets_values reste propre) ;
//      contrôle négatif : un autre type de node ne reçoit RIEN ;
//   3. les 9 widgets NATIFS sont masqués (widget.hidden ET options.hidden,
//      computeSize [0,-4]) SANS perdre leur valeur (sérialisation intacte) ;
//   4. « Edit image » → GET /aih/node-image/size (la résolution vient du
//      SERVEUR : aucune formule en JS) puis window.open sur /minipaint/?lang=fr
//      (nom de fenêtre fixe) ; locale « en » → lang=en-gb (miniPaint 5.0.1 n'a
//      pas de dictionnaire « en ») ;
//   5. source poussée : canvas blanc W×H quand il n'y a pas d'image, File
//      récupéré par GET quand image_file existe ;
//   6. on_save({blob,name}) → POST /aih/node-image (name+data+w+h+mode) →
//      image_file = nom stocké, revision += 1, img.src rechargé avec rev ;
//      un POST en échec REJETTE la promesse et ne touche à rien ;
//   7. window.open bloqué (null) → overlay iframe sandboxé (jamais d'échec sec) ;
//   8. surveillance : document rechargé + hook perdu → hook réinstallé et image
//      repoussée ;
//   9. i18n FR/EN à parité STRICTE pour les clés ic.* (aucun emoji).
//
// Usages : node js/test_aih_image_canvas.mjs
// Code de sortie : 0 = PASS, 1 = FAIL, 2 = SKIP (jsdom absent).
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_aih_image_canvas");
const HERE = fileURLToPath(new URL(".", import.meta.url));

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Element = window.Element;
globalThis.Event = window.Event;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 0));
globalThis.cancelAnimationFrame = window.cancelAnimationFrame?.bind(window) || clearTimeout;
globalThis.FormData = window.FormData;
globalThis.File = window.File;
globalThis.Blob = window.Blob;
// jsdom n'implémente pas le canvas 2D : on neutralise getContext (bruit inutile)
// — le module doit fonctionner SANS contexte (garde `if (ctx)`).
window.HTMLCanvasElement.prototype.getContext = function () { return null; };

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ── Faux serveur : /aih/node-image/* ─────────────────────────────────────
const TARGET = { width: 64, height: 48 };
const calls = [];
let imageExists = false;
let postStatus = 200;
let storedName = "img_abc123.png";

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => "application/json" },
        json: async () => body,
        text: async () => JSON.stringify(body),
        blob: async () => new window.Blob([JSON.stringify(body)], { type: "application/json" }),
    };
}

function pngResponse() {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    return {
        ok: true,
        status: 200,
        headers: { get: () => "image/png" },
        blob: async () => new window.Blob([bytes], { type: "image/png" }),
        json: async () => ({}),
        text: async () => "",
    };
}

globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, method: (init.method || "GET").toUpperCase(), body: init.body });
    if (target.startsWith("/aih/node-image/size")) return jsonResponse(200, TARGET);
    if (target.startsWith("/aih/node-image/") && (init.method || "GET").toUpperCase() === "GET") {
        return imageExists ? pngResponse() : jsonResponse(404, { error: "image introuvable" });
    }
    if (target === "/aih/node-image" && (init.method || "").toUpperCase() === "POST") {
        if (postStatus !== 200) return jsonResponse(postStatus, { error: "boom" });
        // Le serveur conserve le nom validé soumis (comportement réel du POST).
        let name = storedName;
        try {
            const submitted = init.body && typeof init.body.get === "function" ? init.body.get("name") : null;
            if (submitted) name = String(submitted);
        } catch (err) { /* corps illisible : on garde storedName */ }
        return jsonResponse(200, {
            name, rev: 1700000000000, width: TARGET.width, height: TARGET.height, mtime: 1.5,
        });
    }
    if (target.startsWith("/aih/node-image/") && (init.method || "").toUpperCase() === "DELETE") {
        return jsonResponse(200, { deleted: true });
    }
    return jsonResponse(404, { error: "route inconnue" });
};

// ── Faux « app » ComfyUI + faux window.open ──────────────────────────────
const registered = [];
const fakeGraph = {
    dirty: 0,
    changes: 0,
    setDirtyCanvas() { this.dirty += 1; },
    change() { this.changes += 1; },
};
const fakeApp = { graph: fakeGraph, registerExtension(ext) { registered.push(ext); } };
window.comfyAPI = { app: { app: fakeApp } };

const openCalls = [];
let popupBlocked = false;
let editorWindow = null;

function makeEditorWindow() {
    const api = {
        on_save: null,
        opened: [],
        open(source, options) { api.opened.push({ source, options }); return Promise.resolve(); },
    };
    const win = { miniPaint: api, document: { fake: 1 }, closed: false, focus() {} };
    return win;
}

window.open = (url, name, features) => {
    openCalls.push({ url: String(url), name, features });
    if (popupBlocked) return null;
    editorWindow = makeEditorWindow();
    return editorWindow;
};

for (const f of ["03_aih_shared.js", "04_aih_widget_base.js", "aih_strings.js"]) {
    await import(new URL("./" + f, import.meta.url).href);
}
globalThis.AIH = window.AIH;
// Locale explicite : jsdom annonce navigator.language = « en-US » (locale « en »
// par défaut), alors le premier scénario vérifie la locale FR.
window.AIH.I18n.setLocale("fr");

await import(new URL("./holaf_image_canvas.js", import.meta.url).href);

const deadline = Date.now() + 3000;
while (registered.length === 0 && Date.now() < deadline) await tick(25);

console.log("1. Enregistrement de l'extension");
assert.strictEqual(registered.length, 1, "l'extension doit s'enregistrer");
assert.strictEqual(registered[0].name, "AIH.ImageCanvas");
ok("extension « AIH.ImageCanvas » enregistrée via le chemin réel (AIH.waitForApp)");

const ext = registered[0];

// ── Node factice (9 widgets natifs + addDOMWidget) ───────────────────────
const NATIVE = [
    ["model_type", "SDXL", ["SD1.5", "SDXL", "FLUX", "Megapixels"]],
    ["use_hd", false, null],
    ["megapixels", 2.5, null],
    ["multiple_of", 16, [8, 16, 32, 64]],
    ["aspect_ratio", "3:4", ["9:16", "2:3", "3:4", "4:5", "1:1"]],
    ["orientation", false, null],
    ["resize_mode", "letterbox", ["letterbox", "crop", "scale"]],
    ["image_file", "", null],
    ["revision", 0, null],
];

function makeNode(values = {}) {
    const widgets = NATIVE.map(([name, value, options]) => ({
        name,
        value: name in values ? values[name] : value,
        options: options ? { values: options.slice() } : {},
        hidden: false,
    }));
    const node = {
        widgets,
        inputs: [],
        size: [320, 260],
        graph: fakeGraph,
        setSize(size) { this.size = size; },
        addDOMWidget(name, type, element, options) {
            const widget = { name, type, element, options: options || {}, serialize: false };
            this.widgets.push(widget);
            return widget;
        },
    };
    return node;
}

async function attachFor(nodeDataName) {
    function FakeNode() {}
    FakeNode.prototype = { widgets: [], inputs: [], size: [320, 260] };
    await ext.beforeRegisterNodeDef(FakeNode, { name: nodeDataName });
    const node = Object.assign(new FakeNode(), makeNode());
    if (typeof node.onNodeCreated === "function") node.onNodeCreated.call(node);
    return node;
}

const domWidgetOf = (node) => (node.widgets || []).find((w) => w.name === "aih_image_canvas_ui");
const nativeOf = (node, name) => (node.widgets || []).find((w) => w.name === name);
const uiOf = (node) => domWidgetOf(node).element;
const query = (node, attr) => uiOf(node).querySelector(`[data-aih-ic="${attr}"]`);

console.log("2. nodeData.name = AIHImageCanvas (clé Python) → UI custom");
const node = await attachFor("AIHImageCanvas");
await tick(30);
const domWidget = domWidgetOf(node);
assert.ok(domWidget, "le DOM widget « aih_image_canvas_ui » doit être ajouté");
assert.strictEqual(domWidget.serialize, false, "DOM widget non sérialisé");
assert.strictEqual(domWidget.options.serialize, false, "options.serialize=false");
assert.strictEqual(domWidget.options.getMinHeight() > 0, true, "hauteur minimale du DOM widget");
assert.strictEqual(typeof domWidget.options.hideOnZoom, "boolean");
ok("AIHImageCanvas : UN DOM widget aih_image_canvas_ui, non sérialisé");

const other = await attachFor("AIHKeywords");
assert.ok(!domWidgetOf(other), "un autre type ne doit pas recevoir le widget");
assert.ok(!domWidgetOf(await attachFor("HolafImageCanvas")), "alias Holaf* : aucun widget (clé unique)");
ok("matching STRICT : aucun autre type de node n'est affecté");

console.log("3. Widgets natifs masqués MAIS sérialisés (valeurs intactes)");
for (const [name] of NATIVE) {
    const widget = nativeOf(node, name);
    assert.ok(widget, `widget natif ${name} présent`);
    assert.strictEqual(widget.hidden, true, `${name} : widget.hidden`);
    assert.strictEqual(widget.options.hidden, true, `${name} : options.hidden`);
    assert.deepStrictEqual(widget.computeSize(), [0, -4], `${name} : computeSize [0,-4]`);
    assert.notStrictEqual(widget.serialize, false, `${name} : serialize jamais désactivé`);
    assert.notStrictEqual(widget.type, "hidden", `${name} : type jamais « hidden »`);
}
assert.strictEqual(nativeOf(node, "model_type").value, "SDXL", "valeur native conservée");
assert.strictEqual(nativeOf(node, "aspect_ratio").value, "3:4", "valeur native conservée");
ok("9 widgets natifs masqués à l'écran et toujours porteurs de la sérialisation");

console.log("4. Résolution : la formule vient du SERVEUR (GET /aih/node-image/size)");
const sizeCalls = calls.filter((c) => c.url.startsWith("/aih/node-image/size"));
assert.ok(sizeCalls.length >= 1, "un appel /size doit partir au montage de la node");
const sizeUrl = new URL(sizeCalls[0].url, "http://localhost/");
assert.strictEqual(sizeUrl.searchParams.get("model_type"), "SDXL");
assert.strictEqual(sizeUrl.searchParams.get("use_hd"), "false");
assert.strictEqual(sizeUrl.searchParams.get("megapixels"), "2.5");
assert.strictEqual(sizeUrl.searchParams.get("multiple_of"), "16");
assert.strictEqual(sizeUrl.searchParams.get("aspect_ratio"), "3:4");
assert.strictEqual(sizeUrl.searchParams.get("orientation"), "false");
const jsSource = readFileSync(join(HERE, "holaf_image_canvas.js"), "utf8");
for (const forbidden of ["Math.sqrt", "1048576", "MASTER_RESOLUTIONS", "PIXELS_PER_MP"]) {
    assert.ok(!jsSource.includes(forbidden), `aucune 2e source de la formule en JS (${forbidden})`);
}
ok("les 6 réglages partent dans /size ; aucune formule de résolution recopiée en JS");

console.log("5. Clic « Edit image » : /size puis fenêtre miniPaint (lang=fr)");
const editButton = query(node, "edit");
assert.ok(editButton, "bouton Edit image présent");
assert.strictEqual(editButton.textContent, window.AIH.I18n.t("ic.editImage"), "libellé i18n du bouton");
const before = calls.length;
editButton.dispatchEvent(new window.Event("click"));
await tick(40);
assert.ok(calls.slice(before).some((c) => c.url.startsWith("/aih/node-image/size")), "/size appelé au clic");
assert.strictEqual(openCalls.length, 1, "window.open appelé une fois");
assert.strictEqual(openCalls[0].url, "/minipaint/?lang=fr", "URL de l'éditeur (locale fr)");
assert.strictEqual(openCalls[0].name, "aih_minipaint_editor", "nom de fenêtre fixe");
assert.ok(/width=\d+/.test(openCalls[0].features), "dimensions de la fenêtre transmises");
const api = editorWindow.miniPaint;
assert.strictEqual(typeof api.on_save, "function", "hook on_save installé");
assert.strictEqual(api.opened.length, 1, "la source a été poussée dans l'éditeur");
const pushed = api.opened[0];
assert.strictEqual(pushed.source.tagName, "CANVAS", "sans image : canvas neuf");
assert.strictEqual(pushed.source.width, TARGET.width, "canvas à la largeur cible");
assert.strictEqual(pushed.source.height, TARGET.height, "canvas à la hauteur cible");
assert.ok(/^img_[a-z0-9]+\.png$/.test(pushed.options.name), `nom de fichier valide (${pushed.options.name})`);
ok(`canvas blanc ${TARGET.width}×${TARGET.height} poussé, fenêtre « aih_minipaint_editor »`);

console.log("6. Locale « en » → miniPaint lang=en-gb");
const I18n = window.AIH.I18n;
const savedLocale = I18n.getLocale();
const nodeEn = await attachFor("AIHImageCanvas");
await tick(30);
I18n.setLocale("en");
const openBefore = openCalls.length;
query(nodeEn, "edit").dispatchEvent(new window.Event("click"));
await tick(40);
assert.ok(openCalls.length > openBefore, "window.open appelé");
assert.strictEqual(openCalls[openCalls.length - 1].url, "/minipaint/?lang=en-gb",
    "« en » DOIT être mappé en « en-gb » (miniPaint 5.0.1 n'a pas de dictionnaire « en »)");
I18n.setLocale(savedLocale);
ok("locale en → lang=en-gb (mapping obligatoire)");

console.log("7. Image existante → GET de l'image puis File poussé");
imageExists = true;
const node2 = await attachFor("AIHImageCanvas");
nativeOf(node2, "image_file").value = "img_exist1.png";
nativeOf(node2, "revision").value = 4;
const callsBefore = calls.length;
query(node2, "edit").dispatchEvent(new window.Event("click"));
await tick(40);
const getImage = calls.slice(callsBefore).find(
    (c) => c.method === "GET" && c.url.startsWith("/aih/node-image/img_exist1.png"));
assert.ok(getImage, "GET /aih/node-image/img_exist1.png attendu");
const getUrl = new URL(getImage.url, "http://localhost/");
assert.strictEqual(getUrl.searchParams.get("w"), String(TARGET.width), "w cible transmis");
assert.strictEqual(getUrl.searchParams.get("h"), String(TARGET.height), "h cible transmis");
assert.strictEqual(getUrl.searchParams.get("mode"), "letterbox", "mode transmis");
assert.strictEqual(getUrl.searchParams.get("rev"), "4", "rev transmis (cache-busting)");
const pushed2 = editorWindow.miniPaint.opened[0];
assert.strictEqual(pushed2.source.name, "img_exist1.png", "File poussé au nom de l'image stockée");
assert.ok(pushed2.source.size > 0, "File non vide");
ok("image existante : GET converti (w/h/mode/rev) → File poussé dans l'éditeur");

console.log("8. on_save → POST puis image_file / revision / aperçu à jour");
const hook = editorWindow.miniPaint.on_save;
assert.strictEqual(typeof hook, "function");
const blob = new window.Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
const postBefore = calls.length;
// Nom DIFFÉRENT de l'image_file courant : c'est ce qui prouve la mise à jour.
const savedName = "img_renomme.png";
const savePromise = hook({ blob, name: savedName });
assert.ok(savePromise && typeof savePromise.then === "function", "on_save rend une PROMESSE");
await savePromise;
await tick(10);
const postCall = calls.slice(postBefore).find((c) => c.method === "POST" && c.url === "/aih/node-image");
assert.ok(postCall, "POST /aih/node-image attendu");
const form = postCall.body;
assert.strictEqual(form.get("name"), savedName, "champ name");
assert.strictEqual(form.get("w"), String(TARGET.width), "champ w (résolution cible)");
assert.strictEqual(form.get("h"), String(TARGET.height), "champ h (résolution cible)");
assert.strictEqual(form.get("mode"), "letterbox", "champ mode");
const sent = form.get("data");
assert.ok(sent && sent.size > 0, "champ data (le PNG rendu par l'éditeur)");
assert.strictEqual(nativeOf(node2, "image_file").value, savedName, "image_file mis à jour");
assert.strictEqual(nativeOf(node2, "revision").value, 5, "revision incrémenté");
const preview = query(node2, "preview");
assert.ok(preview.src.includes("/aih/node-image/" + savedName), `aperçu rechargé (${preview.src})`);
assert.ok(preview.src.includes("rev=5"), "rev incrémenté dans l'URL de l'aperçu (cache-busting)");
assert.ok(preview.src.includes("w=" + TARGET.width) && preview.src.includes("mode=letterbox"),
    "aperçu à la résolution cible");
assert.ok(fakeGraph.changes >= 1, "le graphe est marqué modifié");
ok("sauvegarde : POST multipart, image_file + revision + aperçu (rev) mis à jour");

console.log("9. POST en échec → promesse REJETÉE, widgets intacts");
postStatus = 500;
const revBefore = nativeOf(node2, "revision").value;
const fileBefore = nativeOf(node2, "image_file").value;
let rejected = false;
try {
    await hook({ blob, name: "img_autre.png" });
} catch (err) {
    rejected = true;
}
assert.ok(rejected, "la promesse doit être rejetée (document laissé non enregistré)");
assert.strictEqual(nativeOf(node2, "revision").value, revBefore, "revision inchangé sur échec");
assert.strictEqual(nativeOf(node2, "image_file").value, fileBefore, "image_file inchangé sur échec");
assert.ok(/boom|500/.test(query(node2, "status").textContent), "l'erreur est DITE dans la ligne d'état");
postStatus = 200;
ok("échec d'enregistrement : rejet de la promesse + message visible, aucun widget touché");

console.log("10. window.open bloqué → overlay iframe sandboxé (repli)");
popupBlocked = true;
const node3 = await attachFor("AIHImageCanvas");
await tick(30);
query(node3, "edit").dispatchEvent(new window.Event("click"));
await tick(40);
const overlay = document.querySelector('[data-aih-ic="overlay"]');
assert.ok(overlay, "un overlay de repli doit être créé");
const frame = overlay.querySelector("iframe");
assert.ok(frame, "l'overlay contient une iframe");
const sandbox = frame.getAttribute("sandbox") || "";
for (const flag of ["allow-same-origin", "allow-scripts", "allow-downloads", "allow-modals"]) {
    assert.ok(sandbox.includes(flag), `sandbox : ${flag} manquant (${sandbox})`);
}
assert.ok(/\/minipaint\/\?lang=/.test(frame.src), `iframe vers l'éditeur (${frame.src})`);
assert.ok(frame.getAttribute("src").startsWith("/minipaint/?lang="),
    `src relatif de l'iframe (${frame.getAttribute("src")})`);
assert.ok(/bloqu/i.test(query(node3, "status").textContent), "le repli est ANNONCÉ à l'utilisateur");
const closeBtn = overlay.querySelector('[data-aih-ic="overlay-close"]');
assert.ok(closeBtn, "bouton de fermeture de l'overlay");
closeBtn.dispatchEvent(new window.Event("click"));
assert.ok(!document.querySelector('[data-aih-ic="overlay"]'), "l'overlay se referme");
popupBlocked = false;
ok("popup bloquée : overlay iframe sandboxé + fermeture, jamais d'échec sec");

console.log("11. Surveillance : document neuf + hook perdu → réinstallation");
const win = editorWindow;
const reopenBefore = win.miniPaint.opened.length;
win.miniPaint.on_save = null;          // hook perdu (rechargement de la fenêtre)
win.document = { fake: 2 };            // nouveau document
await tick(450);                        // ≥ un tour de surveillance (300 ms)
assert.strictEqual(typeof win.miniPaint.on_save, "function", "le hook est réinstallé");
assert.ok(win.miniPaint.opened.length > reopenBefore, "l'image est repoussée dans l'éditeur");
ok("fenêtre rechargée : hook réinstallé ET image repoussée (surveillance 300 ms)");

console.log("12. i18n FR/EN : clés ic.* à parité stricte, sans emoji");
const KEYS = [
    "ic.editImage", "ic.reset", "ic.resetDone", "ic.resetError", "ic.noImage", "ic.opening",
    "ic.saving", "ic.saved", "ic.saveError", "ic.editorBlocked", "ic.editorFailed",
    "ic.editorTitle", "ic.closeEditor", "ic.missing", "ic.resizedHint", "ic.convertLetterbox",
    "ic.convertCrop", "ic.convertScale", "ic.portrait", "ic.landscape", "ic.hd",
    "ic.megapixels", "ic.multiple", "ic.resizeMode", "ic.sizeError",
];
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/u;
const strings = readFileSync(join(HERE, "aih_strings.js"), "utf8");
I18n.setLocale("fr");
const fr = KEYS.map((k) => I18n.t(k));
I18n.setLocale("en");
const en = KEYS.map((k) => I18n.t(k));
I18n.setLocale(savedLocale);
KEYS.forEach((k, i) => {
    assert.ok(fr[i] && fr[i] !== k, `clé FR absente : ${k}`);
    assert.ok(en[i] && en[i] !== k, `clé EN absente : ${k}`);
    assert.ok(!EMOJI.test(fr[i]), `emoji en FR pour ${k} : ${fr[i]}`);
    assert.ok(!EMOJI.test(en[i]), `emoji en EN pour ${k} : ${en[i]}`);
});
assert.notStrictEqual(fr[0], en[0], "les libellés FR et EN diffèrent (vraie traduction)");
for (const key of KEYS) {
    const occurrences = strings.split(`"${key}"`).length - 1;
    assert.strictEqual(occurrences, 2, `clé ${key} attendue une fois en FR ET une fois en EN`);
}
ok(`parité FR/EN stricte (${KEYS.length} clés ic.*), aucun emoji`);

// Libellés des 3 modes de conversion (resize_mode) : le NOM DU MODE SEUL.
// L'explication entre parenthèses a été retirée (« Letterbox (barres noires) »
// → « Letterbox ») : aucun libellé ne porte de parenthèse, et les 3 valeurs
// distinctes restent l'identité du mode (même nom en FR et en EN).
{
    const MODES = {
        "ic.convertLetterbox": "Letterbox",
        "ic.convertCrop": "Crop",
        "ic.convertScale": "Scale",
    };
    for (const loc of ["fr", "en"]) {
        I18n.setLocale(loc);
        for (const [key, expected] of Object.entries(MODES)) {
            const value = I18n.t(key);
            assert.strictEqual(value, expected, `libellé ${key} (${loc}) = nom du mode seul : ${value}`);
            assert.ok(!/[(\[]/.test(value) && !/[)\]]/.test(value),
                `aucune explication entre parenthèses (${loc}) : ${value}`);
            assert.strictEqual(value.split(/\s+/).length, 1, `libellé ${key} = UN SEUL mot (${loc})`);
        }
    }
    I18n.setLocale(savedLocale);
    // La source ne construit aucun libellé avec parenthèse autour des 3 clés.
    assert.ok(!/convert(Letterbox|Crop|Scale)["']?\s*:\s*["'][^"']*\(/.test(strings),
        "aucune parenthèse dans les libellés ic.convert* de aih_strings.js");
}
ok("modes de conversion : « Letterbox » / « Crop » / « Scale » — nom seul, sans parenthèse");

console.log("13. Widget DOM hors du préfixe legacy (repair_workflow)");
assert.ok(!jsSource.includes('"holaf_image_canvas_ui"'), "le DOM widget ne porte pas le préfixe holaf_");
assert.ok(jsSource.includes('"aih_image_canvas_ui"'), "nom exact du DOM widget");
const repairPy = readFileSync(join(HERE, "..", "aih", "repair_workflow.py"), "utf8");
assert.ok(repairPy.includes('"aih_image_canvas_ui"'),
    "le widget est listé dans CURRENT_EXTENSION_WIDGETS (aih/repair_workflow.py)");
ok("aih_image_canvas_ui : hors préfixe legacy ET listé dans CURRENT_EXTENSION_WIDGETS");

console.log("14. Pas de boucle de hauteur (widget DOM découplé de node.size)");
// ── Simulateur FIDÈLE du layout du frontend ComfyUI ───────────────────────
// LGraphNode._arrangeWidgets (src/lib/litegraph/src/LGraphNode.ts) :
//   - un widget qui porte un `computeSize` est une ligne de hauteur FIXE :
//     hauteur = computeSize(largeur)[1] + 4 ;
//   - sinon le widget est « growable » : l'espace libre restant lui est
//     distribué entre getMinHeight() et getMaxHeight() (distributeSpace) ;
//   - enfin, si la fin du dernier widget dépasse la hauteur de la node,
//     la node est agrandie (setSize) → c'est LA boucle du bug.
const NODE_SLOT_HEIGHT = 20;         // LiteGraph.NODE_SLOT_HEIGHT
const SLOT_ROWS = 2;                 // sorties « image » et « mask »
const TITLE_HEIGHT = 30;             // LiteGraph.NODE_TITLE_HEIGHT
const WIDGET_START_Y = TITLE_HEIGHT + SLOT_ROWS * NODE_SLOT_HEIGHT + 2;

function distributeSpace(totalSpace, requests) {  // miroir de utils/spaceDistribution.ts
    if (!requests.length) return [];
    const totalMin = requests.reduce((s, r) => s + r.minSize, 0);
    if (totalSpace < totalMin) return requests.map((r) => r.minSize);
    const allocs = requests.map((r) => ({
        h: r.minSize,
        remaining: (r.maxSize ?? Infinity) - r.minSize,
    }));
    let left = totalSpace - totalMin;
    while (left > 0 && allocs.some((a) => a.remaining > 0)) {
        const growable = allocs.filter((a) => a.remaining > 0);
        const share = left / growable.length;
        let used = 0;
        for (const a of allocs) {
            if (a.remaining <= 0) continue;
            const growth = Math.min(share, a.remaining);
            used += growth;
            a.h += growth;
            a.remaining -= growth;
        }
        left -= used;
        if (used === 0) break;
    }
    return allocs.map((a) => a.h);
}

function layoutTick(target) {
    const visible = (target.widgets || []).filter((w) => !w.hidden && !(w.options && w.options.hidden));
    let fixed = 0;
    const growable = [];
    for (const w of visible) {
        if (typeof w.computeSize === "function") {
            w.computedHeight = w.computeSize(target.size[0])[1] + 4;
            fixed += w.computedHeight;
        } else {
            const options = w.options || {};
            growable.push({
                w,
                minSize: typeof options.getMinHeight === "function" ? options.getMinHeight() : 50,
                maxSize: typeof options.getMaxHeight === "function" ? options.getMaxHeight() : undefined,
            });
        }
    }
    const free = target.size[1] - WIDGET_START_Y - fixed;
    const allocations = distributeSpace(Math.max(0, free),
        growable.map(({ minSize, maxSize }) => ({ minSize, maxSize })));
    growable.forEach((g, i) => { g.w.computedHeight = allocations[i]; });
    let y = WIDGET_START_Y;
    for (const w of visible) y += w.computedHeight || 0;
    if (y > target.size[1]) target.setSize([target.size[0], y]); // setSize du frontend
    return { y, height: target.size[1] };
}

// (a) la hauteur DÉCLARÉE par le widget DOM ne dépend pas de node.size
const nodeLoop = await attachFor("AIHImageCanvas");
await tick(30);
const loopWidget = domWidgetOf(nodeLoop);
const declaredAt = (nodeSize) => {
    nodeLoop.size = [320, nodeSize];
    return typeof loopWidget.computeSize === "function"
        ? loopWidget.computeSize(320)[1]
        : loopWidget.options.getMinHeight();
};
assert.strictEqual(typeof loopWidget.computeSize, "undefined",
    "aucun computeSize imposé au DOM widget (sinon la hauteur redemande node.size)");
assert.strictEqual(declaredAt(260), declaredAt(4000),
    "la hauteur déclarée au frontend est CONSTANTE (indépendante de node.size)");
const minH = loopWidget.options.getMinHeight();
const maxH = loopWidget.options.getMaxHeight();
assert.ok(minH > 0 && Number.isFinite(minH), `getMinHeight constant (${minH})`);
assert.ok(Number.isFinite(maxH) && maxH > minH, `getMaxHeight borné (${maxH} > ${minH})`);
// Le conteneur suit la ligne allouée par le frontend, jamais node.size en px.
assert.strictEqual(uiOf(nodeLoop).style.height, "100%",
    "conteneur en height:100% (aucune hauteur px déduite de node.size)");

// (b) un cycle de layout répété ne fait PAS croître la node (ni ne la déforme)
// Départ volontairement SOUS le minimum (node restaurée d'un workflow ancien) :
// la node doit atteindre le minimum UNE fois puis se stabiliser.
nodeLoop.size = [320, 120];
const heights = [];
for (let i = 0; i < 60; i++) heights.push(layoutTick(nodeLoop).height);
assert.strictEqual(heights[59], heights[1],
    `la hauteur de la node se stabilise (t=1 : ${heights[1]} → t=59 : ${heights[59]})`);
assert.ok(heights[2] === heights[59], "plus aucune croissance après le premier ajustement");
assert.ok(heights[59] <= maxH + WIDGET_START_Y + 4,
    `hauteur bornée après 60 layouts (${heights[59]} px ≤ ${maxH + WIDGET_START_Y + 4})`);
// (c) le redimensionnement manuel reste possible et BORNÉ (plafond de l'aperçu)
nodeLoop.setSize([320, 3000]);
const tall = layoutTick(nodeLoop);
assert.ok(tall.y - WIDGET_START_Y <= maxH,
    `aperçu plafonné à getMaxHeight (${tall.y - WIDGET_START_Y} ≤ ${maxH})`);
nodeLoop.setSize([320, 900]);
assert.strictEqual(layoutTick(nodeLoop).height, 900, "la node garde la taille choisie par l'utilisateur");
ok(`aucune boucle de hauteur : hauteur déclarée constante (${minH}/${maxH}), `
    + `node stable à ${heights[59]} px après 60 cycles de layout`);

console.log(`✅ AIH Image Canvas (UI) : TOUS LES TESTS PASSENT (${n} assertions)`);

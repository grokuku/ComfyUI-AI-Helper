// ─────────────────────────────────────────────────────────────────────────
// Panneau « Dessiner sur le téléphone » de la node « AIH Image Canvas »
// (js/holaf_image_canvas.js).
//
// Ce test charge les VRAIS modules du pack comme ComfyUI (04_aih_widget_base +
// aih_strings, puis l'extension via AIH.waitForApp) dans jsdom, et exige :
//   1. l'extension « AIH.ImageCanvas » est enregistrée ;
//   2. pour nodeData.name = "AIHImageCanvas" (clé Python) → UN DOM widget
//      « aih_image_canvas_ui » NON sérialisé, portant les DEUX boutons
//      (« Éditer l'image » + « Dessiner sur le téléphone ») ; contrôle négatif :
//      un autre type de node — et l'ancienne clé AIHPhoneCanvas, supprimée — ne
//      reçoit RIEN (clé unique, pas d'alias) ;
//   3. les 9 widgets NATIFS sont masqués (widget.hidden ET options.hidden,
//      computeSize [0,-4]) SANS perdre leur valeur (sérialisation intacte) ;
//   4. la résolution vient du SERVEUR (GET /aih/node-image/size) — aucune
//      formule en JS ;
//   5. « Dessiner sur le téléphone » → POST /aih/draw-session (name, mode,
//      settings) → le QR code est rendu en <svg> par la brique vendorée
//      HolafQrcode (le <path> ENCODE bien l'URL /aih/draw/<jeton>?l=fr), le
//      code court est affiché, le compte à rebours tourne, le bouton « Copier
//      le lien » écrit l'URL dans le presse-papiers ;
//   6. polling GET /aih/draw-session/{token} toutes les 2 s → état
//      « connected » / « expired » et compteur « uploads » incrémenté :
//      image_file = nom imposé par la session, revision += 1, aperçu rechargé
//      (rev dans l'URL), QR retiré, widgets de RÉSOLUTION mis à jour avec les
//      réglages choisis sur le téléphone ;
//   7. état « expired » (et 404) → message clair, QR retiré, plus de polling ;
//   8. re-clic → DELETE de l'ancien jeton AVANT la nouvelle session ;
//   9. aucun computeSize sur le DOM widget (pas de boucle de hauteur) ;
//  10. i18n FR/EN à parité STRICTE pour les clés pc.* (aucun emoji).
//
// Usages : node js/test_aih_image_canvas_phone.mjs
// Code de sortie : 0 = PASS, 1 = FAIL, 2 = SKIP (jsdom absent).
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_aih_image_canvas_phone");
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
window.HTMLCanvasElement.prototype.getContext = function () { return null; };

// ── Minuteurs CONTRÔLÉS (le polling est à 2 s : on le déclenche à la main) ──
// ⚠️ Le stub est posé APRÈS l'enregistrement de l'extension : AIH.waitForApp
// (04_aih_widget_base.js) boucle sur un setInterval, il doit rester RÉEL.
const intervals = [];
let realClearInterval = null;
function installTimerStub() {
    realClearInterval = globalThis.clearInterval;
    globalThis.setInterval = (cb, ms) => {
        const handle = { cb, ms, cleared: false };
        intervals.push(handle);
        return handle;
    };
    globalThis.clearInterval = (handle) => {
        if (handle && typeof handle === "object" && "cleared" in handle) {
            handle.cleared = true;
            return;
        }
        realClearInterval(handle);
    };
}
const liveIntervals = (ms) => intervals.filter((i) => i.ms === ms && !i.cleared);

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ── Faux serveur : /aih/node-image/* + /aih/draw-session* ────────────────
const TARGET = { width: 64, height: 48 };
const TOKEN = "jetonPhone0123456789";
const calls = [];
let imageExists = false;
let sessionState = "pending";
let sessionTtl = 900;
let sessionError = 0;
//: Statut HTTP forcé du polling ``GET /aih/draw-session/<jeton>`` (0 = normal).
let sessionPollStatus = 0;
//: Mode de conversion renvoyé par la session (widget ``resize_mode`` du node).
let sessionMode = "letterbox";
//: Nombre d'images DÉJÀ reçues par la session (MULTI-ENVOI) : la node applique
//: le dessin dès que ce compteur dépasse celui qu'elle a déjà appliqué.
let sessionUploads = 0;
let sessionSettings = {
    model_type: "SDXL", use_hd: false, megapixels: 2.5,
    multiple_of: 16, aspect_ratio: "3:4", orientation: false,
};
let nextToken = TOKEN;
// Réponse de ``GET /aih/draw-config`` (base du relais AI-Helper) : ``null`` =
// aucun relais configuré (route 404 → repli sur l'origine courante).
let drawConfig = null;
let drawConfigStatus = 200;
// Champs ``relay_registered`` / ``relay_base`` de la réponse de
// ``POST /aih/draw-session`` : c'est EUX qui décident du choix relais/origine.
let relayRegistered = false;
let relayBaseField = "";
//: Motif de l'échec d'enregistrement (``relay_error`` de la réponse de session) :
//: ``null`` = pack sans motif (comportement antérieur), sinon ``{code, status, reason}``.
let relayErrorField = null;

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => "application/json" },
        json: async () => body,
        text: async () => JSON.stringify(body),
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
    const method = (init.method || "GET").toUpperCase();
    calls.push({ url: target, method, body: init.body });
    if (target.startsWith("/aih/node-image/size")) return jsonResponse(200, TARGET);
    if (target === "/aih/draw-config" && method === "GET") {
        if (drawConfigStatus !== 200) return jsonResponse(drawConfigStatus, { error: "boom" });
        return jsonResponse(200, drawConfig || { base_url: "" });
    }
    if (target === "/aih/draw-session" && method === "POST") {
        if (sessionError) return jsonResponse(sessionError, { error: "boom session" });
        const payload = JSON.parse(init.body || "{}");
        // Nouvelle session : aucune image reçue (multi-envoi, compteur à zéro).
        sessionUploads = 0;
        return jsonResponse(200, {
            token: nextToken,
            ttl: sessionTtl,
            expires: Date.now() / 1000 + sessionTtl,
            name: payload.name || "img_neuf.png",
            width: TARGET.width,
            height: TARGET.height,
            mode: payload.mode || "letterbox",
            seed: "",
            has_image: false,
            settings: sessionSettings,
            relay_registered: relayRegistered,
            relay_base: relayBaseField,
            relay_error: relayErrorField,
        });
    }
    if (target.startsWith("/aih/draw-session/") && method === "GET") {
        if (sessionState === "missing") return jsonResponse(404, { error: "introuvable" });
        if (sessionPollStatus) return jsonResponse(sessionPollStatus, { error: "expire" });
        return jsonResponse(200, {
            state: sessionState,
            name: "img_dessin.png",
            uploads: sessionUploads,
            rev: 1700000000000 + sessionUploads,
            width: TARGET.width,
            height: TARGET.height,
            mode: sessionMode,
            remaining: sessionState === "pending" ? sessionTtl : 0,
            settings: sessionSettings,
        });
    }
    if (target.startsWith("/aih/draw-session/") && method === "DELETE") {
        return jsonResponse(200, { deleted: true });
    }
    if (target.startsWith("/aih/node-image/") && method === "GET") {
        return imageExists ? pngResponse() : jsonResponse(404, { error: "image introuvable" });
    }
    if (target.startsWith("/aih/node-image/") && method === "DELETE") {
        return jsonResponse(200, { deleted: true });
    }
    return jsonResponse(404, { error: "route inconnue" });
};

// ── Presse-papiers simulé ────────────────────────────────────────────────
const clipboard = [];
Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText: async (text) => { clipboard.push(String(text)); } },
    configurable: true,
});

// ── Faux « app » ComfyUI ─────────────────────────────────────────────────
const registered = [];
const fakeGraph = {
    dirty: 0,
    changes: 0,
    setDirtyCanvas() { this.dirty += 1; },
    change() { this.changes += 1; },
};
const fakeApp = { graph: fakeGraph, registerExtension(ext) { registered.push(ext); } };
window.comfyAPI = { app: { app: fakeApp } };

for (const f of ["03_aih_shared.js", "04_aih_widget_base.js", "aih_strings.js"]) {
    await import(new URL("./" + f, import.meta.url).href);
}
globalThis.AIH = window.AIH;
window.AIH.I18n.setLocale("fr");

await import(new URL("./holaf_image_canvas.js", import.meta.url).href);

const deadline = Date.now() + 3000;
while (registered.length === 0 && Date.now() < deadline) await tick(25);

console.log("1. Enregistrement de l'extension");
assert.strictEqual(registered.length, 1, "l'extension doit s'enregistrer");
assert.strictEqual(registered[0].name, "AIH.ImageCanvas");
ok("extension « AIH.ImageCanvas » enregistrée via le chemin réel (AIH.waitForApp)");

const ext = registered[0];
// Les minuteurs de la node (polling 2 s, compte à rebours) sont désormais simulés.
installTimerStub();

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
    return {
        widgets,
        inputs: [],
        size: [320, 420],
        graph: fakeGraph,
        setSize(size) { this.size = size; },
        addDOMWidget(name, type, element, options) {
            const widget = { name, type, element, options: options || {}, serialize: false };
            this.widgets.push(widget);
            return widget;
        },
    };
}

async function attachFor(nodeDataName) {
    function FakeNode() {}
    FakeNode.prototype = { widgets: [], inputs: [], size: [320, 420] };
    await ext.beforeRegisterNodeDef(FakeNode, { name: nodeDataName });
    const node = Object.assign(new FakeNode(), makeNode());
    if (typeof node.onNodeCreated === "function") node.onNodeCreated.call(node);
    return node;
}

const domWidgetOf = (node) => (node.widgets || []).find((w) => w.name === "aih_image_canvas_ui");
const nativeOf = (node, name) => (node.widgets || []).find((w) => w.name === name);
const uiOf = (node) => domWidgetOf(node).element;
const q = (node, attr) => uiOf(node).querySelector(`[data-aih-ic="${attr}"]`);

console.log("2. nodeData.name = AIHImageCanvas (clé Python) → UI custom");
const node = await attachFor("AIHImageCanvas");
await tick(30);
const domWidget = domWidgetOf(node);
assert.ok(domWidget, "le DOM widget « aih_image_canvas_ui » doit être ajouté");
assert.strictEqual(domWidget.serialize, false, "DOM widget non sérialisé");
assert.strictEqual(domWidget.options.serialize, false, "options.serialize=false");
assert.strictEqual(domWidget.options.getMinHeight() > 0, true, "hauteur minimale du DOM widget");
assert.strictEqual(typeof domWidget.options.hideOnZoom, "boolean");
assert.strictEqual(typeof domWidget.computeSize, "undefined",
    "aucun computeSize imposé au DOM widget (boucle de hauteur)");
// Les DEUX façons de dessiner cohabitent dans le même panneau.
assert.ok(q(node, "edit"), "bouton « Éditer l'image » (miniPaint) présent");
assert.ok(q(node, "draw"), "bouton « Dessiner sur le téléphone » présent");
ok("AIHImageCanvas : UN DOM widget aih_image_canvas_ui (2 boutons), non sérialisé, sans computeSize");

assert.ok(!domWidgetOf(await attachFor("AIHKeywords")), "un autre type ne doit pas recevoir le widget");
assert.ok(!domWidgetOf(await attachFor("HolafImageCanvas")),
    "alias Holaf* : aucun widget (clé unique)");
assert.ok(!domWidgetOf(await attachFor("AIHPhoneCanvas")),
    "node AIHPhoneCanvas SUPPRIMÉE : aucune UI (aucun alias)");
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
ok("9 widgets natifs masqués à l'écran et toujours porteurs de la sérialisation");

console.log("4. Résolution : la formule vient du SERVEUR (GET /aih/node-image/size)");
const sizeCalls = calls.filter((c) => c.url.startsWith("/aih/node-image/size"));
assert.ok(sizeCalls.length >= 1, "un appel /size doit partir au montage de la node");
const sizeUrl = new URL(sizeCalls[0].url, "http://localhost/");
assert.strictEqual(sizeUrl.searchParams.get("model_type"), "SDXL");
assert.strictEqual(sizeUrl.searchParams.get("aspect_ratio"), "3:4");
const jsSource = readFileSync(join(HERE, "holaf_image_canvas.js"), "utf8");
for (const forbidden of ["Math.sqrt", "1048576", "MASTER_RESOLUTIONS", "PIXELS_PER_MP",
    '"Random"', "'Random'"]) {
    assert.ok(!jsSource.includes(forbidden), `aucune 2e source de la formule en JS (${forbidden})`);
}
ok("les 6 réglages partent dans /size ; aucune formule de résolution recopiée en JS");

console.log("5. « Dessiner sur le téléphone » → session + QR code rendu localement");
const drawButton = q(node, "draw");
assert.ok(drawButton, "bouton « Dessiner sur le téléphone » présent");
assert.strictEqual(drawButton.textContent, window.AIH.I18n.t("pc.drawOnPhone"), "libellé i18n");
assert.strictEqual(q(node, "qr-box").style.display, "none", "bloc QR masqué avant toute session");
const beforeSession = calls.length;
drawButton.dispatchEvent(new window.Event("click"));
await tick(40);
const sessionPost = calls.slice(beforeSession)
    .find((c) => c.method === "POST" && c.url === "/aih/draw-session");
assert.ok(sessionPost, "POST /aih/draw-session attendu");
const sessionBody = JSON.parse(sessionPost.body);
assert.strictEqual(sessionBody.mode, "letterbox", "mode transmis");
assert.strictEqual(sessionBody.settings.model_type, "SDXL", "réglages de résolution transmis");
assert.strictEqual(sessionBody.settings.aspect_ratio, "3:4", "ratio transmis");
assert.strictEqual(typeof sessionBody.name, "string", "nom courant transmis (éventuellement vide)");

const qrBox = q(node, "qr-box");
assert.strictEqual(qrBox.style.display, "flex", "bloc QR affiché");
const svg = q(node, "qr").querySelector("svg");
assert.ok(svg, "le QR code doit être rendu en <svg> (brique HolafQrcode)");
assert.ok(Number(svg.getAttribute("data-holaf-qr-version")) >= 1,
    "attribut de version du QR (brique réelle)");
// PREUVE que le QR encode l'URL attendue : même <path> que la brique pour ce texte.
const expectedUrl = "http://localhost/aih/draw/" + TOKEN + "?l=fr";
const reference = window.HolafQrcode.render({ text: expectedUrl, ecc: "M", margin: 3, size: 132 });
assert.strictEqual(svg.querySelector("path").getAttribute("d"),
    reference.querySelector("path").getAttribute("d"),
    "le QR code encode EXACTEMENT /aih/draw/<jeton>?l=fr");
assert.strictEqual(q(node, "code").textContent,
    window.AIH.I18n.t("pc.shortCode", { code: TOKEN.slice(0, 8) }), "code court affiché");
assert.ok(q(node, "countdown").textContent.includes("15:00"),
    `compte à rebours initial (${q(node, "countdown").textContent})`);
assert.ok(q(node, "link").textContent.endsWith("/aih/draw/" + TOKEN + "?l=fr"),
    "lien complet affiché");
ok("session ouverte : QR local (bonne URL), code court, compte à rebours, lien");

console.log("6. « Copier le lien » → presse-papiers");
q(node, "copy").dispatchEvent(new window.Event("click"));
await tick(20);
assert.strictEqual(clipboard[clipboard.length - 1], expectedUrl, "URL copiée");
assert.strictEqual(q(node, "status").textContent, window.AIH.I18n.t("pc.linkCopied"),
    "confirmation affichée");
ok("le bouton « Copier le lien » écrit l'URL de dessin dans le presse-papiers");

console.log("7. Polling 2 s → app connectée, puis dessin reçu (MULTI-ENVOI)");
assert.ok(liveIntervals(2000).length >= 1, "un intervalle de polling à 2000 ms est armé");
const poll = liveIntervals(2000)[liveIntervals(2000).length - 1];
sessionState = "pending";
sessionUploads = 0;
await poll.cb();  // un tour « pending » : rien ne bouge
await tick(10);
assert.strictEqual(nativeOf(node, "image_file").value, "", "en attente : image_file inchangé");

// L'app native se connecte (POST …/connect ou GET …/image) : QR retiré.
sessionState = "connected";
await poll.cb();
await tick(20);
assert.strictEqual(q(node, "qr-box").style.display, "none", "QR retiré dès la connexion");

// Premier envoi : le compteur ``uploads`` passe à 1.
sessionUploads = 1;
sessionSettings = {
    model_type: "Megapixels", use_hd: false, megapixels: 4.0,
    multiple_of: 32, aspect_ratio: "1:1", orientation: true,
};
imageExists = true;
const revBefore = nativeOf(node, "revision").value;
await poll.cb();
await tick(20);
assert.strictEqual(nativeOf(node, "image_file").value, "img_dessin.png",
    "image_file = nom IMPOSÉ par la session");
assert.strictEqual(nativeOf(node, "revision").value, revBefore + 1, "revision incrémenté");
assert.strictEqual(nativeOf(node, "model_type").value, "Megapixels",
    "widget model_type mis à jour depuis l'app");
assert.strictEqual(nativeOf(node, "megapixels").value, 4, "widget megapixels mis à jour");
assert.strictEqual(nativeOf(node, "multiple_of").value, 32, "widget multiple_of mis à jour");
assert.strictEqual(nativeOf(node, "aspect_ratio").value, "1:1", "widget aspect_ratio mis à jour");
assert.strictEqual(nativeOf(node, "orientation").value, true, "widget orientation mis à jour");
assert.strictEqual(q(node, "model").value, "Megapixels", "le <select> DOM suit le widget");
assert.strictEqual(q(node, "aspect").value, "1:1", "le <select> ratio suit le widget");
const preview = q(node, "preview");
assert.ok(preview.src.includes("/aih/node-image/img_dessin.png"),
    `aperçu rechargé (${preview.src})`);
assert.ok(preview.src.includes("rev=" + (revBefore + 1)),
    "le rev incrémenté est dans l'URL de l'aperçu");
assert.strictEqual(q(node, "qr-box").style.display, "none", "QR retiré après le dessin");
assert.strictEqual(liveIntervals(2000).length, 1,
    "le polling CONTINUE : la session n'est PAS consommée (multi-envoi)");
assert.ok(fakeGraph.changes >= 1, "le graphe est marqué modifié");
assert.ok(q(node, "status").textContent.includes("64×48"), "statut de réception affiché");
ok("dessin reçu : image_file + revision + aperçu + widgets de résolution + QR retiré");

console.log("7 bis. MULTI-ENVOI : un 2e envoi est appliqué sans nouveau QR");
{
    const revSecond = nativeOf(node, "revision").value;
    const statusBefore = q(node, "status").textContent;
    // Un tour SANS nouvel envoi : rien ne change (aucun bruit).
    await poll.cb();
    await tick(20);
    assert.strictEqual(nativeOf(node, "revision").value, revSecond,
        "compteur inchangé : aucune réécriture des widgets");
    assert.strictEqual(q(node, "status").textContent, statusBefore, "statut inchangé");
    // Deuxième envoi de l'app (l'utilisateur a redessiné) : ``uploads`` → 2.
    sessionUploads = 2;
    await poll.cb();
    await tick(20);
    assert.strictEqual(nativeOf(node, "revision").value, revSecond + 1,
        "chaque envoi incrémente revision (ComfyUI ré-exécute la node)");
    assert.ok(q(node, "preview").src.includes("rev=" + (revSecond + 1)),
        `l'aperçu est redemandé avec le nouveau rev (${q(node, "preview").src})`);
    assert.strictEqual(liveIntervals(2000).length, 1, "le polling continue");
    assert.ok(fakeGraph.changes >= 2, "le graphe est re-marqué modifié");
    ok("redessiner → renvoyer : le 2e dessin met à jour la node, session toujours vivante");
    // La node est retirée du graphe : sa session (et son polling) s'arrêtent.
    node.onRemoved();
    await tick(20);
    assert.strictEqual(liveIntervals(2000).length, 0, "retrait de la node : polling arrêté");
}

console.log("7 ter. Un callback de widget qui lève n'empêche PAS la mise à jour");
{
    // Le callback de ``image_file`` explose (widget masqué, frontend réactif) :
    // ``revision`` doit quand même être incrémenté et l'aperçu rechargé.
    nextToken = "jetonRobust01234567890";
    sessionState = "pending";
    sessionUploads = 0;
    const nodeRobust = await attachFor("AIHImageCanvas");
    await tick(30);
    q(nodeRobust, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    const pollRobust = liveIntervals(2000)[liveIntervals(2000).length - 1];
    const fileWidget = nativeOf(nodeRobust, "image_file");
    fileWidget.callback = () => { throw new Error("callback cassé"); };
    const revisionWidget = nativeOf(nodeRobust, "revision");
    const before = revisionWidget.value;
    sessionState = "connected";
    sessionUploads = 1;
    imageExists = true;
    await pollRobust.cb();
    await tick(20);
    assert.strictEqual(fileWidget.value, "img_dessin.png", "image_file écrit malgré tout");
    assert.strictEqual(revisionWidget.value, before + 1,
        "revision incrémenté malgré le callback fautif (ComfyUI ré-exécutera)");
    assert.ok(q(nodeRobust, "preview").src.includes("rev=" + (before + 1)),
        "aperçu rechargé malgré le callback fautif");
    ok("applyDone : un callback de widget fautif ne bloque plus la mise à jour");
    nodeRobust.onRemoved();
    await tick(20);
    assert.strictEqual(liveIntervals(2000).length, 0, "polling arrêté après le retrait");
}

console.log("8. État « expired » → message clair, QR retiré, polling arrêté");
nextToken = "jetonExpire0123456789";
const node2 = await attachFor("AIHImageCanvas");
await tick(30);
sessionState = "pending";
sessionError = 0;
q(node2, "draw").dispatchEvent(new window.Event("click"));
await tick(40);
const poll2 = liveIntervals(2000)[liveIntervals(2000).length - 1];
assert.ok(poll2, "polling armé pour la 2e node");
sessionState = "expired";
await poll2.cb();
await tick(20);
assert.strictEqual(q(node2, "status").textContent, window.AIH.I18n.t("pc.expired"),
    "message d'expiration affiché");
assert.strictEqual(q(node2, "qr-box").style.display, "none", "QR retiré");
assert.strictEqual(nativeOf(node2, "image_file").value, "", "aucun dessin : image_file intact");
assert.strictEqual(liveIntervals(2000).length, 0, "plus de polling après expiration");
ok("session expirée : message explicite, QR retiré, aucun minuteur résiduel");

console.log("9. Jeton introuvable (404) → traitée comme expirée");
q(node2, "draw").dispatchEvent(new window.Event("click"));
await tick(40);
const poll3 = liveIntervals(2000)[liveIntervals(2000).length - 1];
sessionState = "missing";
await poll3.cb();
await tick(20);
assert.strictEqual(q(node2, "status").textContent, window.AIH.I18n.t("pc.sessionGone"),
    "message « introuvable »");
assert.strictEqual(liveIntervals(2000).length, 0, "polling arrêté");
sessionState = "pending";
ok("jeton disparu côté serveur : message dédié et arrêt propre");

console.log("10. Re-clic → DELETE de l'ancien jeton AVANT la nouvelle session");
const node3 = await attachFor("AIHImageCanvas");
await tick(30);
nextToken = "jetonPremier0123456789";
const beforeFirst = calls.length;
q(node3, "draw").dispatchEvent(new window.Event("click"));
await tick(40);
assert.ok(calls.slice(beforeFirst).some((c) =>
    c.method === "POST" && c.url === "/aih/draw-session"), "1re session créée");
const beforeSecond = calls.length;
nextToken = "jetonSecond01234567890";
q(node3, "draw").dispatchEvent(new window.Event("click"));
await tick(40);
const secondRound = calls.slice(beforeSecond);
const deleteCall = secondRound.findIndex((c) =>
    c.method === "DELETE" && c.url === "/aih/draw-session/jetonPremier0123456789");
const postCall = secondRound.findIndex((c) =>
    c.method === "POST" && c.url === "/aih/draw-session");
assert.ok(deleteCall >= 0, "DELETE de l'ancien jeton attendu");
assert.ok(postCall > deleteCall, "le DELETE précède la nouvelle session");
const svg2 = q(node3, "qr").querySelector("svg");
assert.ok(svg2, "un nouveau QR est affiché");
const reference2 = window.HolafQrcode.render({
    text: "http://localhost/aih/draw/jetonSecond01234567890?l=fr", ecc: "M", margin: 3, size: 132,
});
assert.strictEqual(svg2.querySelector("path").getAttribute("d"),
    reference2.querySelector("path").getAttribute("d"), "le QR porte le NOUVEAU jeton");
ok("re-clic : ancien jeton supprimé côté serveur, nouveau QR affiché");

console.log("11. Bouton « Annuler la session » → DELETE + QR retiré");
const beforeCancel = calls.length;
q(node3, "cancel").dispatchEvent(new window.Event("click"));
await tick(30);
assert.ok(calls.slice(beforeCancel).some((c) =>
    c.method === "DELETE" && c.url === "/aih/draw-session/jetonSecond01234567890"),
    "DELETE du jeton courant");
assert.strictEqual(q(node3, "qr-box").style.display, "none", "QR retiré");
assert.strictEqual(q(node3, "status").textContent, window.AIH.I18n.t("pc.sessionCancelled"),
    "confirmation d'annulation");
assert.strictEqual(liveIntervals(2000).length, 0, "aucun minuteur résiduel");
ok("annulation : jeton jeté, QR retiré, aucun minuteur orphelin");

console.log("12. Échec du POST /aih/draw-session → message visible, aucun QR");
const node4 = await attachFor("AIHImageCanvas");
await tick(30);
sessionError = 500;
q(node4, "draw").dispatchEvent(new window.Event("click"));
await tick(40);
assert.strictEqual(q(node4, "qr-box").style.display, "none", "aucun QR en cas d'échec");
assert.ok(/boom session|500/.test(q(node4, "status").textContent),
    `l'erreur est DITE (${q(node4, "status").textContent})`);
assert.strictEqual(liveIntervals(2000).length, 0, "aucun polling armé");
sessionError = 0;
ok("création en échec : message dans la ligne d'état, pas de QR ni de polling");

console.log("13. Locale « en » → le lien du QR porte ?l=en");
const I18n = window.AIH.I18n;
const savedLocale = I18n.getLocale();
I18n.setLocale("en");
nextToken = "jetonAnglais0123456789";
const nodeEn = await attachFor("AIHImageCanvas");
await tick(30);
q(nodeEn, "draw").dispatchEvent(new window.Event("click"));
await tick(40);
const svgEn = q(nodeEn, "qr").querySelector("svg");
const referenceEn = window.HolafQrcode.render({
    text: "http://localhost/aih/draw/jetonAnglais0123456789?l=en", ecc: "M", margin: 3, size: 132,
});
assert.strictEqual(svgEn.querySelector("path").getAttribute("d"),
    referenceEn.querySelector("path").getAttribute("d"), "le QR porte ?l=en");
I18n.setLocale(savedLocale);
q(nodeEn, "cancel").dispatchEvent(new window.Event("click"));
await tick(20);
ok("locale en : le lien de dessin porte la langue anglaise (?l=en)");

console.log("14. Widget DOM hors du préfixe legacy (repair_workflow)");
assert.ok(!jsSource.includes('"holaf_image_canvas_ui"'), "le DOM widget ne porte pas le préfixe holaf_");
assert.ok(jsSource.includes('"aih_image_canvas_ui"'), "nom exact du DOM widget");
const repairPy = readFileSync(join(HERE, "..", "aih", "repair_workflow.py"), "utf8");
assert.ok(repairPy.includes('"aih_image_canvas_ui"'),
    "le widget est listé dans CURRENT_EXTENSION_WIDGETS (aih/repair_workflow.py)");
assert.ok(!repairPy.includes("aih_phone_canvas_ui"),
    "aucun résidu du DOM widget de la node supprimée dans repair_workflow.py");
ok("aih_image_canvas_ui : hors préfixe legacy ET listé dans CURRENT_EXTENSION_WIDGETS");

console.log("15. Pas de boucle de hauteur (widget DOM découplé de node.size)");
{
    const loopWidget = domWidgetOf(node);
    const declaredAt = (nodeSize) => {
        node.size = [320, nodeSize];
        return loopWidget.options.getMinHeight();
    };
    assert.strictEqual(declaredAt(420), declaredAt(4000),
        "la hauteur déclarée au frontend est CONSTANTE (indépendante de node.size)");
    const minH = loopWidget.options.getMinHeight();
    const maxH = loopWidget.options.getMaxHeight();
    assert.ok(minH > 0 && Number.isFinite(minH), `getMinHeight constant (${minH})`);
    assert.ok(Number.isFinite(maxH) && maxH > minH, `getMaxHeight borné (${maxH} > ${minH})`);
    assert.strictEqual(uiOf(node).style.height, "100%",
        "conteneur en height:100% (aucune hauteur px déduite de node.size)");
    ok(`hauteur déclarée constante (${minH}/${maxH}), conteneur en height:100%`);
}

console.log("16. i18n FR/EN : clés pc.* à parité stricte, sans emoji");
const KEYS = [
    "pc.drawOnPhone", "pc.sessionStarting", "pc.sessionReady", "pc.sessionError",
    "pc.qrAlt", "pc.qrUnavailable", "pc.shortCode", "pc.expiresIn",
    "pc.expired", "pc.sessionGone", "pc.saved",
    "pc.copyLink", "pc.linkCopied", "pc.copyFailed", "pc.cancelSession",
    "pc.sessionCancelled", "pc.pollError", "pc.phoneConnected",
    "pc.localLinkRefused", "pc.localLinkNoRelay",
    "pc.localLinkNoApiKey", "pc.localLinkNoServer", "pc.localLinkNotConfigured",
    "pc.localLinkUnauthorized", "pc.localLinkUnreachable", "pc.localLinkRelayError",
    "pc.tunnelNotStarted",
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
// Toutes les clés pc.* utilisées par le front existent au dictionnaire.
const usedPrefixes = new Set((jsSource.match(/"pc\.[A-Za-z]+"/g) || [])
    .map((s) => s.slice(1, -1)));
assert.ok(usedPrefixes.size > 0, "le front utilise les clés pc.*");
for (const key of usedPrefixes) {
    assert.ok(KEYS.includes(key), `clé pc.* utilisée hors dictionnaire : ${key}`);
}
ok(`parité FR/EN stricte (${KEYS.length} clés pc.*), aucun emoji`);

console.log("17. Session enregistrée auprès du relais → le QR pointe sur /api/comfy/draw/<jeton>");
{
    // Le pack a ENREGISTRÉ le jeton auprès d'AI-Helper (``relay_registered``) : le
    // QR doit pointer sur le RELAIS (joignable de partout), PAS sur l'origine
    // de ComfyUI (derrière Authentik).
    drawConfig = null;
    relayRegistered = true;
    relayBaseField = "https://aih.holaf.fr/";
    nextToken = "jetonRelais01234567890";
    const nodeRelay = await attachFor("AIHImageCanvas");
    await tick(30);
    const beforeRelay = calls.length;
    q(nodeRelay, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    assert.ok(calls.slice(beforeRelay).some((c) => c.method === "POST" && c.url === "/aih/draw-session"),
        "session créée sur le pack (même origine)");
    const relayUrl = "https://aih.holaf.fr/api/comfy/draw/jetonRelais01234567890?l=fr";
    const svgRelay = q(nodeRelay, "qr").querySelector("svg");
    assert.ok(svgRelay, "le QR est rendu");
    const refRelay = window.HolafQrcode.render({ text: relayUrl, ecc: "M", margin: 3, size: 132 });
    assert.strictEqual(svgRelay.querySelector("path").getAttribute("d"),
        refRelay.querySelector("path").getAttribute("d"),
        "le QR code encode EXACTEMENT l'URL du RELAIS AI-Helper");
    assert.strictEqual(q(nodeRelay, "link").textContent, relayUrl, "le lien affiché est celui du relais");
    // Relayé : AUCUN message « lien local » sous le QR.
    assert.strictEqual(q(nodeRelay, "relay-note").style.display, "none",
        "lien relayé : pas de message de repli");
    // « Copier le lien » copie la MÊME URL (pas l'origine ComfyUI).
    q(nodeRelay, "copy").dispatchEvent(new window.Event("click"));
    await tick(20);
    assert.strictEqual(clipboard[clipboard.length - 1], relayUrl, "URL du relais copiée");
    q(nodeRelay, "cancel").dispatchEvent(new window.Event("click"));
    await tick(20);
    ok("relais enregistré : QR + lien + copie vers {AI-Helper}/api/comfy/draw/<jeton>");
}

console.log("17 bis. relay_base fourni par la réponse (aucun appel /aih/draw-config nécessaire)");
{
    drawConfig = { base_url: "https://autre.example/" };
    relayRegistered = true;
    relayBaseField = "https://relais.example/";
    nextToken = "jetonBaseRep01234567890";
    const nodeBase = await attachFor("AIHImageCanvas");
    await tick(30);
    const before = calls.length;
    q(nodeBase, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    assert.strictEqual(q(nodeBase, "link").textContent,
        "https://relais.example/api/comfy/draw/jetonBaseRep01234567890?l=fr",
        "la base annoncée par la session prime sur /aih/draw-config");
    assert.ok(!calls.slice(before).some((c) => c.url === "/aih/draw-config"),
        "aucun appel /aih/draw-config quand la session fournit relay_base");
    q(nodeBase, "cancel").dispatchEvent(new window.Event("click"));
    await tick(20);
    relayBaseField = "";
    ok("relay_base de la session utilisé tel quel (normalisé)");
}

console.log("17 ter. relay_base absent → repli sur GET /aih/draw-config (compat)");
{
    drawConfig = { base_url: "https://aih.holaf.fr/" };
    relayRegistered = true;
    relayBaseField = "";
    nextToken = "jetonConfig012345678901";
    const nodeCfg = await attachFor("AIHImageCanvas");
    await tick(30);
    const before = calls.length;
    q(nodeCfg, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    assert.ok(calls.slice(before).some((c) => c.method === "GET" && c.url === "/aih/draw-config"),
        "sans relay_base, la base est demandée au pack (GET /aih/draw-config)");
    assert.strictEqual(q(nodeCfg, "link").textContent,
        "https://aih.holaf.fr/api/comfy/draw/jetonConfig012345678901?l=fr",
        "base lue de /aih/draw-config");
    q(nodeCfg, "cancel").dispatchEvent(new window.Event("click"));
    await tick(20);
    ok("compatibilité /aih/draw-config conservée quand relay_base est vide");
}

console.log("18. Base invalide ou route en échec → repli sur l'origine courante + message sous le QR");
{
    relayRegistered = true;
    for (const config of [{ base_url: "pas-une-url" }, { base_url: "javascript:alert(1)" },
        { base_url: "ftp://aih.holaf.fr" }, {}]) {
        drawConfig = config;
        nextToken = "jetonRepli012345678901";
        const nodeFallback = await attachFor("AIHImageCanvas");
        await tick(30);
        q(nodeFallback, "draw").dispatchEvent(new window.Event("click"));
        await tick(40);
        const expected = "http://localhost/aih/draw/jetonRepli012345678901?l=fr";
        const svgFb = q(nodeFallback, "qr").querySelector("svg");
        const refFb = window.HolafQrcode.render({ text: expected, ecc: "M", margin: 3, size: 132 });
        assert.strictEqual(svgFb.querySelector("path").getAttribute("d"),
            refFb.querySelector("path").getAttribute("d"),
            `base inexploitable (${JSON.stringify(config)}) : repli sur l'origine`);
        // Le repli est DIT (aucun QR silencieusement inutilisable).
        assert.strictEqual(q(nodeFallback, "relay-note").style.display, "block",
            "message de repli affiché sous le QR");
        assert.strictEqual(q(nodeFallback, "relay-note").textContent,
            window.AIH.I18n.t("pc.localLinkNoRelay"),
            "message : aucune adresse de relais exploitable");
        q(nodeFallback, "cancel").dispatchEvent(new window.Event("click"));
        await tick(20);
    }
    // Route en échec (500) : aucun blocage, même repli.
    drawConfigStatus = 500;
    nextToken = "jetonErreur01234567890";
    const nodeErr = await attachFor("AIHImageCanvas");
    await tick(30);
    q(nodeErr, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    assert.strictEqual(q(nodeErr, "link").textContent,
        "http://localhost/aih/draw/jetonErreur01234567890?l=fr",
        "draw-config en échec : repli sur l'origine");
    q(nodeErr, "cancel").dispatchEvent(new window.Event("click"));
    await tick(20);
    drawConfigStatus = 200;
    drawConfig = null;
    relayRegistered = false;
    ok("base invalide / route en échec : repli sur location.origin (aucun QR mort)");
}

console.log("19. Enregistrement relais REFUSÉ → repli sur l'origine + message explicite");
{
    // Le relais n'a PAS accepté le jeton (``relay_registered: false``), même si
    // un serveur AI-Helper est configuré côté pack : le QR pointe sur le pack
    // et le dit (le téléphone doit pouvoir joindre cette adresse).
    drawConfig = { base_url: "https://aih.holaf.fr/" };
    relayRegistered = false;
    relayBaseField = "";
    nextToken = "jetonRefus012345678901";
    const nodeRefused = await attachFor("AIHImageCanvas");
    await tick(30);
    const before = calls.length;
    q(nodeRefused, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    const expected = "http://localhost/aih/draw/jetonRefus012345678901?l=fr";
    assert.strictEqual(q(nodeRefused, "link").textContent, expected,
        "relay_registered=false : le QR reste sur l'origine courante");
    assert.ok(!calls.slice(before).some((c) => c.url === "/aih/draw-config"),
        "aucun appel /aih/draw-config quand l'enregistrement a échoué");
    const note = q(nodeRefused, "relay-note");
    assert.strictEqual(note.style.display, "block", "message affiché sous le QR");
    assert.strictEqual(note.textContent, window.AIH.I18n.t("pc.localLinkRefused"),
        "message : enregistrement refusé, lien direct sur le pack");
    // « Copier le lien » copie l'URL directe (celle du QR).
    q(nodeRefused, "copy").dispatchEvent(new window.Event("click"));
    await tick(20);
    assert.strictEqual(clipboard[clipboard.length - 1], expected, "URL directe copiée");
    q(nodeRefused, "cancel").dispatchEvent(new window.Event("click"));
    await tick(20);
    assert.strictEqual(q(nodeRefused, "relay-note").style.display, "none",
        "message retiré avec la session");
    drawConfig = null;
    ok("enregistrement refusé : repli sur l'origine + message clair sous le QR");
}

console.log("19 bis. Motif de l'échec remonté par le pack (relay_error) → message ciblé sous le QR");
{
    // Le pack renvoie ``relay_error = {code, status, reason}`` quand
    // l'enregistrement auprès du relais AI-Helper échoue : la note sous le QR
    // doit dire POURQUOI (clé absente, relais sans config ComfyUI, clé refusée,
    // relais injoignable…) ET quoi configurer.
    drawConfig = { base_url: "https://aih.holaf.fr/" };
    relayRegistered = false;
    relayBaseField = "";
    const CASES = [
        [{ code: "no_api_key" }, "pc.localLinkNoApiKey", null],
        [{ code: "no_server" }, "pc.localLinkNoServer", null],
        [{ code: "relay_unreachable" }, "pc.localLinkUnreachable", null],
        [{ code: "relay_not_configured", status: 412, reason: "user_not_configured" },
            "pc.localLinkNotConfigured", { detail: "HTTP 412 · user_not_configured" }],
        [{ code: "relay_unauthorized", status: 401, reason: "" },
            "pc.localLinkUnauthorized", { detail: "HTTP 401" }],
        [{ code: "relay_refused", status: 404, reason: "not_found" },
            "pc.localLinkRelayError", { detail: "HTTP 404 · not_found" }],
    ];
    for (const [relayError, key, params] of CASES) {
        relayErrorField = relayError;
        nextToken = "jetonMotif012345678901";
        const nodeCase = await attachFor("AIHImageCanvas");
        await tick(30);
        q(nodeCase, "draw").dispatchEvent(new window.Event("click"));
        await tick(40);
        const direct = "http://localhost/aih/draw/jetonMotif012345678901?l=fr";
        assert.strictEqual(q(nodeCase, "link").textContent, direct,
            `${relayError.code} : le lien reste l'adresse directe du pack`);
        const noteCase = q(nodeCase, "relay-note");
        assert.strictEqual(noteCase.style.display, "block",
            `${relayError.code} : message affiché sous le QR`);
        const expected = params
            ? window.AIH.I18n.t(key, params)
            : window.AIH.I18n.t(key);
        assert.strictEqual(noteCase.textContent, expected,
            `${relayError.code} : message ${key}`);
        if (params) {
            assert.ok(noteCase.textContent.includes(params.detail),
                `${relayError.code} : le code HTTP et le motif sont affichés`);
        }
        // « Copier le lien » copie l'URL directe (celle du QR), jamais le relais.
        q(nodeCase, "copy").dispatchEvent(new window.Event("click"));
        await tick(20);
        assert.strictEqual(clipboard[clipboard.length - 1], direct,
            `${relayError.code} : URL directe copiée`);
        q(nodeCase, "cancel").dispatchEvent(new window.Event("click"));
        await tick(20);
        assert.strictEqual(q(nodeCase, "relay-note").style.display, "none",
            `${relayError.code} : message retiré avec la session`);
    }
    relayErrorField = null;
    drawConfig = null;
    ok("relay_error : 6 motifs distincts traduits, code HTTP + motif affichés");
}

console.log("20. TTL écoulé côté node → QR retiré, polling arrêté, état « expiré »");
{
    // BUG 2 : le compte à rebours local arrivait à 0 sans rien nettoyer — le
    // QR et le code court restaient affichés dans la node. Désormais la fin
    // du TTL termine la session (QR retiré, minuteurs arrêtés).
    sessionMode = "letterbox";
    relayRegistered = false;
    drawConfig = null;
    nextToken = "jetonTtl0123456789012";
    const nodeTtl = await attachFor("AIHImageCanvas");
    await tick(30);
    sessionState = "pending";
    q(nodeTtl, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    assert.strictEqual(q(nodeTtl, "qr-box").style.display, "flex", "QR affiché au départ");
    assert.ok(q(nodeTtl, "code").textContent.length > 0, "code court affiché");
    const tickers = liveIntervals(1000);
    assert.ok(tickers.length >= 1, "compte à rebours armé (1000 ms)");
    const ticker = tickers[tickers.length - 1];
    // Le temps avance de 20 min (TTL = 15 min) : le ticker voit l'échéance.
    const realNow = Date.now;
    Date.now = () => realNow() + 20 * 60 * 1000;
    try {
        ticker.cb();
    } finally {
        Date.now = realNow;
    }
    await tick(20);
    assert.strictEqual(q(nodeTtl, "qr-box").style.display, "none",
        "QR retiré dès que le TTL est écoulé");
    assert.strictEqual(q(nodeTtl, "qr").innerHTML, "", "le SVG du QR est retiré du DOM");
    assert.strictEqual(q(nodeTtl, "code").textContent, "", "code court retiré");
    assert.strictEqual(liveIntervals(2000).length, 0, "polling arrêté");
    assert.strictEqual(liveIntervals(1000).length, 0, "compte à rebours arrêté");
    assert.strictEqual(q(nodeTtl, "status").textContent, window.AIH.I18n.t("pc.expired"),
        "état « session expirée » affiché");
    ok("TTL écoulé dans la node : QR + code retirés, aucun minuteur résiduel");
}

console.log("21. Polling en 410 → QR retiré et session terminée");
{
    nextToken = "jeton4100123456789012";
    const node410 = await attachFor("AIHImageCanvas");
    await tick(30);
    sessionState = "pending";
    sessionPollStatus = 0;
    q(node410, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    const poll410 = liveIntervals(2000)[liveIntervals(2000).length - 1];
    assert.ok(poll410, "polling armé");
    sessionPollStatus = 410;
    await poll410.cb();
    await tick(20);
    sessionPollStatus = 0;
    assert.strictEqual(q(node410, "qr-box").style.display, "none", "QR retiré sur 410");
    assert.strictEqual(liveIntervals(2000).length, 0, "plus de polling après 410");
    assert.strictEqual(q(node410, "status").textContent, window.AIH.I18n.t("pc.expired"),
        "message d'expiration");
    ok("410 au polling : QR retiré, polling arrêté");
}

console.log("22. Mode de conversion (resize_mode) de l'app appliqué à l'envoi");
{
    nextToken = "jetonMode012345678901";
    const nodeMode = await attachFor("AIHImageCanvas");
    await tick(30);
    assert.strictEqual(nativeOf(nodeMode, "resize_mode").value, "letterbox",
        "valeur initiale du widget resize_mode");
    sessionState = "pending";
    sessionMode = "letterbox";
    sessionUploads = 0;
    q(nodeMode, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    const pollMode = liveIntervals(2000)[liveIntervals(2000).length - 1];
    // Un tour « pending » avec le mode de la session : les widgets du node NE
    // DOIVENT PAS être écrasés (l'utilisateur n'a rien changé sur le téléphone).
    await pollMode.cb();
    await tick(10);
    assert.strictEqual(nativeOf(nodeMode, "resize_mode").value, "letterbox",
        "pending : aucun écrasement des widgets du node");
    // L'app se connecte (QR retiré), puis envoie avec le mode « crop ».
    sessionState = "connected";
    await pollMode.cb();
    await tick(10);
    sessionMode = "crop";
    sessionUploads = 1;
    imageExists = true;
    const beforeDone = calls.length;
    await pollMode.cb();
    await tick(20);
    assert.strictEqual(nativeOf(nodeMode, "resize_mode").value, "crop",
        "le widget resize_mode du node prend le mode utilisé sur le téléphone");
    assert.strictEqual(q(nodeMode, "resize-mode").value, "crop",
        "le <select> DOM suit le widget resize_mode");
    assert.ok(q(nodeMode, "preview").src.includes("mode=crop"),
        `l'aperçu est redemandé avec le mode de l'app (${q(nodeMode, "preview").src})`);
    assert.strictEqual(liveIntervals(2000).length, 1,
        "le polling CONTINUE : la session n'est pas consommée (multi-envoi)");
    assert.strictEqual(q(nodeMode, "qr-box").style.display, "none", "QR retiré");
    nodeMode.onRemoved();
    await tick(20);
    // Aucun POST de réglages n'est envoyé par la node (la résolution ne remonte
    // JAMAIS du node vers la session : pas de boucle).
    assert.ok(!calls.slice(beforeDone).some((c) => c.method === "POST"),
        "aucun POST déclenché par la synchro finale");
    sessionMode = "letterbox";
    ok("resize_mode de l'app appliqué aux widgets du node à l'envoi");
}

console.log("23. État « connected » (app connectée) → QR retiré, session SANS limite de temps");
{
    // Deux phases : le QR disparaît dès que le téléphone a OUVERT la page, et
    // la session reste valable (le polling continue, aucun compte à rebours).
    sessionMode = "letterbox";
    relayRegistered = false;
    drawConfig = null;
    nextToken = "jetonConn012345678901";
    const nodeConn = await attachFor("AIHImageCanvas");
    await tick(30);
    sessionState = "pending";
    q(nodeConn, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    assert.strictEqual(q(nodeConn, "qr-box").style.display, "flex", "QR affiché en attente");
    assert.ok(q(nodeConn, "countdown").textContent.includes("15:00"),
        `compte à rebours de connexion affiché (${q(nodeConn, "countdown").textContent})`);
    const pollConn = liveIntervals(2000)[liveIntervals(2000).length - 1];
    sessionState = "connected";
    await pollConn.cb();
    await tick(20);
    assert.strictEqual(q(nodeConn, "qr-box").style.display, "none",
        "BUG B : le BLOC QR entier est retiré dès la connexion (display:none)");
    assert.strictEqual(q(nodeConn, "qr").innerHTML, "", "le QR est retiré dès la connexion");
    assert.strictEqual(q(nodeConn, "relay-note").style.display, "none",
        "la note sous le QR disparaît avec le bloc QR");
    assert.strictEqual(q(nodeConn, "code").textContent, "", "le code court disparaît aussi");
    assert.strictEqual(q(nodeConn, "countdown").textContent, "", "plus de compte à rebours");
    assert.strictEqual(q(nodeConn, "status").textContent, window.AIH.I18n.t("pc.phoneConnected"),
        "état « téléphone connecté » affiché");
    assert.strictEqual(liveIntervals(2000).length, 1, "le polling CONTINUE après connexion");
    // Le temps passe (des heures) : une session connectée n'expire PAS.
    const tickers2 = liveIntervals(1000);
    assert.ok(tickers2.length >= 1, "compte à rebours toujours armé (mais inactif)");
    const realNow2 = Date.now;
    Date.now = () => realNow2() + 5 * 3600 * 1000;
    try {
        tickers2[tickers2.length - 1].cb();
    } finally {
        Date.now = realNow2;
    }
    await tick(20);
    assert.strictEqual(liveIntervals(2000).length, 1, "aucune expiration d'une session connectée");
    assert.notStrictEqual(q(nodeConn, "status").textContent, window.AIH.I18n.t("pc.expired"),
        "message d'expiration jamais affiché une fois connecté");
    // Le dessin arrive enfin : mise à jour de la node, session TOUJOURS vivante.
    sessionUploads = 1;
    imageExists = true;
    await pollConn.cb();
    await tick(20);
    assert.strictEqual(q(nodeConn, "qr-box").style.display, "none", "bloc session retiré");
    assert.strictEqual(liveIntervals(2000).length, 1,
        "le polling continue : l'app peut renvoyer (multi-envoi)");
    assert.strictEqual(nativeOf(nodeConn, "image_file").value, "img_dessin.png", "image reçue");
    nodeConn.onRemoved();
    await tick(20);
    sessionUploads = 0;
    ok("connexion : QR retiré, session sans limite de temps, envoi appliqué");
}

console.log("24. Retrait de la node → la session est RETIRÉE côté pack (DELETE)");
{
    sessionState = "pending";
    nextToken = "jetonRetrait0123456789";
    const nodeGone = await attachFor("AIHImageCanvas");
    await tick(30);
    q(nodeGone, "draw").dispatchEvent(new window.Event("click"));
    await tick(40);
    const beforeGone = calls.length;
    assert.strictEqual(typeof nodeGone.onRemoved, "function", "onRemoved est branché");
    nodeGone.onRemoved();
    await tick(30);
    assert.ok(calls.slice(beforeGone).some((c) =>
        c.method === "DELETE" && c.url === "/aih/draw-session/jetonRetrait0123456789"),
        "DELETE /aih/draw-session/<jeton> au retrait de la node");
    assert.strictEqual(q(nodeGone, "qr-box").style.display, "none", "QR retiré");
    assert.strictEqual(liveIntervals(2000).length, 0, "aucun minuteur orphelin");
    ok("retrait de la node : jeton supprimé côté pack, QR retiré");
}

console.log(`✅ AIH Image Canvas — panneau téléphone (UI) : TOUS LES TESTS PASSENT (${n} assertions)`);

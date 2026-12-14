// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — LES IMAGES JOINTES PARTENT AU MODÈLE (contenu multimodal).
//
// Contrat verrouillé ici (court et ciblé) :
//   (a) un message utilisateur AVEC image envoie `content` sous forme de
//       PARTIES OpenAI-compatibles `[{type:'text'},{type:'image_url'}]` sur le
//       message COURANT — et nulle part ailleurs (les messages d'historique
//       restent des chaînes : aucune data URL recopiée) ;
//   (b) un message SANS image envoie `content` en CHAÎNE (comportement
//       historique : zéro régression) ;
//   (c) REPLI : si le fournisseur refuse le format multimodal, le MÊME tour est
//       rejoué UNE fois en texte seul (marqueur `[image jointe : nom]` intact),
//       un toast discret prévient l'utilisateur et la réponse aboutit ;
//   (d) cœur PUR (`Blobby._vision`) : contenu, extraction des data URLs,
//       repli texte-seul (sans mutation de la conversation) et détection de
//       refus vision (jamais sur un abandon de tour).
//
// Ce que ce test NE fait PAS (assumé) : ni canvas, ni vrai fournisseur, ni
// image réellement décodée (les data URLs sont injectées).
//
// Usage : node js/test_blobby_vision_parts.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const JSDOM = await loadJsdomOrSkip("test_blobby_vision_parts");
const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
});
const { window: domWindow } = dom;

globalThis.window = domWindow;
globalThis.document = domWindow.document;
globalThis.localStorage = domWindow.localStorage;
globalThis.getComputedStyle = domWindow.getComputedStyle.bind(domWindow);
globalThis.HTMLElement = domWindow.HTMLElement;
globalThis.Node = domWindow.Node;
globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
try { globalThis.navigator = domWindow.navigator; } catch { /* Node fournit déjà un navigator */ }
domWindow.matchMedia = domWindow.matchMedia
    || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));

localStorage.setItem("aih_locale", "fr");
localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: "http://aih.test", apiKey: "k", blobbyPreset: "3" }));

const DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
const PROMPT = "que vois-tu ?\n\n[image jointe : photo.png]";

function ndjsonStreamResponse(output) {
    const payload = (output && typeof output === "object")
        ? Object.assign({ status: "done", usage: {} }, output)
        : { status: "done", output, usage: {} };
    const body = JSON.stringify(payload) + "\n";
    const bytes = new TextEncoder().encode(body);
    let sent = false;
    return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/x-ndjson" : null) },
        body: new ReadableStream({
            pull(controller) {
                if (sent) { controller.close(); return; }
                sent = true;
                controller.enqueue(bytes);
            },
        }),
        json: async () => ({}),
        text: async () => body,
    };
}

function jsonResponse(data, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : null) },
        json: async () => data,
        text: async () => JSON.stringify(data),
    };
}

// ── Fake fetch pilotable : `rejectFirst` simule un refus multimodal ──────
const httpCalls = [];       // { url, body }
let rejectFirst = null;     // null | message d'erreur du fournisseur
let toolCallOn = 0;         // n° d'appel de flux qui répond par un tool_call (0 = jamais)
let streamCount = 0;

globalThis.fetch = async (url, init) => {
    const u = String(url);
    let body = null;
    try { body = init && typeof init.body === "string" ? JSON.parse(init.body) : null; } catch { body = null; }
    httpCalls.push({ url: u, body });
    if (u.endsWith("/api/keywords/llm-process/stream")) {
        streamCount++;
        if (streamCount === 1 && rejectFirst) {
            return jsonResponse({ error: rejectFirst }, 400);
        }
        if (streamCount === toolCallOn) {
            return ndjsonStreamResponse({
                output: "je regarde",
                tool_calls: [{ id: "call_1", type: "function", function: { name: "outil_inconnu", arguments: "{}" } }],
            });
        }
        return ndjsonStreamResponse("reponse-" + streamCount);
    }
    if (u.includes("/api/blobby/memory")) return jsonResponse({ results: [] });
    if (u.includes("/api/presets")) return jsonResponse([]);
    if (u.includes("/api/settings")) return jsonResponse({});
    return jsonResponse({});
};

domWindow.app = {
    graph: { nodes: [], setDirtyCanvas() {}, getNodeById() { return null; } },
    canvas: { setDirtyCanvas() {}, centerOnNode() {} },
    registerExtension() {},
    extensions: [],
};

await import("./aih_i18n.js");
await import("./blobby_companion.js");
const Blobby = domWindow.Blobby;
const I18n = domWindow.AIH.I18n;
assert.ok(Blobby && typeof Blobby._handleChatMessage === "function", "Blobby exposé");
assert.ok(Blobby._vision, "cœur pur de vision exposé (Blobby._vision)");

const doc = domWindow.document;
const chat = doc.createElement("div");
chat.id = "blobby-chat-msgs";
doc.body.appendChild(chat);

const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`test timeout (${label})`)), ms)),
]);
const msgs = (role) => [...chat.querySelectorAll(".blobby-msg")].filter((el) => el.dataset.role === role);
const streamCalls = () => httpCalls.filter((c) => c.url.endsWith("/api/keywords/llm-process/stream"));
function reset() {
    chat.innerHTML = "";
    httpCalls.length = 0;
    streamCount = 0;
    rejectFirst = null;
    toolCallOn = 0;
    Blobby.setMode("active"); // chemin OUTILS : c'est lui qui porte `messages`
}

/* ══════════ (a) image jointe → parties de contenu sur le message COURANT ══ */
console.log("(a) Une image jointe part en parties `image_url` (message courant seulement)");
reset();
// Le fil porte l'image (bulle utilisateur) puis le tour démarre : l'historique
// relu par le modèle est TEXTE, il ne doit contenir aucune data URL.
Blobby._addChatMessage(chat, "user", "tour precedent", {});
await withTimeout(Blobby._handleChatMessage(chat, PROMPT, { images: [DATA_URL] }), 8000, "a");

const callA = streamCalls()[0];
assert.ok(callA && callA.body && Array.isArray(callA.body.messages), "corps de requête = {messages: [...]}");
const bodyA = callA.body.messages;
const lastMsg = bodyA[bodyA.length - 1];
assert.strictEqual(lastMsg.role, "user", "le message multimodal est bien le message utilisateur");
assert.ok(Array.isArray(lastMsg.content), "`content` est un TABLEAU de parties");
assert.strictEqual(lastMsg.content[0].type, "text", "première partie = texte");
assert.ok(lastMsg.content[0].text.includes("[image jointe : photo.png]"),
    "le marqueur texte reste présent (modèles sans vision + historique)");
const imgParts = lastMsg.content.filter((p) => p.type === "image_url");
assert.strictEqual(imgParts.length, 1, "exactement une partie image");
assert.strictEqual(imgParts[0].image_url.url, DATA_URL, "l'image envoyée est la data URL locale exacte");
assert.ok(JSON.stringify(bodyA.slice(0, -1)).indexOf("data:image") === -1,
    "aucune data URL dans les messages d'historique");
assert.ok(Blobby._getRecentChatHistory(6).indexOf("data:image") === -1,
    "l'historique texte (`_getRecentChatHistory`) ne recopie aucune image");
assert.ok(msgs("blobby").some((e) => e.textContent.includes("reponse-1")), "la réponse du modèle est affichée");
ok("(a) contenu multimodal sur le seul message courant, historique sans data URL");

/* ══════════ (b) sans image → `content` reste une CHAÎNE (zéro régression) ═ */
console.log("(b) Sans image, `content` reste une chaîne simple");
reset();
await withTimeout(Blobby._handleChatMessage(chat, "bonjour sans image"), 8000, "b");
const callB = streamCalls()[0];
const lastB = callB.body.messages[callB.body.messages.length - 1];
assert.strictEqual(typeof lastB.content, "string", "`content` est une chaîne");
assert.ok(lastB.content.includes("bonjour sans image"), "le texte utilisateur est bien transmis");
assert.ok(JSON.stringify(callB.body).indexOf("image_url") === -1, "aucune partie image dans le corps");
ok("(b) sans image : chaîne simple, aucun `image_url`");

/* ══════════ (c) refus du fournisseur → repli TEXTE une seule fois ════════ */
console.log("(c) Refus multimodal (400) → reprise en texte seul + toast, message jamais perdu");
reset();
rejectFirst = "This model does not support image input";
await withTimeout(Blobby._handleChatMessage(chat, PROMPT, { images: [DATA_URL] }), 8000, "c");
const callsC = streamCalls();
assert.strictEqual(callsC.length, 2, "exactement DEUX tentatives (pas de boucle)");
assert.ok(Array.isArray(callsC[0].body.messages.slice(-1)[0].content), "1ʳᵉ tentative : parties (avec image)");
const lastC = callsC[1].body.messages[callsC[1].body.messages.length - 1];
assert.strictEqual(typeof lastC.content, "string", "2ᵉ tentative : `content` en CHAÎNE");
assert.ok(lastC.content.includes("[image jointe : photo.png]"), "le marqueur de pièce jointe est conservé");
assert.ok(JSON.stringify(callsC[1].body).indexOf("image_url") === -1, "aucune image dans la reprise");
assert.ok(msgs("blobby").some((e) => e.textContent.includes("reponse-2")), "la réponse aboutit quand même");
assert.ok(!chat.querySelector("[data-blobby-error]"), "aucune carte d'erreur : le repli a réussi");
assert.ok(doc.body.textContent.includes(I18n.t("bl.attach.visionUnsupported").slice(0, 30)),
    "un toast discret prévient que l'image n'a pas été acceptée");
ok("(c) 400 vision → une reprise texte, toast, réponse rendue");

/* ══════════ (c2) repli vision + boucle d'outils : jamais d'image ensuite ═ */
console.log("(c2) Après un refus vision, les tours d'outils suivants restent en texte");
reset();
rejectFirst = "image_url is not supported";
toolCallOn = 2;                    // 1 = refus, 2 = tool_call, 3 = réponse finale
await withTimeout(Blobby._handleChatMessage(chat, PROMPT, { images: [DATA_URL] }), 8000, "c2");
const callsC2 = streamCalls();
assert.strictEqual(callsC2.length, 3, "trois appels : refus, reprise avec tool_call, tour final");
assert.ok(Array.isArray(callsC2[0].body.messages.slice(-1)[0].content), "1er appel : contenu multimodal");
for (const call of callsC2.slice(1)) {
    const last = call.body.messages[call.body.messages.length - 1];
    assert.ok(last.content === undefined || typeof last.content === "string",
        "aucune partie de contenu après le refus");
    assert.ok(JSON.stringify(call.body).indexOf("data:image") === -1,
        "aucune data URL renvoyée après le refus");
}
assert.ok(msgs("blobby").some((e) => e.textContent.includes("reponse-3")), "le tour final aboutit");
ok("(c2) le repli tient sur toute la boucle d'outils (aucune image renvoyée)");

/* ══════════ (d) cœur PUR : contenu, extraction, repli, détection ═════════ */
console.log("(d) Cœur pur `Blobby._vision`");
const V = Blobby._vision;
assert.strictEqual(V.content("texte", []), "texte", "aucune image ⇒ chaîne inchangée");
assert.strictEqual(V.content("texte", null), "texte", "images absentes ⇒ chaîne inchangée");
assert.strictEqual(V.content("texte", ["https://exemple.test/a.png"]), "texte",
    "une URL DISTANTE n'est jamais acceptée (seule une data URL locale part)");
const partsD = V.content("texte", [DATA_URL, "data:image/jpeg;base64,AA"]);
assert.ok(Array.isArray(partsD) && partsD.length === 3, "texte + une partie par image");
assert.deepStrictEqual(partsD[1], { type: "image_url", image_url: { url: DATA_URL } }, "forme OpenAI exacte");
assert.deepStrictEqual(V.imageDataUrls([
    { kind: "image", dataUrl: DATA_URL },
    { kind: "file", name: "x" },
    { kind: "image", dataUrl: "blob:abc" },
]), [DATA_URL], "seules les images en data URL sont retenues");

const convo = [
    { role: "user", content: [{ type: "text", text: "un" }, { type: "image_url", image_url: { url: DATA_URL } }] },
    { role: "assistant", content: "ok" },
];
const flat = V.textOnlyMessages(convo);
assert.strictEqual(typeof flat[0].content, "string", "les parties sont repliées en texte");
assert.strictEqual(flat[0].content, "un", "seules les parties texte sont gardées");
assert.strictEqual(flat[1], convo[1], "un message texte est rendu tel quel");
assert.ok(Array.isArray(convo[0].content), "la conversation d'origine n'est PAS mutée");
assert.strictEqual(flat.length, convo.length, "même nombre de messages");

assert.strictEqual(V.isRejection({ code: "http_error", message: "This model does not support image input" }), true,
    "refus explicite détecté");
assert.strictEqual(V.isRejection({ code: "http_error", message: "boom", data: { error: "invalid content type" } }), true,
    "erreur de type de contenu détectée");
assert.strictEqual(V.isRejection({ code: "http_error", message: "unauthorized", data: { status: 401 } }), false,
    "une 401 n'est PAS un refus vision");
assert.strictEqual(V.isRejection({ code: "turn_aborted", message: "image" }), false,
    "un abandon de tour n'est jamais confondu avec un refus");
ok("(d) cœur pur : contenu, extraction, repli texte et détection conformes");

console.log(`\n✅ Vision Blobby (images jointes envoyées au modèle, repli texte) : ${n} groupes d'assertions PASSENT`);

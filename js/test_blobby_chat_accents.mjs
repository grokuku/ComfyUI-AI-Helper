// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — ENCODAGE DU FLUX (accents cassés « CafÃ© »).
//
// Demande utilisateur : « j'aimerais que les accents soient affichés
// correctement ». Deux maillons sont couverts ici, du côté CLIENT :
//
//   (a) le flux NDJSON est décodé avec `new TextDecoder('utf-8')` ET
//       `decode(chunk, { stream: true })` : un caractère multi-octets COUPÉ
//       entre deux morceaux doit être recollé (sans `stream: true`, chaque
//       morceau est décodé isolément et le caractère devient U+FFFD) ;
//   (b) le tampon du décodeur est VIDÉ en fin de flux (`decode()` sans
//       argument) et la dernière ligne sans '\n' est traitée : un dernier
//       accent ne doit pas être perdu ;
//   (c) l'affichage ne double-échappe pas les entités : `&eacute;` envoyé par
//       le modèle reste du TEXTE visible (`&amp;eacute;` serait une double
//       échappe, donc un bug d'affichage distinct).
//
// La cause SERVEUR (requests décode un `text/event-stream` sans charset en
// ISO-8859-1 → mojibake) est verrouillée côté backend AI-Helper par
// backend/tests/test_llm_stream_encoding.py.
//
// CONTRÔLE NÉGATIF : retirer `{ stream: true }` (M1) fait ROUGIR (a) ; retirer
// le vidage final fait ROUGIR (b).
//
// Usage : node js/test_blobby_chat_accents.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const JSDOM = await loadJsdomOrSkip("test_blobby_chat_accents");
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
domWindow.matchMedia = domWindow.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));

localStorage.setItem("aih_locale", "fr");
localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: "http://aih.test", apiKey: "k", blobbyPreset: "3" }));

// ── Faux flux NDJSON au niveau OCTETS (indispensable pour couper un caractère) ──
const streamPlans = [];   // [{ bytes: Uint8Array[] }]

function byteStreamResponse(chunks) {
    let i = 0;
    const body = new ReadableStream({
        pull(controller) {
            if (i >= chunks.length) { controller.close(); return; }
            controller.enqueue(chunks[i++]);
        },
    });
    return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/x-ndjson; charset=utf-8" : null) },
        body,
        json: async () => ({}),
        text: async () => "",
    };
}

function jsonResponse(data) {
    return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : null) },
        json: async () => data,
        text: async () => JSON.stringify(data),
    };
}

globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/keywords/llm-process/stream")) {
        const plan = streamPlans.shift();
        assert.ok(plan, "un plan de flux doit être armé avant l'appel");
        return byteStreamResponse(plan.bytes);
    }
    if (u.includes("/api/keywords/llm-process")) return jsonResponse({ output: "json" });
    if (u.includes("/api/blobby/memory")) return jsonResponse({ results: [] });
    if (u.includes("/api/presets")) return jsonResponse([]);
    if (u.includes("/api/settings")) return jsonResponse({});
    return jsonResponse({});
};

globalThis.window.app = {
    graph: { nodes: [], setDirtyCanvas() {}, getNodeById() { return null; } },
    canvas: { setDirtyCanvas() {}, centerOnNode() {} },
    registerExtension() {},
    extensions: [],
};

await import("./aih_i18n.js");
await import("./blobby_companion.js");
const Blobby = domWindow.Blobby;
assert.ok(Blobby && typeof Blobby._handleChatMessage === "function", "Blobby exposé (window.Blobby)");

const chat = document.createElement("div");
chat.id = "blobby-chat-msgs";
document.body.appendChild(chat);

const enc = new TextEncoder();
const ndjsonBytes = (obj) => enc.encode(JSON.stringify(obj) + "\n");
const doneEvent = (output) => ndjsonBytes({ status: "done", output, usage: {}, max_context: 8192, context_source: "manual" });
const msgs = (role) => [...chat.querySelectorAll(".blobby-msg")].filter((el) => el.dataset.role === role);
const blobbyTexts = () => msgs("blobby").map((e) => e.textContent);

function reset() {
    chat.innerHTML = "";
    streamPlans.length = 0;
    Blobby.setMode("read");
}

const ACCENTUE = "Café terminé — déjà vu, à côté, où ça ? 😀";

/* ══════════ (a) Caractère multi-octets COUPÉ entre deux morceaux ════════ */
console.log("(a) Un « é » à cheval sur deux chunks est reconstitué (pas de U+FFFD)");
reset();
{
    const full = Buffer.concat([
        ndjsonBytes({ status: "start" }),
        ndjsonBytes({ status: "delta", text: ACCENTUE }),
        doneEvent(ACCENTUE),
    ]);
    // Coupe APRÈS le premier octet de « é » (0xC3) : l'octet 0xA9 ouvre le chunk
    // suivant. Sans `{ stream: true }`, TextDecoder rend U+FFFD pour ce morceau.
    const idx = full.indexOf(0xC3) + 1;
    assert.ok(idx > 0, "un octet multi-octets a bien été trouvé");
    streamPlans.push({ bytes: [full.subarray(0, idx), full.subarray(idx)] });
}
await Blobby._handleChatMessage(chat, "salue-moi");
{
    const texts = blobbyTexts();
    const final = texts[texts.length - 1] || "";
    assert.strictEqual(final, ACCENTUE, `accents restitués tels quels : ${JSON.stringify(final)}`);
    assert.ok(!final.includes("\uFFFD"), "aucun caractère de remplacement (le caractère a été recollé)");
    assert.ok(!final.includes("Ã©") && !final.includes("â€"), "aucun mojibake");
    assert.ok(chat.textContent.includes("Café"), "l'accent est VISIBLE dans le DOM");
}
ok("(a) flux coupé au milieu d'un caractère → « Café terminé — déjà vu, à côté, où ça ? »");

/* ══════════ (b) Dernière ligne sans '\n' + vidage final du décodeur ═════ */
console.log("(b) Dernière ligne sans saut de ligne final : traitée quand même");
reset();
{
    const start = ndjsonBytes({ status: "start" });
    // Dernier événement SANS '\n' final et dont le dernier caractère accentué
    // est lui aussi coupé entre deux morceaux.
    const done = enc.encode(JSON.stringify({ status: "done", output: "fini, dernière à côté", usage: {} }));
    const cut = done.length - 2; // coupe au milieu du « é » final (« … côté »)
    streamPlans.push({ bytes: [start, done.subarray(0, cut), done.subarray(cut)] });
}
await Blobby._handleChatMessage(chat, "termine");
{
    const final = blobbyTexts().pop() || "";
    assert.strictEqual(final, "fini, dernière à côté", `dernier événement sans '\\n' traité : ${JSON.stringify(final)}`);
}
ok("(b) vidage final du décodeur + reliquat du tampon → dernier message complet");

/* ══════════ (c) Pas de DOUBLE échappement d'entités au rendu ════════════ */
console.log("(c) Une entité envoyée par le modèle reste du texte, pas une double échappe");
reset();
{
    const txt = "Entités brutes : &eacute; et &amp; (le modèle peut en écrire).";
    streamPlans.push({ bytes: [ndjsonBytes({ status: "start" }), doneEvent(txt)] });
}
await Blobby._handleChatMessage(chat, "entités");
{
    const el = msgs("blobby").pop();
    assert.ok(el, "message final rendu");
    assert.ok(el.textContent.includes("&eacute;"), `entité affichée littéralement (pas &amp;eacute;) : ${el.textContent}`);
    // Échappe SIMPLE attendue dans le HTML ("&eacute;" → "&amp;eacute;") : le
    // navigateur affiche alors le texte littéral. La DOUBLE échappe se
    // reconnaîtrait au TEXTE affiché lui-même (« &amp;eacute; »).
    assert.ok(!el.textContent.includes("&amp;eacute;"), "aucune double échappe (texte affiché)");
    assert.ok(!el.textContent.includes("Ã©"), "aucun mojibake");
    // Le texte accentué réel est rendu accentué.
    assert.ok(el.textContent.includes("é"), "accents réels préservés");
}
ok("(c) aucune double échappe d'entité (rendu texte fidèle, accents préservés)");

/* ══════════ (d) Invariants STATIQUES (anti-régression de l'encodage) ════ */
console.log("(d) Invariants statiques : TextDecoder UTF-8 + { stream: true } + vidage final");
{
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, "blobby_companion.js"), "utf8");
    assert.ok(/new TextDecoder\(\s*['"]utf-8['"]\s*\)/.test(src),
        "décodeur UTF-8 explicite (jamais l'encodage par défaut du navigateur)");
    assert.ok(/\.decode\([^)]*\{\s*stream:\s*true\s*\}/.test(src),
        "décodage INCRÉMENTAL : un caractère coupé entre deux chunks est recollé");
    assert.ok(/\.decode\(\)/.test(src), "vidage FINAL du décodeur en fin de flux");
    assert.ok(!/decoder\.decode\(chunk\.value\)/.test(src), "aucun décodage non incrémental");
}
ok("(d) les trois invariants d'encodage sont présents dans le code livré");

console.log(`\n✅ Chat Blobby — encodage du flux (accents) : ${n} groupes d'assertions PASSENT`);
process.exit(0);

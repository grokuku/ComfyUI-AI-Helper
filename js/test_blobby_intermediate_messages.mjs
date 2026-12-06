// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — LES MESSAGES INTERMÉDIAIRES RESTENT AFFICHÉS.
//
// Demande utilisateur : « j'aimerais que les messages intermédiaires (entre
// deux lancements d'outils) restent affichés ».
//
// CAUSE (bug, pas feature) — deux moitiés qui se combinaient :
//   1. la bulle de streaming est TEMPORAIRE : `onDelta(null)` la retire en fin
//      de flux (_blobbyMakeStreamRenderer) → le texte d'un tour d'outil
//      s'effaçait à la fin du tour ;
//   2. ce texte n'était JAMAIS ré-ajouté en persistance : onToolCall ne rendait
//      que la pastille, et runToolLoop ne renvoie que le finalReply du DERNIER
//      tour (le texte intermédiaire ne servait qu'à l'écho provider).
//
// Contrat verrouillé ici, sur une séquence RÉELLE envoyée au chat :
//   texte → tool_call → texte → tool_call → texte
//   (a) EXACTEMENT 3 textes assistant VISIBLES, dans l'ordre ;
//   (b) EXACTEMENT 2 pastilles d'outils, intercalées entre les textes ;
//   (c) aucun texte n'est écrasé ni dupliqué (comparaison stricte des chaînes) ;
//   (d) les textes intermédiaires sont rendus par la voie normale (markdown
//       échappé) : une sortie de modèle hostile reste du TEXTE (M10) ;
//   (e) invariants STATIQUES : le texte du tour est retenu puis rendu AVANT la
//       pastille (et non « gardé en douce » dans un historique caché).
//
// CONTRÔLE NÉGATIF : voir /projects/.aih_tmp/blobby_chat_lots/mutate.py
// (M7 `innerHTML =` au lieu d'append, M8 message assistant écrasé au tool_call).
//
// Usage : node js/test_blobby_intermediate_messages.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const JSDOM = await loadJsdomOrSkip("test_blobby_intermediate_messages");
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

// ── Flux NDJSON scripté (un plan par tour LLM) ──────────────────────────
const streamPlans = [];
const enc = new TextEncoder();
const ndjson = (obj) => enc.encode(JSON.stringify(obj) + "\n");

function streamResponse(chunks) {
    let i = 0;
    const body = new ReadableStream({
        pull(controller) {
            if (i >= chunks.length) { controller.close(); return; }
            controller.enqueue(chunks[i++]);
        },
    });
    return {
        ok: true, status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/x-ndjson" : null) },
        body, json: async () => ({}), text: async () => "",
    };
}
function jsonResponse(data) {
    return {
        ok: true, status: 200,
        headers: { get: () => "application/json" },
        json: async () => data,
        text: async () => JSON.stringify(data),
    };
}

globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/keywords/llm-process/stream")) {
        const plan = streamPlans.shift();
        assert.ok(plan, "un plan de flux doit être armé avant chaque tour");
        return streamResponse(plan);
    }
    if (u.includes("/api/blobby/memory")) return jsonResponse({ results: [] });
    if (u.includes("/api/presets")) return jsonResponse([]);
    return jsonResponse({});
};

globalThis.window.app = {
    graph: {
        nodes: [{ id: 3, type: "KSampler", title: "KSampler", widgets: [] }],
        setDirtyCanvas() {}, getNodeById(id) { return id === 3 ? this.nodes[0] : null; },
    },
    canvas: { setDirtyCanvas() {}, centerOnNode() {} },
    registerExtension() {},
    extensions: [],
};

function mockOpenModal(opts) {
    const modal = document.createElement("div");
    modal.className = "aih-dialog-root " + (opts.className || "");
    const header = document.createElement("div");
    header.className = "aih-dialog-header";
    header.appendChild(document.createElement("span")).className = "aih-dialog-title";
    header.appendChild(document.createElement("div")).className = "aih-dialog-header-right";
    const body = document.createElement("div");
    body.className = "aih-dialog-body";
    if (opts.content) body.appendChild(opts.content);
    modal.appendChild(header);
    modal.appendChild(body);
    document.body.appendChild(modal);
    return { modal, el: modal, body, header, close() { modal.remove(); } };
}

await import("./aih_i18n.js");
const I18n = domWindow.AIH.I18n;
I18n.setLocale("fr");
await import("./blobby_companion.js");
domWindow.aihOpenModalV2 = mockOpenModal;

const Blobby = domWindow.Blobby;
assert.ok(Blobby, "Blobby exposé");
assert.ok(domWindow.BlobbyTools && domWindow.BlobbyTools.listTools().length >= 3, "registre d'outils chargé");

Blobby._initMode();
// Mode ACTIF + tool-calling : c'est le chemin qui perdait les textes.
Blobby.setMode("active");
Blobby._openChatModal();
const chat = document.getElementById("blobby-chat-msgs");
assert.ok(chat, "#blobby-chat-msgs présent");

const toolCall = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const done = (output, toolCalls) => ndjson(Object.assign(
    { status: "done", output, usage: {}, max_context: 8192, context_source: "manual" },
    toolCalls ? { tool_calls: toolCalls } : {}));

const TEXT_1 = "Je regarde d'abord les nœuds du workflow.";
const TEXT_2 = "Maintenant je lis les paramètres du KSampler.";
const TEXT_3 = "C'est fait : le seed est à 42.";

/* ══════════ Séquence réelle : texte → outil → texte → outil → texte ════ */
console.log("Séquence : texte → tool_call → texte → tool_call → texte");
chat.innerHTML = "";
streamPlans.push([
    ndjson({ status: "start" }),
    ndjson({ status: "delta", text: TEXT_1.slice(0, 20) }),
    ndjson({ status: "delta", text: TEXT_1.slice(20) }),
    done(TEXT_1, [toolCall("c1", "list_nodes", {})]),
]);
streamPlans.push([
    ndjson({ status: "start" }),
    ndjson({ status: "delta", text: TEXT_2 }),
    done(TEXT_2, [toolCall("c2", "get_node_by_id", { id: 3 })]),
]);
streamPlans.push([
    ndjson({ status: "start" }),
    ndjson({ status: "delta", text: TEXT_3 }),
    done(TEXT_3),
]);

await Blobby._handleChatMessage(chat, "vérifie le seed du KSampler");

const blobbyEls = [...chat.querySelectorAll('.blobby-msg[data-role="blobby"]')]
    .filter((el) => el.dataset.streaming !== "1");
const actionEls = [...chat.querySelectorAll('.blobby-msg[data-role="action"]')];

/* (a) Trois textes VISIBLES, dans l'ordre */
{
    assert.strictEqual(blobbyEls.length, 3,
        `3 textes assistant visibles (vu ${blobbyEls.length} : ${JSON.stringify(blobbyEls.map((e) => e.textContent))})`);
    assert.strictEqual(blobbyEls[0].textContent.trim(), TEXT_1, "1ᵉʳ texte intact");
    assert.strictEqual(blobbyEls[1].textContent.trim(), TEXT_2, "2ᵉ texte (intermédiaire) intact");
    assert.strictEqual(blobbyEls[2].textContent.trim(), TEXT_3, "réponse finale intacte");
}
ok("(a) les 3 textes assistant restent affichés (aucun n'est effacé à la fin du tour)");

/* (b) Deux pastilles, intercalées */
{
    assert.strictEqual(actionEls.length, 2, `2 pastilles d'outils (vu ${actionEls.length})`);
    assert.ok(actionEls[0].textContent.includes("list_nodes"), "1ʳᵉ pastille = list_nodes");
    assert.ok(actionEls[1].textContent.includes("get_node_by_id"), "2ᵉ pastille = get_node_by_id");
}
ok("(b) les 2 pastilles d'outils sont présentes et nommées");

/* (c) Ordre strict : texte1 < pastille1 < texte2 < pastille2 < texte3 */
{
    // Ordre des ENFANTS DIRECTS du fil : une pastille vit dans .blobby-action-row.
    const seq = [...chat.children].map((el) => {
        if (el.classList.contains("blobby-action-row")) return "action";
        return el.dataset.role || "?";
    }).filter((kind) => kind === "action" || kind === "blobby");
    assert.deepStrictEqual(seq, ["blobby", "action", "blobby", "action", "blobby"],
        `ordre du fil : texte → outil → texte → outil → texte (vu ${JSON.stringify(seq)})`);
    // Aucune bulle de streaming résiduelle (elle est retirée en fin de flux).
    assert.strictEqual(chat.querySelectorAll(".blobby-msg-streaming").length, 0,
        "aucune bulle temporaire résiduelle");
}
ok("(c) ordre du fil strictement préservé : texte → outil → texte → outil → texte");

/* (d) Le contenu envoyé au LLM n'est pas pollué par l'affichage */
{
    const src = (() => {
        const here = path.dirname(fileURLToPath(import.meta.url));
        return fs.readFileSync(path.join(here, "blobby_companion.js"), "utf8");
    })();
    assert.ok(/pendingAssistantText/.test(src), "le texte du tour est retenu explicitement");
    assert.ok(/self\._addChatMessage\(container, 'blobby', assistantText\)/.test(src),
        "il est rendu par la voie NORMALE (_addChatMessage → markdown échappé)");
    // Rendu AVANT la pastille : l'appel de rendu précède la création de la puce.
    const body = src.slice(src.indexOf("onToolCall: function(res, tc)"));
    const iRender = body.indexOf("_addChatMessage(container, 'blobby', assistantText)");
    const iChip = body.indexOf("_addChatMessage(container, 'action', labelTxt");
    assert.ok(iRender >= 0 && iChip > iRender, "le texte assistant est rendu AVANT la pastille du tour");
    // Et ce n'est PAS un historique caché : rien n'est stocké hors du DOM.
    assert.ok(!/assistantHistory/.test(src), "aucun historique occulte : le texte vit dans le fil");
}
ok("(d) correctif à la source : rendu dans le fil, avant la pastille, sans historique occulte");

/* (e) Sécurité : un texte de modèle hostile reste du TEXTE (M10) ──────── */
console.log("(e) Texte de modèle hostile : rendu en TEXTE (échappé), jamais en HTML");
chat.innerHTML = "";
streamPlans.length = 0;
{
    const hostile = '<img src=x onerror="alert(1)"> et <script>alert(2)</script>';
    streamPlans.push([
        ndjson({ status: "start" }),
        done(hostile, [toolCall("c9", "list_nodes", {})]),
    ]);
    streamPlans.push([ndjson({ status: "start" }), done("fin")]);
}
await Blobby._handleChatMessage(chat, "charge ceci");
{
    const first = [...chat.querySelectorAll('.blobby-msg[data-role="blobby"]')][0];
    assert.ok(first, "le texte intermédiaire est affiché");
    assert.strictEqual(first.querySelectorAll("img, script").length, 0,
        "aucune balise créée depuis la sortie du modèle");
    assert.ok(first.textContent.includes("<img src=x"), "le HTML est affiché littéralement");
    assert.strictEqual(first.innerHTML.includes("<img"), false, "aucune balise <img> dans le HTML rendu");
}
ok("(e) sortie hostile échappée : aucune injection dans le fil");

console.log(`\n✅ Messages intermédiaires conservés : ${n} groupes d'assertions PASSENT`);
process.exit(0);

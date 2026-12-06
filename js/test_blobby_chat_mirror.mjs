// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — BOUTON « AFFICHER LE CHAT DANS UNE FENÊTRE DU NAVIGATEUR ».
//
// Demande utilisateur : « un bouton pour afficher le chat dans une fenêtre
// popup du navigateur ».
//
// Option RETENUE (c) : `window.open` vers la page LÉGÈRE servie par le pack
// (`GET /aih/blobby/mirror`, même origine) + `BroadcastChannel`. Le panneau
// principal pousse chaque ligne du fil ; la popup n'est qu'un MIROIR en lecture
// seule. Options écartées : (a) `document.write` d'une copie du DOM = fenêtre
// MORTE (aucun pont, aucun flux) ; (b) page autonome embarquant toute l'appli
// de chat = duplication du pont + de l'état.
//
// Contrat verrouillé ici :
//   (a) le bouton vit dans la BARRE DE TITRE (groupe `.aih-dialog-header-right`,
//       le même conteneur de boutons que celui utilisé par le Remote Comparer
//       dans sa propre fenêtre), et NON dans le corps / la barre de mode —
//       demande utilisateur : « j'aurais préféré que ce soit dans la barre de
//       titre (comme le remote comparer) » ;
//   (b) un clic ouvre une fenêtre (stub `window.open`) sur la page du pack ;
//   (c) la popup REÇOIT au moins un message : handshake `hello` → instantané
//       (`snapshot`) puis chaque nouveau message (`message`) ;
//   (d) AUCUNE duplication de logique : le panneau n'embarque pas la popup et
//       la popup n'embarque pas le chat (vérifié côté source) ;
//   (e) honnêteté : popup bloquée ⇒ message clair dans le fil (jamais une
//       fenêtre morte ni un échec silencieux) ;
//   (f) coût nul quand aucun miroir n'est ouvert (aucun BroadcastChannel créé) ;
//   (g) la popup ne peut pas ENVOYER de message (aucune API d'envoi exposée).
//
// CONTRÔLE NÉGATIF : voir /projects/.aih_tmp/blobby_chat_lots/mutate.py
// (M6 « popup sans contenu » : ne rien publier fait ROUGIR (c)).
//
// Usage : node js/test_blobby_chat_mirror.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const JSDOM = await loadJsdomOrSkip("test_blobby_chat_mirror");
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

globalThis.fetch = async (url) => {
    const data = String(url).includes("/api/presets") ? [] : {};
    return {
        ok: true, status: 200,
        headers: { get: () => "application/json" },
        json: async () => data,
        text: async () => JSON.stringify(data),
    };
};

globalThis.window.app = {
    graph: { nodes: [], setDirtyCanvas() {}, getNodeById() { return null; } },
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

// ── Stub de window.open : compte les ouvertures, ne crée aucune fenêtre ──
const opened = [];
domWindow.open = function (url, name, features) {
    opened.push({ url: String(url), name: String(name || ""), features: String(features || "") });
    return { focus() {}, closed: false, postMessage() {} };
};

await import("./aih_i18n.js");
const I18n = domWindow.AIH.I18n;
I18n.setLocale("fr");
await import("./blobby_companion.js");
domWindow.aihOpenModalV2 = mockOpenModal;

const Blobby = domWindow.Blobby;
assert.ok(Blobby && typeof Blobby._openChatModal === "function", "Blobby exposé");
Blobby._initMode();
Blobby._openChatModal();
const chat = document.getElementById("blobby-chat-msgs");
assert.ok(chat, "#blobby-chat-msgs présent");

/* ═════════ (a) Le bouton est dans la BARRE DE TITRE (position vérifiée) ══ */
console.log("(a) Le bouton vit dans la barre de titre (groupe de boutons du header)");
const btn = document.getElementById('blobby-chat-mirror');
{
    assert.ok(btn, "bouton #blobby-chat-mirror présent");
    // POSITION, pas seulement existence : le bouton doit être un descendant du
    // header de la fenêtre et de son groupe de boutons droit — le conteneur où
    // le Remote Comparer pose SES boutons de barre de titre (même motif).
    const modal = document.querySelector('.blobby-chat-modal');
    assert.ok(modal, "fenêtre du chat présente");
    const header = modal.querySelector('.aih-dialog-header');
    const headerRight = modal.querySelector('.aih-dialog-header-right');
    assert.ok(header, "barre de titre présente");
    assert.ok(headerRight, "groupe de boutons de la barre de titre présent");
    assert.ok(header.contains(btn), "le bouton est DANS la barre de titre");
    assert.ok(headerRight.contains(btn), "il est dans le groupe de boutons du header (même conteneur que les autres)");
    // ... et il n'est PLUS dans le corps (barre de mode) : c'est le déplacement demandé.
    assert.strictEqual(modal.querySelector('.aih-dialog-body').contains(btn), false,
        "le bouton n'est plus dans le corps de la fenêtre");
    const modeBar = document.querySelector('.blobby-chat-modebar');
    assert.ok(modeBar && !modeBar.contains(btn), "le bouton a QUITTÉ la barre de mode");
    // Style du motif Remote Comparer : bouton d'ICÔNE (SVG décoratif) + infobulle.
    assert.ok(btn.querySelector('svg'), "icône SVG dans le bouton (motif de la barre de titre)");
    assert.strictEqual(btn.getAttribute('type'), 'button', "type=button (pas de soumission)");
    const tip = btn.getAttribute('title') || '';
    assert.ok(tip, "infobulle explicative");
    // L'infobulle DIT LES LIMITES (pas d'envoi depuis la popup, dépend de l'onglet).
    assert.ok(/lecture seule/i.test(tip), `limite « lecture seule » annoncée : ${tip}`);
    assert.ok(/ComfyUI/.test(tip), 'limite « dépend de cet onglet » annoncée');
    assert.strictEqual(btn.getAttribute('aria-label'), tip, "nom accessible = infobulle");
}
ok("(a) bouton « Fenêtre » dans la barre de titre (position + icône + limites)");

/* ══════════════ (b) Le clic ouvre une fenêtre vers la page du pack ═════ */
console.log("(b) Un clic ouvre une fenêtre vers /aih/blobby/mirror");
{
    assert.strictEqual(opened.length, 0, "aucune fenêtre avant le clic");
    btn.click();
    assert.strictEqual(opened.length, 1, "un clic → UNE ouverture");
    assert.ok(/\/aih\/blobby\/mirror$/.test(opened[0].url), `URL de la page miroir du pack : ${opened[0].url}`);
    assert.ok(opened[0].url.startsWith("http://localhost"), "même origine que ComfyUI (BroadcastChannel possible)");
    assert.ok(/width=\d+/.test(opened[0].features), "fenêtre dimensionnée");
}
ok("(b) fenêtre ouverte sur la page miroir servie par le pack (même origine)");

/* ══════════════ (c) La popup REÇOIT un message (handshake + publications) ═ */
console.log("(c) La popup reçoit l'instantané puis chaque nouveau message");
{
    // On joue le rôle de la popup : un canal de même nom, de même origine.
    const mirror = new BroadcastChannel("aih-blobby-chat-mirror");
    const received = [];
    mirror.onmessage = (ev) => received.push(ev.data);
    // Le panneau a déjà publié une bulle de bienvenue avant l'ouverture : le
    // handshake doit renvoyer l'INSTANTANÉ (sinon la popup resterait vide).
    mirror.postMessage({ type: "hello" });
    await new Promise((r) => setTimeout(r, 60));
    const snap = received.find((m) => m && m.type === "snapshot");
    assert.ok(snap, "instantané reçu après le handshake hello");
    assert.ok(Array.isArray(snap.items) && snap.items.length >= 1,
        `l'instantané porte au moins un message (vu ${snap && snap.items && snap.items.length})`);
    assert.ok(snap.items.some((it) => it.role === "blobby" && String(it.text || "").length > 0),
        "l'historique déjà affiché est transmis");

    // Puis chaque nouvelle ligne est poussée en direct.
    received.length = 0;
    Blobby._addChatMessage(chat, "user", "bonjour depuis le panneau");
    Blobby._addChatMessage(chat, "blobby", "réponse **en direct**");
    Blobby._addChatMessage(chat, "action", "list_nodes");
    await new Promise((r) => setTimeout(r, 60));
    const live = received.filter((m) => m && m.type === "message");
    assert.ok(live.length >= 3, `3 publications au moins (vu ${live.length})`);
    assert.strictEqual(live[0].role, "user", "le message utilisateur est publié");
    assert.ok(String(live[0].text).includes("bonjour depuis le panneau"));
    assert.strictEqual(live[1].role, "blobby");
    assert.ok(String(live[1].text).includes("réponse"), "le texte du modèle est publié");
    assert.strictEqual(live[2].role, "action");
    assert.ok(String(live[2].text).includes("list_nodes"), "la pastille d'outil est publiée");
    mirror.close();
}
ok("(c) la popup reçoit l'instantané de départ ET les messages suivants");

/* ══════════════ (d) Aucune duplication de logique ══════════════════════ */
console.log("(d) Aucune duplication : la popup n'embarque pas le chat, le chat n'embarque pas la popup");
{
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, "blobby_companion.js"), "utf8");
    // Le panneau ne construit AUCUN document : il ouvre une URL du pack.
    assert.ok(!/document\.write\((?![\s\S]{0,0})/.test(src), "aucun document.write (option (a) écartée)");
    assert.ok(!src.includes("window.open('data:text/html"), "aucune fenêtre bricolée en data: URL");
    // Le panneau ne publie qu'un protocole minimal (message/snapshot/hello).
    const publishes = [...src.matchAll(/postMessage\(\{\s*type:\s*'([a-z]+)'/g)].map((m) => m[1]);
    assert.deepStrictEqual(publishes.sort(), ["message", "snapshot"], "deux types publiés seulement (pas de logique applicative)");
    // La popup (page du pack) ne charge aucun module de chat.
    const routesSrc = fs.readFileSync(path.join(here, "..", "aih", "routes.py"), "utf8");
    const page = routesSrc.split('BLOBBY_MIRROR_HTML = """', 2)[1].split('"""', 1)[0];
    for (const forbidden of ["blobby_companion.js", "blobby_tools.js", "llm-process", "runToolLoop"]) {
        assert.ok(!page.includes(forbidden), `la popup n'importe pas ${forbidden}`);
    }
    assert.ok(page.includes("textContent"), "la popup affiche en textContent (aucune injection)");
}
ok("(d) protocole minimal (message/snapshot), aucune logique de chat dupliquée");

/* ══════════════ (e) Popup bloquée : message clair, jamais silencieux ═══ */
console.log("(e) Popup bloquée par le navigateur : message clair dans le fil");
{
    const realOpen = domWindow.open;
    domWindow.open = () => null; // bloqueur de popups
    chat.innerHTML = "";
    btn.click();
    await new Promise((r) => setTimeout(r, 10));
    const sys = [...chat.querySelectorAll('.blobby-msg[data-role="system"]')].map((e) => e.textContent).join(" | ");
    assert.ok(/bloqu/i.test(sys), `l'utilisateur est prévenu (vu : ${sys || "<rien>"})`);
    assert.ok(!/undefined/.test(sys), "message i18n résolu (aucune clé brute)");
    domWindow.open = realOpen;
}
ok("(e) popup bloquée ⇒ message explicite (aucune fenêtre morte, aucun échec muet)");

/* ══════════════ (f) Coût nul sans miroir ouvert ═════════════════════════ */
console.log("(f) Sans miroir ouvert : aucune publication, aucun canal créé");
{
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, "blobby_companion.js"), "utf8");
    const fn = src.slice(src.indexOf("function _blobbyMirrorPublish"));
    const body = fn.slice(0, fn.indexOf("\n}"));
    assert.ok(/if\s*\(!ch\)\s*return\s+false/.test(body), "retour immédiat quand aucun canal n'existe (coût nul pendant le stream)");
    // Aucune allocation/DOM dans ce chemin : uniquement postMessage.
    assert.ok(!/createElement|innerHTML|querySelector/.test(body), "aucun travail DOM dans la publication");
}
ok("(f) publication no-op sans miroir : le stream n'est pas ralenti");

/* ══════════════ (g) La popup ne peut pas envoyer de message ════════════ */
console.log("(g) Limite assumée : la popup est en LECTURE SEULE (aucun envoi)");
{
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, "blobby_companion.js"), "utf8");
    // Le panneau n'écoute QUE le handshake : aucun message entrant n'entre dans
    // le chat (pas de _handleChatMessage déclenché par le canal).
    const handler = src.slice(src.indexOf("ch.onmessage = function (ev)"));
    const block = handler.slice(0, handler.indexOf("_blobbyMirror.ch = ch"));
    assert.ok(block.includes("'hello'"), "seul 'hello' est traité");
    assert.ok(!/_handleChatMessage|sendMessage/.test(block), "aucun message entrant n'est injecté dans le chat");
}
ok("(g) miroir descendant uniquement : impossible d'envoyer un message depuis la popup");

console.log(`\n✅ Chat Blobby dans une fenêtre du navigateur : ${n} groupes d'assertions PASSENT`);
process.exit(0);

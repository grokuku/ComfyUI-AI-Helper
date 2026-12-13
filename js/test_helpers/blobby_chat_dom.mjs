// ─────────────────────────────────────────────────────────────────────────
// Harnais PARTAGÉ des tests du chat Blobby (panneau + fenêtre déportée).
//
// Deux besaces :
//   1. `createPanel()`  — monte le PANNEAU dans un jsdom (globals posés, modale
//      mockée) et rend le conteneur `#blobby-chat-msgs` + la feuille injectée.
//   2. `createPopup()`  — monte la PAGE RÉELLE servie par le pack
//      (`BLOBBY_MIRROR_HTML`, lue dans aih/routes.py : source unique de vérité)
//      avec un `BroadcastChannel` de banc d'essai, et rend de quoi la piloter.
//
// Aucune duplication de l'implémentation : la popup testée est EXACTEMENT le
// script servi par la route, et les messages qu'elle reçoit sont produits par
// le panneau (publication réelle via le canal).
//
// ⚠ Piège mesuré : la JSDOM de la popup doit être créée avec
// `runScripts: "outside-only"` et pilotée par `pw.eval`, sinon le script
// s'exécute dans le realm Node (donc avec un AUTRE `document`).
// ─────────────────────────────────────────────────────────────────────────
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./jsdom_loader.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACK_ROOT = path.resolve(HERE, "..", "..");

/** Page de la fenêtre déportée telle que la sert la route du pack. */
export function popupDocument() {
    const src = fs.readFileSync(path.join(PACK_ROOT, "aih", "routes.py"), "utf8");
    return src.split('BLOBBY_MIRROR_HTML = """', 2)[1].split('"""', 1)[0];
}

/** Script embarqué de la page popup (le seul JS qu'elle exécute). */
export function popupScript(page = popupDocument()) {
    return page.split("<script>")[1].split("</script>")[0];
}

/** Trame de page de la popup : ses règles CSS propres (hors chat). */
export function popupFrameCss(page = popupDocument()) {
    return page.split("<style>")[1].split("</style>")[0];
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

/**
 * Monte le PANNEAU (blobby_companion.js) dans un jsdom.
 * @param {typeof import("jsdom").JSDOM} JSDOM classe jsdom.
 * @param {string} label nom affiché par le chargeur.
 */
export async function createPanel(JSDOM, label) {
    const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
        pretendToBeVisual: true,
        url: "http://localhost/",
    });
    const domWindow = dom.window;
    globalThis.window = domWindow;
    globalThis.document = domWindow.document;
    globalThis.localStorage = domWindow.localStorage;
    globalThis.getComputedStyle = domWindow.getComputedStyle.bind(domWindow);
    globalThis.HTMLElement = domWindow.HTMLElement;
    globalThis.Node = domWindow.Node;
    globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
    // MutationObserver est un global de FENÊTRE (absent de globalThis en Node) :
    // le code produit le résout défensivement, le banc le pose pour couvrir
    // aussi le chemin « observation de la barre de mode ».
    globalThis.MutationObserver = domWindow.MutationObserver;
    try { globalThis.navigator = domWindow.navigator; } catch { /* Node fournit déjà un navigator */ }
    domWindow.matchMedia = domWindow.matchMedia
        || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));

    localStorage.setItem("aih_locale", "fr");
    localStorage.setItem("AIH_config", JSON.stringify({ serverUrl: "http://aih.test", apiKey: "k", blobbyPreset: "3" }));

    globalThis.fetch = async () => jsonResponse({});
    domWindow.fetch = globalThis.fetch;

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
        const title = document.createElement("span");
        title.className = "aih-dialog-title";
        header.appendChild(title);
        const headerRight = document.createElement("div");
        headerRight.className = "aih-dialog-header-right";
        header.appendChild(headerRight);
        const body = document.createElement("div");
        body.className = "aih-dialog-body";
        if (opts.content) body.appendChild(opts.content);
        modal.appendChild(header);
        modal.appendChild(body);
        document.body.appendChild(modal);
        return { modal, el: modal, body, header, headerRight, close() { modal.remove(); } };
    }

    await import("../aih_i18n.js");
    const I18n = domWindow.AIH.I18n;
    I18n.setLocale("fr");
    await import("../blobby_companion.js");
    domWindow.aihOpenModalV2 = mockOpenModal;

    const Blobby = domWindow.Blobby;
    if (!Blobby) throw new Error(label + ": Blobby non exposé");
    Blobby._initMode();
    Blobby._openChatModal();
    const chat = document.getElementById("blobby-chat-msgs");
    if (!chat) throw new Error(label + ": #blobby-chat-msgs absent");
    const sheet = document.getElementById("blobby-chat-css");
    return {
        dom,
        win: domWindow,
        doc: domWindow.document,
        I18n,
        Blobby,
        chat,
        cssText: sheet ? sheet.textContent : "",
        /** Rouvre la fenêtre de chat (après fermeture) sur un DOM propre. */
        reopen() {
            Blobby._openChatModal();
            return document.getElementById("blobby-chat-msgs");
        },
    };
}

/**
 * Monte la PAGE de la fenêtre déportée (document réel de la route).
 * @returns {{win, doc, send, posted, reload}}
 *   - `send(msg)`  : simule un message du panneau (descendant) ;
 *   - `posted`     : messages émis par la popup (montants) ;
 *   - `reload()`   : recommence comme un rechargement (nouveau canal + hello).
 */
export function createPopup(JSDOM, options = {}) {
    const page = popupDocument();
    const dom = new JSDOM(page.replace(/<script>[\s\S]*?<\/script>/, ""), {
        url: "http://localhost/aih/blobby/mirror",
        pretendToBeVisual: true,
        runScripts: "outside-only",
    });
    const pw = dom.window;
    const channels = [];
    pw.BroadcastChannel = class {
        constructor(name) {
            this.name = name;
            this.onmessage = null;
            channels.push(this);
        }
        postMessage(msg) { (options.posted || []).push(msg); }
        close() {}
    };
    pw.eval(popupScript(page));
    if (channels.length !== 1) throw new Error("la popup doit ouvrir UN canal (BroadcastChannel)");
    const ch = channels[0];
    return {
        dom,
        win: pw,
        doc: pw.document,
        page,
        channel: ch,
        posted: options.posted || [],
        send: (msg) => ch.onmessage({ data: msg }),
    };
}

export { loadJsdomOrSkip };

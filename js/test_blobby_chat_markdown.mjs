// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — RENDU MARKDOWN PARTAGÉ (panneau + popup) et SÉCURITÉ.
//
// Demandes utilisateur :
//   * « il manque la mise en forme du texte (il me faut une interprétation du
//     markdown complète dans les DEUX modes d'affichage) » ;
//   * « dans le mode popup, tout est déplié par défaut ».
//
// Décision verrouillée ici : UNE SEULE implémentation. Le panneau rend le
// markdown ; la popup reçoit le HTML DÉJÀ RENDU par BroadcastChannel et
// n'embarque AUCUN parseur. Ce test le prouve de bout en bout :
//   (a) couverture : titres, gras, italique, `code`, bloc de code + langage,
//       listes à puces et numérotées, liens, citations, tableaux, séparateurs,
//       sauts de ligne ;
//   (b) SÉCURITÉ (le texte vient d'un LLM, donc potentiellement d'une page web
//       hostile via read_page) : `<img onerror>`, `<script>`, `[x](javascript:)`
//       ne produisent RIEN d'exécutable et les balises sont ÉCHAPPÉES ;
//   (c) PARITÉ panneau ↔ popup : même entrée ⇒ même HTML (comparaison stricte) ;
//   (d) popup : pastilles d'outils REPLIÉES par défaut (comme le panneau),
//       dépliables d'un clic, sans parseur ;
//   (e) pas de re-render markdown à chaque jeton (rafale bornée).
//
// CONTRÔLES NÉGATIFS (chacun DOIT faire rougir ce fichier) :
//   M7  popup dépliée par défaut (retirer foldChips) → (d) rouge ;
//   M8  markdown désactivé dans la popup (textContent au lieu du HTML reçu)
//       → (a)/(c) rouges ;
//   M9  échappement retiré (innerHTML du texte brut) → (b) rouge ;
//   M10 rendu markdown à chaque jeton (retirer la borne de cadence) → (e) rouge.
//
// Usage : node js/test_blobby_chat_markdown.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const JSDOM = await loadJsdomOrSkip("test_blobby_chat_markdown");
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

await import("./aih_i18n.js");
const I18n = domWindow.AIH.I18n;
I18n.setLocale("fr");
await import("./blobby_companion.js");
domWindow.aihOpenModalV2 = mockOpenModal;

const Blobby = domWindow.Blobby;
assert.ok(Blobby && typeof Blobby._addChatMessage === "function", "Blobby exposé");
Blobby._initMode();
Blobby._openChatModal();
const chat = document.getElementById("blobby-chat-msgs");
assert.ok(chat, "#blobby-chat-msgs présent");

/* ═══════════════ Outils : rendu panneau + page popup réellement servie ═══ */

/** Rend un message dans le PANNEAU et renvoie son nœud. */
function panelMsg(role, text) {
    chat.innerHTML = "";
    return Blobby._addChatMessage(chat, role, text, { toolDetail: { name: "t", args: "{}", result: "ok" } });
}

// Page de la popup telle que servie par le pack (source unique de vérité).
const here = path.dirname(fileURLToPath(import.meta.url));
const routesSrc = fs.readFileSync(path.join(here, "..", "aih", "routes.py"), "utf8");
const POPUP_DOC = routesSrc.split('BLOBBY_MIRROR_HTML = """', 2)[1].split('"""', 1)[0];
const POPUP_SCRIPT = POPUP_DOC.split("<script>")[1].split("</script>")[0];
assert.ok(POPUP_SCRIPT.length > 500, "script de la popup extrait");

/** Exécute RÉELLEMENT la page popup dans un jsdom et renvoie de quoi l'alimenter. */
function bootPopup() {
    // `runScripts: "outside-only"` : le script de la page est évalué DANS le
    // contexte de CE document (sinon `window.eval` s'exécute dans le realm Node
    // et `document` pointerait sur un autre document — piège mesuré).
    const pdom = new JSDOM(POPUP_DOC.replace(/<script>[\s\S]*?<\/script>/, ""), {
        url: "http://localhost/aih/blobby/mirror",
        pretendToBeVisual: true,
        runScripts: "outside-only",
    });
    const pw = pdom.window;
    const channels = [];
    pw.BroadcastChannel = class {
        constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
        postMessage() {}
        close() {}
    };
    pw.eval(POPUP_SCRIPT); // même code que celui servi par le pack
    assert.ok(channels.length === 1, "la popup ouvre un canal (BroadcastChannel)");
    return {
        win: pw,
        doc: pw.document,
        send: (msg) => channels[0].onmessage({ data: msg }),
    };
}

/* ════════ (a) Couverture markdown : le panneau rend les blocs attendus ═══ */
console.log("(a) Couverture markdown (panneau)");
{
    const cases = [
        ["# Titre 1", "<h1", "titre niveau 1"],
        ["## Titre 2", "<h2", "titre niveau 2"],
        ["### Titre 3", "<h3", "titre niveau 3"],
        ["**gras**", "<strong>", "gras"],
        ["*italique*", "<em>", "italique"],
        ["`code`", "<code", "code inline"],
        ["```python\nprint(1)\n```", 'class="language-python"', "bloc de code AVEC langage"],
        ["```\nbrut\n```", "<pre", "bloc de code sans langage"],
        ["- un\n- deux", "<ul", "liste à puces"],
        ["1. un\n2. deux", "<ol", "liste numérotée"],
        ['[lien](https://exemple.test/a)', 'href="https://exemple.test/a"', "lien"],
        ["> citation", "<blockquote", "citation"],
        ["| A | B |\n| --- | --- |\n| 1 | 2 |", "<table", "tableau"],
        ["avant\n\n---\n\naprès", "<hr", "séparateur"],
        ["ligne 1\nligne 2", "<br>", "saut de ligne"],
        ["~~barré~~", "<del>", "barré"],
    ];
    for (const [md, needle, label] of cases) {
        const el = panelMsg("blobby", md);
        assert.ok(el.innerHTML.indexOf(needle) >= 0,
            `${label} : « ${needle} » attendu dans ${el.innerHTML.slice(0, 160)}`);
    }
    // Le tableau porte ses en-têtes et ses cellules.
    const table = panelMsg("blobby", "| A | B |\n|:--|--:|\n| 1 | 2 |");
    assert.strictEqual(table.querySelectorAll("thead th").length, 2, "2 en-têtes de tableau");
    assert.strictEqual(table.querySelectorAll("tbody td").length, 2, "2 cellules de tableau");
    assert.strictEqual(table.querySelector("tbody td").textContent, "1", "contenu de cellule exact");
    // Le lien porte target/rel (sécurité de navigation).
    const link = panelMsg("blobby", "[lien](https://exemple.test/a)").querySelector("a");
    assert.strictEqual(link.getAttribute("target"), "_blank");
    assert.strictEqual(link.getAttribute("rel"), "noopener noreferrer");
    // Le code inline et le bloc ne sont pas interprétés.
    const code = panelMsg("blobby", "`**pas du gras**`");
    assert.ok(code.querySelector("code"), "code inline rendu");
    assert.strictEqual(code.querySelectorAll("strong").length, 0, "le contenu du code n'est pas interprété");
    const block = panelMsg("blobby", "```html\n<b>x</b>\n```");
    assert.strictEqual(block.querySelectorAll("b").length, 0, "HTML dans un bloc de code reste du texte");
    assert.ok(block.textContent.indexOf("<b>x</b>") >= 0, "balise affichée littéralement");
}
ok("(a) titres, emphase, code (inline + bloc + langage), listes, liens, citations, tableaux, séparateurs, sauts de ligne");

/* ════════ (b) SÉCURITÉ : aucun HTML du modèle n'est exécuté ni conservé ══ */
console.log("(b) Sécurité : XSS neutralisé (img onerror, javascript:, script)");
{
    const hostile = [
        '<img src=x onerror="alert(1)">',
        '<script>alert(2)</script>',
        '<svg onload="alert(3)"></svg>',
        '<a href="javascript:alert(4)">clic</a>',
    ];
    for (const payload of hostile) {
        const el = panelMsg("blobby", payload);
        assert.strictEqual(el.querySelectorAll("img, script, svg, iframe, object, embed").length, 0,
            `aucune balise active créée depuis ${payload}`);
        assert.strictEqual(el.querySelectorAll("[onerror], [onload], [onclick]").length, 0,
            "aucun attribut d'événement");
        // Les balises sont ÉCHAPPÉES (visibles littéralement), pas supprimées.
        assert.ok(el.textContent.indexOf("<") >= 0, `balise affichée littéralement : ${el.textContent}`);
    }
    // `<img …>` : le texte source est visible tel quel.
    const img = panelMsg("blobby", '<img src=x onerror="alert(1)">');
    assert.ok(img.textContent.indexOf('<img src=x onerror="alert(1)">') >= 0,
        "le HTML hostile est affiché littéralement (échappé, jamais interprété)");

    // Lien javascript: → AUCUNE ancre (le libellé reste du texte).
    const js = panelMsg("blobby", "[clic](javascript:alert(1))");
    assert.strictEqual(js.querySelectorAll("a").length, 0, "aucune ancre pour une URL javascript:");
    assert.strictEqual(js.querySelectorAll("a[href]").length, 0, "aucun href du tout");
    assert.ok(js.textContent.indexOf("clic") >= 0, "le libellé survit en texte");
    // Variantes refusées : data:, vbscript:, file:, URL relative, //hôte.
    for (const bad of ["data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "file:///etc/passwd", "/relatif", "//evil.test/x"]) {
        const el = panelMsg("blobby", `[x](${bad})`);
        assert.strictEqual(el.querySelectorAll("a").length, 0, `URL refusée : ${bad}`);
    }
    // Une balise fermante seule ne casse pas le rendu.
    const lone = panelMsg("blobby", "</div></p>texte");
    assert.strictEqual(lone.querySelectorAll("div div, p").length <= 1, true, "aucune structure parasite");
}
ok("(b) img onerror / script / svg onload / liens javascript: → rien d'exécutable, balises échappées");

/* ════════ (c) PARITÉ panneau ↔ popup : même entrée ⇒ même HTML ══════════ */
console.log("(c) Parité stricte : le HTML du panneau est rendu tel quel dans la popup");
const popup = bootPopup();
{
    const SAMPLE = [
        "# Titre",
        "",
        "Un **gras**, un *italique*, du `code`, un [lien](https://exemple.test/x).",
        "",
        "> une citation",
        "",
        "- puce 1",
        "- puce 2",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "```js",
        "const a = 1 < 2;",
        "```",
    ].join("\n");
    const panelEl = panelMsg("blobby", SAMPLE);
    const panelHtml = panelEl.innerHTML;
    popup.send({ type: "message", role: "blobby", text: SAMPLE, html: panelHtml });
    const popupMsg = popup.doc.querySelectorAll("#msgs .m.blobby");
    assert.strictEqual(popupMsg.length, 1, "un message rendu dans la popup");
    assert.strictEqual(popupMsg[0].innerHTML, panelHtml,
        "HTML IDENTIQUE au panneau (aucun second rendu, aucune divergence)");
    // Les éléments structurants sont bien LÀ dans la popup.
    for (const sel of ["h1", "strong", "em", "code", "pre", "blockquote", "ul", "table", "a"]) {
        assert.ok(popupMsg[0].querySelector(sel), `la popup rend ${sel}`);
    }
    // ... et le XSS reste neutralisé après transport.
    popup.send({ type: "message", role: "blobby", text: "x", html: panelMsg("blobby", '<img src=x onerror=alert(1)>[c](javascript:alert(1))').innerHTML });
    const hostileMsg = [...popup.doc.querySelectorAll("#msgs .m.blobby")].pop();
    assert.strictEqual(hostileMsg.querySelectorAll("img, script").length, 0, "aucune balise active dans la popup");
    assert.strictEqual(hostileMsg.querySelectorAll("a[href^='javascript']").length, 0, "aucun javascript: dans la popup");
    // Le repli texte (rôles sans HTML) reste du TEXTE.
    popup.send({ type: "message", role: "user", text: "<b>pas du gras</b>" });
    const userMsg = popup.doc.querySelectorAll("#msgs .m.user");
    assert.strictEqual(userMsg.length, 1, "message utilisateur rendu");
    assert.strictEqual(userMsg[0].querySelectorAll("b").length, 0, "le texte utilisateur n'est jamais interprété");
    assert.strictEqual(userMsg[0].textContent, "<b>pas du gras</b>", "affiché littéralement");
}
ok("(c) parité stricte panneau ↔ popup sur la même entrée (et XSS neutralisé après transport)");

/* ════════ (d) Popup : pastilles REPLIÉES par défaut, dépliables au clic ══ */
console.log("(d) Popup : pastilles repliées par défaut (comme le panneau)");
{
    // On passe par les DEUX chemins RÉELS du panneau : publication en direct
    // (`message`) et instantané (`snapshot`, après handshake `hello`).
    const captured = [];
    let stubCh = null;
    const realBC = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = class {
        constructor() { this.onmessage = null; stubCh = this; }
        postMessage(msg) { captured.push(msg); }
        close() {}
    };
    domWindow.open = () => ({ focus() {}, closed: false });
    document.getElementById("blobby-chat-mirror").click(); // ouvre le miroir → crée le canal
    globalThis.BroadcastChannel = realBC;
    assert.ok(stubCh, "le panneau a créé le canal miroir");

    // 1) Direct : une pastille est publiée à sa création (aucun détail encore).
    chat.innerHTML = "";
    const chip = Blobby._addChatMessage(chat, "action", "list_nodes",
        { toolDetail: { name: "list_nodes", args: '{"a":1}', result: "ok" } });
    const liveMsg = captured.filter((m) => m && m.type === "message" && m.role === "action").pop();
    assert.ok(liveMsg && liveMsg.html, "le panneau publie le HTML de la pastille");
    assert.strictEqual(liveMsg.html.indexOf('data-expanded="1"'), -1,
        "le HTML publié ne porte JAMAIS l'état déplié");
    popup.doc.getElementById("msgs").innerHTML = "";
    popup.send(liveMsg);
    let m = popup.doc.querySelector("#msgs .blobby-msg[data-role='action']");
    assert.ok(m, "pastille rendue dans la popup");
    assert.strictEqual(m.getAttribute("data-expanded"), null, "REPLIÉE par défaut dans la popup");
    assert.strictEqual(m.getAttribute("aria-expanded"), "false", "aria-expanded=false");
    const label = m.querySelector(".blobby-action-label");
    assert.strictEqual(label.style.display, "none", "libellé masqué tant que replié");
    m.dispatchEvent(new popup.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(m.getAttribute("data-expanded"), "1", "un clic DÉPLIE dans la popup");
    assert.strictEqual(label.style.display, "", "libellé visible");
    m.dispatchEvent(new popup.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(m.getAttribute("data-expanded"), null, "un second clic REPLIE");
    assert.strictEqual(label.style.display, "none", "libellé de nouveau masqué");

    // 2) Instantané : pastille DÉPLIÉE dans le panneau → doit arriver REPLIÉE
    //    dans la popup (le défaut rapporté : « tout est déplié dans la popup »)
    //    et rester dépliable (le détail est transmis).
    chip.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true })); // dépliée au panneau
    assert.strictEqual(chip.getAttribute("data-expanded"), "1", "pastille dépliée dans le panneau");
    assert.ok(chip.querySelector(".blobby-action-detail"), "détail construit au panneau");
    captured.length = 0;
    stubCh.onmessage({ data: { type: "hello" } }); // handshake réel de la popup
    const snap = captured.filter((x) => x && x.type === "snapshot").pop();
    assert.ok(snap, "instantané publié après hello");
    const snapItem = (snap.items || []).filter((it) => it.role === "action").pop();
    assert.ok(snapItem && snapItem.html, "l'instantané transporte le HTML de la pastille");
    assert.strictEqual(snapItem.html.indexOf('data-expanded="1"'), -1,
        "le HTML de l'instantané ne porte pas l'état déplié du panneau");

    popup.doc.getElementById("msgs").innerHTML = "";
    popup.send({ type: "snapshot", items: [snapItem] });
    const snapChip = popup.doc.querySelector("#msgs .blobby-msg[data-role='action']");
    assert.ok(snapChip, "pastille de l'instantané rendue");
    assert.strictEqual(snapChip.getAttribute("data-expanded"), null, "instantané : REPLIÉE aussi");
    const snapDetail = snapChip.querySelector(".blobby-action-detail");
    assert.ok(snapDetail, "le détail accompagne la pastille");
    assert.strictEqual(snapDetail.style.display, "none", "détail masqué (replié)");
    snapChip.dispatchEvent(new popup.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(snapChip.getAttribute("data-expanded"), "1", "dépliable d'un clic");
    assert.strictEqual(snapDetail.style.display, "", "détail visible après le clic");
    assert.ok(snapDetail.textContent.indexOf("ok") >= 0, "contenu du détail transmis");
}
ok("(d) popup : replié par défaut (message ET instantané), bascule au clic, aucun parseur");

/* ════════ (e) Pas de re-render markdown à chaque jeton (rafale bornée) ══ */
console.log("(e) Rendu de flux borné : une rafale de jetons ne fait pas une rafale de rendus");
{
    assert.strictEqual(typeof Blobby._makeStreamRendererForTest, "function", "accès de test au rendu de flux");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const render = Blobby._makeStreamRendererForTest(host);
    // Compte les mutations effectives du DOM : un rendu markdown = un
    // remplacement du contenu de la bulle (plusieurs enregistrements).
    let records = 0;
    const obs = new domWindow.MutationObserver((recs) => { records += recs.length; });
    obs.observe(host, { childList: true, subtree: true, characterData: true });
    const TOKENS = 80;
    for (let i = 0; i < TOKENS; i++) render("- jeton " + i + "\n");
    // Les MutationObserver sont livrés en microtâche : on laisse la file se
    // vider AVANT de compter (sinon la mesure serait toujours zéro).
    await new Promise((r) => setTimeout(r, 0));
    const burst = records + obs.takeRecords().length;
    assert.ok(burst <= 4,
        `${TOKENS} jetons d'affilée ⇒ rendus BORNÉS (mutations vues : ${burst})`);
    // ... et le tampon complet est bien rendu au plus tard juste après.
    await new Promise((r) => setTimeout(r, 200));
    obs.disconnect();
    const bubble = host.querySelector(".blobby-msg-streaming");
    assert.ok(bubble, "bulle de flux présente");
    assert.ok((bubble.querySelectorAll("li").length) >= TOKENS - 1,
        `le rendu différé contient tous les jetons (vu ${bubble.querySelectorAll("li").length}/${TOKENS})`);
    render(null);
    assert.strictEqual(host.querySelector(".blobby-msg-streaming"), null, "fin de flux : bulle retirée");
    host.remove();
    // Invariant statique : la cadence est bien bornée, pas un rendu par jeton.
    const src = fs.readFileSync(path.join(here, "blobby_companion.js"), "utf8");
    assert.ok(/BL_STREAM_RENDER_MIN_MS\s*=\s*\d+/.test(src), "constante de cadence présente");
    assert.ok(/pending\s*=\s*setTimeout/.test(src), "rendu différé coalescé (un seul timer)");
    assert.ok(!/buf \+= piece;\s*\n\s*el\.innerHTML = _blobbyMarkdownToHtml\(buf\);/.test(src),
        "plus de rendu markdown synchrone à chaque jeton");
}
ok("(e) rendu markdown borné pendant le flux (aucun re-render par jeton)");

console.log(`\n✅ Chat Blobby — markdown partagé, sécurité et popup : ${n} groupes d'assertions PASSENT`);
process.exit(0);

// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — PASTILLES D'OUTILS REPLIÉES PAR DÉFAUT, DÉPLIÉES AU DOUBLE-CLIC.
//
// Demande utilisateur : « j'aimerais que les appels d'outils en vert soient
// minimisés (juste les petits carrés verts) et qu'ils ne s'affichent en grand
// que si je double click dessus (le double click déplie et replie) ».
//
// Contrat verrouillé ici :
//   (a) DÉFAUT REPLIÉ : le carré ⚡ seul est visible ; le libellé (commande) et
//       le détail (arguments + résultat) sont MASQUÉS par CSS, mais présents
//       dans le DOM (aucun re-render, aucun contenu perdu) ;
//   (b) DOUBLE-CLIC déplie (arguments + résultat visibles), re-DOUBLE-CLIC
//       replie : c'est une BASCULE, pas un one-shot ;
//   (c) `aria-expanded` suit l'état, `role="button"`, `tabindex="0"` ;
//   (d) CLAVIER : Entrée et Espace basculent (accessibilité sans souris) ;
//   (c bis) SIMPLE CLIC = bascule (demande utilisateur : « fais-le avec un
//       simple clic, ça sera plus simple ») — y compris quand le clic tombe sur
//       un ENFANT de la pastille, ce qui est TOUJOURS le cas en usage réel
//       (replié, seul le span d'icône est visible : la garde `ev.target !==
//       chip` de la version précédente sortait donc sans rien basculer — c'était
//       la cause du « le dépliage ne marche pas »). Le clic sur le bouton
//       « Annuler » imbriqué, lui, ne bascule PAS ;
//   (f) l'état de pliage SURVIT à l'arrivée d'un nouvel appel d'outil (pas de
//       re-render global, pas de perte d'état) ;
//   (g) le contenu déplié reste `renderToolContent` (plafonné à 8000) et passe
//       par textContent : une sortie d'outil hostile reste du TEXTE (M10) ;
//   (h) le libellé n'est pas ré-injecté en HTML au dépliage (aucune balise
//       créée depuis la sortie du modèle) ;
//   (i) le rendu de flux (bulle temporaire) ignore les pastilles : aucune
//       hauteur de ligne parasite (padding/interligne compacts appliqués).
//
// CONTRÔLES NÉGATIFS : voir /projects/.aih_tmp/blobby_chat_lots/mutate.py
// (M2 déplié par défaut, M3 simple-clic, M4 bascule cassée, M5 aria figé,
// M9 état perdu au stream) — chaque mutant fait ROUGIR ce fichier.
//
// Usage : node js/test_blobby_tool_chips_collapse.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const JSDOM = await loadJsdomOrSkip("test_blobby_tool_chips_collapse");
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

// Modale AIH v2 factice (DOM réel, même patron que les tests existants)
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
assert.ok(Blobby && typeof Blobby._addChatMessage === "function", "Blobby exposé avec _addChatMessage");
Blobby._initMode();
Blobby._openChatModal();

const chat = document.getElementById("blobby-chat-msgs");
assert.ok(chat, "#blobby-chat-msgs présent");
const cssText = document.getElementById("blobby-chat-css")?.textContent || "";
assert.ok(cssText.includes(".blobby-action-row"), "CSS du chat injectée");

const chips = (root) => [...root.querySelectorAll('.blobby-msg[data-role="action"]')];
/** Visible au sens CSS (règles du chat appliquées à la main : jsdom ne calcule pas). */
function labelHidden(css, expanded) {
    return expanded ? false : /:not\(\[data-expanded="1"\]\)\s*>\s*\.blobby-action-label/.test(css);
}

const TOOL_DETAIL = {
    name: "get_node_by_id",
    args: '{"id": 3}',
    result: '{"type": "KSampler", "widgets": {"seed": 42}}',
};

function addToolChip(label = "get_node_by_id", detail = TOOL_DETAIL, opts = {}) {
    return Blobby._addChatMessage(chat, "action", label,
        Object.assign({ toolDetail: detail }, opts));
}

/* ══════════════ (a) DÉFAUT REPLIÉ : seul le carré ⚡ est visible ═════════ */
console.log("(a) Par défaut : pastille repliée, seul le carré ⚡ visible");
chat.innerHTML = "";
{
    const chip = addToolChip();
    assert.ok(chip && chip.dataset.role === "action", "la puce est créée et retournée");
    assert.ok(!chip.hasAttribute("data-expanded"), "AUCUN attribut data-expanded au départ (replié)");
    assert.strictEqual(chip.getAttribute("aria-expanded"), "false", "aria-expanded=false au départ");
    assert.strictEqual(chip.getAttribute("role"), "button", "role=button (cliquable au clavier)");
    assert.strictEqual(chip.getAttribute("tabindex"), "0", "focusable au clavier");
    // Le libellé et le détail sont DANS le DOM mais masqués par CSS.
    const labelEl = chip.querySelector(".blobby-action-label");
    const iconEl = chip.querySelector(".blobby-action-icon");
    assert.ok(iconEl, "l'icône du carré vit dans son propre span");
    assert.strictEqual(iconEl.textContent, "", "span d'icône VIDE : le glyphe vient du CSS (textContent de la puce inchangé)");
    assert.ok(/\.blobby-action-icon::before\s*\{[^}]*content:\s*"⚡"/.test(cssText), "règle CSS : le carré affiche ⚡");
    assert.ok(labelEl && labelEl.textContent.trim() === "⚡ get_node_by_id", "libellé présent (masqué quand replié)");
    assert.strictEqual(chip.getAttribute("aria-label"), "⚡ get_node_by_id", "nom accessible même replié (libellé en display:none)");
    assert.strictEqual(chip.querySelector(".blobby-action-detail"), null,
        "aucun détail construit tant que la pastille est repliée (coût nul pendant le stream)");
    assert.ok(labelHidden(cssText, false), 'règle CSS : :not([data-expanded="1"]) > .blobby-action-label { display: none }');
    assert.ok(/padding:\s*3px 6px/.test(chip.getAttribute("style") || ""), "padding compact (aucune hauteur de ligne parasite)");
    assert.strictEqual(chip.style.lineHeight, "1", "interligne 1 quand replié");
    assert.strictEqual(chip.textContent, "⚡ get_node_by_id", "textContent inchangé (contrat des tests de regroupement)");
}
ok("(a) replié par défaut : carré ⚡ seul, libellé/détail masqués mais conservés");

/* ══════════════ (b) DOUBLE-CLIC : déplie puis replie (BASCULE) ══════════ */
console.log("(b) Double-clic : déplie (arguments + résultat), re-double-clic replie");
chat.innerHTML = "";
let chip;
{
    chip = addToolChip();
    chip.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    assert.strictEqual(chip.getAttribute("data-expanded"), "1", "premier double-clic → déplié");
    assert.strictEqual(chip.getAttribute("aria-expanded"), "true", "aria-expanded=true");
    const detail = chip.querySelector(".blobby-action-detail");
    assert.ok(detail, "détail construit au premier dépliage");
    assert.ok(detail.textContent.includes("Arguments"), "les ARGUMENTS sont affichés");
    assert.ok(detail.textContent.includes('{"id": 3}'), "arguments exacts");
    assert.ok(detail.textContent.includes("Résultat"), "le RÉSULTAT est affiché");
    assert.ok(detail.textContent.includes("KSampler"), "résultat exact (renderToolContent)");
    assert.strictEqual(chip.style.lineHeight, "1.4", "interligne normal quand déplié");

    chip.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    assert.ok(!chip.hasAttribute("data-expanded"), "re-double-clic → REPLIÉ (bascule, pas un one-shot)");
    assert.strictEqual(chip.getAttribute("aria-expanded"), "false", "aria-expanded repasse à false");
    assert.ok(chip.querySelector(".blobby-action-detail"), "le détail reste en mémoire (pas reconstruit)");

    chip.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    assert.strictEqual(chip.getAttribute("data-expanded"), "1", "3ᵉ double-clic → déplié de nouveau");
    // Le détail n'est construit qu'UNE fois : même nœud DOM.
    assert.strictEqual(chip.querySelectorAll(".blobby-action-detail").length, 1, "un seul bloc de détail (pas de duplication)");
}
ok("(b) double-clic = bascule déplier/replier, détail construit une seule fois");

/* ══════════════ (c) SIMPLE CLIC : bascule déplier / replier ═════════════ */
console.log("(c) Simple clic : déplie puis replie (bascule)");
chat.innerHTML = "";
{
    const c = addToolChip();
    const click = () => c.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    click();
    assert.strictEqual(c.getAttribute("data-expanded"), "1", "un simple clic DÉPLIE");
    assert.strictEqual(c.getAttribute("aria-expanded"), "true", "aria-expanded=true");
    assert.ok(c.querySelector(".blobby-action-detail"), "le détail est construit au premier dépliage");
    click();
    assert.ok(!c.hasAttribute("data-expanded"), "un second simple clic REPLIE (bascule)");
    assert.strictEqual(c.getAttribute("aria-expanded"), "false", "aria-expanded=false");
    click();
    assert.strictEqual(c.getAttribute("data-expanded"), "1", "3ᵉ clic : déplié de nouveau");
    assert.strictEqual(c.querySelectorAll(".blobby-action-detail").length, 1,
        "le détail n'est construit qu'une fois (aucun re-rendu)");
}
ok("(c) simple clic = bascule déplier/replier, détail construit une seule fois");

/* ══════════ (c bis) Cible RÉELLE du clic : un ENFANT de la pastille ═════ */
console.log("(c bis) Clic sur un enfant (icône / libellé / détail) et sur Annuler");
chat.innerHTML = "";
{
    // Replié, la pastille n'affiche QUE le span d'icône : c'est lui que la
    // souris touche. La bascule doit fonctionner depuis cet enfant.
    const c = addToolChip();
    const icon = c.querySelector(".blobby-action-icon");
    assert.ok(icon, "le span d'icône existe");
    icon.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.strictEqual(c.getAttribute("data-expanded"), "1",
        "clic sur le carré (cible RÉELLE en usage) → déplié");
    const label = c.querySelector(".blobby-action-label");
    label.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.ok(!c.hasAttribute("data-expanded"), "clic sur le libellé → replié");
    const detail = c.querySelector(".blobby-action-detail");
    detail.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.strictEqual(c.getAttribute("data-expanded"), "1", "clic sur le détail → déplié");

    // Bouton « Annuler » imbriqué : son clic ne doit PAS basculer la pastille.
    const undo = document.createElement("button");
    undo.setAttribute("data-undo-btn", "1");
    c.appendChild(undo);
    const before = c.getAttribute("data-expanded");
    undo.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.strictEqual(c.getAttribute("data-expanded"), before,
        "le clic sur le bouton Annuler ne plie/déplie PAS la pastille");

    // Un VRAI double-clic = deux `click` puis un `dblclick` : la pastille doit
    // revenir à son état initial (le dblclick ne re-bascule pas une 3ᵉ fois).
    chat.innerHTML = "";
    const d = addToolChip();
    d.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true }));
    d.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true }));
    d.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    assert.ok(!d.hasAttribute("data-expanded"),
        "double-clic réel (2 clics + dblclick) → état initial conservé");

    // L'infobulle annonce le SIMPLE clic (plus le double-clic).
    assert.ok(/Clic/.test(d.title), `infobulle à jour : ${d.title}`);
    assert.ok(!/Double-clic/i.test(d.title), "plus de mention de double-clic");
}
ok("(c bis) cible réelle du clic gérée, Annuler isolé, double-clic neutre, infobulle à jour");

/* ══════════════ (d) CLAVIER : Entrée et Espace ══════════════════════════ */
console.log("(d) Clavier : Entrée puis Espace basculent (accessibilité sans souris)");
chat.innerHTML = "";
{
    const c = addToolChip();
    const key = (k) => c.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    key("Enter");
    assert.strictEqual(c.getAttribute("data-expanded"), "1", "Entrée déplie");
    assert.strictEqual(c.getAttribute("aria-expanded"), "true");
    key("Enter");
    assert.ok(!c.hasAttribute("data-expanded"), "Entrée replie");
    key(" ");
    assert.strictEqual(c.getAttribute("data-expanded"), "1", "Espace déplie");
    key(" ");
    assert.ok(!c.hasAttribute("data-expanded"), "Espace replie");
    // Une autre touche ne fait rien.
    key("a");
    assert.ok(!c.hasAttribute("data-expanded"), "une touche quelconque ne déplie pas");
    // Le clavier du bouton « Annuler » imbriqué n'est pas détourné.
    const undo = document.createElement("button");
    undo.setAttribute("data-undo-btn", "1");
    undo.setAttribute("data-undo-id", "u1");
    c.appendChild(undo);
    undo.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    assert.ok(!c.hasAttribute("data-expanded"), "Entrée sur le bouton Annuler ne plie/déplie pas la pastille");
}
ok("(d) Entrée / Espace = bascule ; le bouton Annuler garde son propre clavier");

/* ══════════════ (e) L'état SURVIT à un nouvel appel d'outil (M9) ════════ */
console.log("(e) L'état de pliage survit à l'arrivée d'un nouvel appel d'outil");
chat.innerHTML = "";
{
    const first = addToolChip("list_nodes", { name: "list_nodes", args: "{}", result: '["KSampler"]' });
    first.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    assert.strictEqual(first.getAttribute("data-expanded"), "1", "1ʳᵉ pastille dépliée");
    // Un DEUXIÈME appel arrive (autre libellé → autre puce) : rien n'est re-rendu.
    const second = addToolChip("get_object_info", { name: "get_object_info", args: '{"class":"KSampler"}', result: "{}" });
    assert.strictEqual(first.getAttribute("data-expanded"), "1", "la 1ʳᵉ pastille reste DÉPLIÉE");
    assert.strictEqual(first.isConnected, true, "elle n'a pas été recréée (même nœud)");
    assert.ok(!second.hasAttribute("data-expanded"), "la nouvelle pastille démarre REPLIÉE");
    // Replier la seconde ne touche pas la première.
    second.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    second.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    assert.strictEqual(first.getAttribute("data-expanded"), "1", "état indépendant par pastille");
    // Une ligne de texte (bulle de flux ou message) n'affecte aucun pliage.
    Blobby._addChatMessage(chat, "blobby", "une réponse");
    assert.strictEqual(first.getAttribute("data-expanded"), "1", "un message intercalé ne replie rien");
}
ok("(e) état conservé par pastille : aucun re-render global, rien ne se replie tout seul");

/* ══════════════ (f) Résultat hostile : TEXTE, jamais du HTML (M10) ══════ */
console.log("(f) Une sortie d'outil hostile reste du TEXTE au dépliage (aucune injection)");
chat.innerHTML = "";
{
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const c = addToolChip("read_page", { name: "read_page", args: '{"url":"http://x"}', result: hostile });
    Blobby._toggleActionChipForTest ? Blobby._toggleActionChipForTest(c) : c.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    const detail = c.querySelector(".blobby-action-detail");
    assert.ok(detail, "détail présent");
    assert.strictEqual(detail.querySelectorAll("img, script").length, 0, "AUCUNE balise créée depuis la sortie du modèle");
    assert.ok(detail.textContent.includes("<img src=x"), "le HTML est affiché littéralement");
    // Le libellé de la commande n'est pas non plus ré-injecté en HTML.
    assert.strictEqual(c.querySelectorAll("script").length, 0, "libellé non ré-injecté en HTML");
}
ok("(f) sortie hostile rendue en textContent : aucune balise, aucun script");

/* ══════════════ (g) Repli par défaut aussi pour l'HISTORIQUE restauré ══ */
console.log("(g) Pastilles restaurées depuis l'historique : repliées, et le disent");
chat.innerHTML = "";
{
    const cfg = JSON.parse(localStorage.getItem("AIH_config"));
    cfg.blobbyData = Object.assign(cfg.blobbyData || {}, {
        chatHistory: [{ role: "action", text: "list_nodes" }, { role: "blobby", text: "<p>ok</p>" }],
    });
    localStorage.setItem("AIH_config", JSON.stringify(cfg));
    document.querySelector(".blobby-chat-modal")?.remove();
    Blobby._openChatModal();
    const chat2 = document.getElementById("blobby-chat-msgs");
    const restored = chips(chat2)[0];
    assert.ok(restored, "pastille restaurée");
    assert.ok(!restored.hasAttribute("data-expanded"), "repliée au rechargement (défaut)");
    restored.dispatchEvent(new domWindow.MouseEvent("dblclick", { bubbles: true }));
    const detail = restored.querySelector(".blobby-action-detail");
    assert.ok(detail && /historique restauré/i.test(detail.textContent),
        "détail indisponible ANNONCÉ clairement (jamais un bloc vide trompeur)");
}
ok("(g) historique : replié par défaut, détail absent annoncé explicitement");

console.log(`\n✅ Pastilles d'outils repliées / dépliées : ${n} groupes d'assertions PASSENT`);
process.exit(0);

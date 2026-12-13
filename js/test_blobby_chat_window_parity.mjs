// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — PARITÉ DE RENDU panneau ↔ fenêtre déportée (HTML **et** CSS).
//
// Demandes utilisateur verrouillées ici :
//   « je veux exactement la même chose dans comfy et dans la fenêtre déportée »
//   « dans la fenêtre déportée les outils ne sont pas affichés correctement »
//   « pour les outils avoir un résumé en 2 ou 3 mots »
//
// Ce que ce test PROUVE (et pas seulement « ça a l'air pareil ») :
//   (a) FEUILLE UNIQUE : la popup n'a aucune règle `.blobby-*` propre ; elle
//       injecte le texte EXACT de la feuille du panneau ;
//   (b) CSS EFFECTIF : les blocs de règles applicables aux pastilles et aux
//       rangées sont IDENTIQUES dans les deux documents (comparaison texte par
//       texte), et ils imposent l'alignement À GAUCHE, le wrap, l'espacement,
//       la largeur bornée et les états replié/déplié ;
//   (c) MARKUP IDENTIQUE : pour la même entrée, le nœud produit dans la popup
//       est le même (classes, data-role, style en ligne, data-short) et la
//       rangée `.blobby-action-row` est reproduite (aucune règle recopiée) ;
//   (d) ÉTATS IDENTIQUES : replié par défaut des deux côtés, bascule par le
//       seul attribut `data-expanded` rendu par la feuille partagée ;
//   (e) la popup ENVOIE par sa VRAIE interface (champ + Entrée, bouton) ;
//   (f) après un nouvel instantané la saisie reste fonctionnelle (la délégation
//       est portée par le CONTENEUR, pas par le champ remplacé).
//
// Usage : node js/test_blobby_chat_window_parity.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { createPanel, createPopup, loadJsdomOrSkip, popupFrameCss } from "./test_helpers/blobby_chat_dom.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** Blocs de règles dont le SÉLECTEUR contient `needle` (CSS effectif comparable). */
function rulesFor(css, needle) {
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(css))) {
        if (m[1].includes(needle)) out.push(m[1].trim().replace(/\s+/g, " ") + " {" + m[2].trim().replace(/\s+/g, " ") + "}");
    }
    return out;
}

const JSDOM = await loadJsdomOrSkip("test_blobby_chat_window_parity");
const panel = await createPanel(JSDOM, "test_blobby_chat_window_parity");
const { Blobby, chat, doc } = panel;
const panelCss = doc.getElementById("blobby-chat-css").textContent;

// ── Canal du PANNEAU (un seul, réutilisé par toutes les sections) ────────
const downlink = [];          // ce que le panneau publie vers la popup
const realBC = globalThis.BroadcastChannel;
let panelChannel = null;
globalThis.BroadcastChannel = class {
    constructor() { this.onmessage = null; panelChannel = this; }
    postMessage(msg) { downlink.push(msg); }
    close() {}
};
panel.win.open = () => ({ focus() {}, closed: false });
doc.getElementById("blobby-chat-mirror").click();
globalThis.BroadcastChannel = realBC;
assert.ok(panelChannel, "le panneau a créé le canal de la fenêtre déportée");

/** Instantané réel produit par le panneau. */
async function realSnapshot() {
    downlink.length = 0;
    panelChannel.onmessage({ data: { type: "hello" } });
    await tick();
    const snap = downlink.filter((m) => m && m.type === "snapshot").pop();
    assert.ok(snap, "instantané produit par le panneau");
    return snap;
}

/* ════════════ (a) FEUILLE UNIQUE : aucun CSS de chat dans la page ═══════ */
console.log("(a) Feuille de style unique partagée par les deux fenêtres");
const popup = createPopup(JSDOM);
let snapshot = null;
{
    const frame = popupFrameCss(popup.page);
    assert.ok(frame.length > 100, "la page a bien une trame");
    assert.strictEqual(/\.blobby-/.test(frame), false, "aucune règle `.blobby-*` dans la trame de la page popup");
    assert.strictEqual(popup.doc.getElementById("blobby-chat-css"), null,
        "pas de feuille de chat avant la connexion (elle vient du panneau)");
    Blobby._addChatMessage(chat, "blobby", "parité **de rendu**");
    Blobby._addChatMessage(chat, "action", "read_page", { toolDetail: { name: "read_page", args: '{"url":"https://x"}', result: "ok" } });
    snapshot = await realSnapshot();
    popup.send(snapshot);
    const popupSheet = popup.doc.getElementById("blobby-chat-css");
    assert.ok(popupSheet, "la popup a injecté la feuille reçue");
    assert.strictEqual(popupSheet.textContent, panelCss, "texte de feuille STRICTEMENT identique au panneau");
    assert.strictEqual(popupSheet.id, doc.getElementById("blobby-chat-css").id,
        "même identifiant de feuille dans les deux documents");
    const sheets = [...popup.doc.querySelectorAll("style")].filter((s) => /\.blobby-/.test(s.textContent || ""));
    assert.strictEqual(sheets.length, 1, "une seule feuille définit des règles de chat (pas de CSS séparé)");
}
ok("(a) feuille unique : la popup reçoit le texte exact de la feuille du panneau");

/* ════════════ (b) CSS EFFECTIF : mêmes règles, alignées à GAUCHE ════════ */
console.log("(b) CSS effectif des pastilles et des rangées : identique et aligné à gauche");
{
    const popupCss = popup.doc.getElementById("blobby-chat-css").textContent;
    for (const needle of [".blobby-action-row", '[data-role="action"]', ".blobby-action-label", ".blobby-action-detail"]) {
        assert.deepStrictEqual(rulesFor(popupCss, needle), rulesFor(panelCss, needle),
            `règles applicables identiques pour ${needle}`);
        assert.ok(rulesFor(panelCss, needle).length >= 1, `règle réellement présente pour ${needle}`);
    }
    const rowRule = (panelCss.match(/\.blobby-action-row\s*\{([^}]*)\}/) || [])[1] || "";
    assert.ok(/justify-content:\s*flex-start/.test(rowRule), "la rangée démarre à GAUCHE (justify-content: flex-start)");
    assert.strictEqual(/justify-content:\s*center/.test(panelCss), false, "aucune règle ne centre les pastilles");
    assert.ok(/display:\s*flex/.test(rowRule), "rangée en flux flex");
    assert.ok(/flex-wrap:\s*wrap/.test(rowRule), "retour à la ligne automatique");
    assert.ok(/gap:\s*6px/.test(rowRule), "espacement des pastilles");
    assert.ok(/max-width:\s*100%/.test(rowRule), "largeur bornée à la zone de conversation");
    const chipRule = (panelCss.match(/\.blobby-action-row\s*>\s*\.blobby-msg\[data-role="action"\]\s*\{([^}]*)\}/) || [])[1] || "";
    assert.ok(/min-width:\s*0/.test(chipRule), "une pastille peut se rétrécir (pas de débordement)");
    assert.ok(/max-width:\s*100%/.test(chipRule), "largeur bornée par pastille");
    assert.ok(/\[data-expanded="1"\][^{]*\{[^}]*padding:\s*6px 10px/.test(panelCss), "état déplié décrit par la feuille");
    assert.ok(/\.blobby-msg\[data-role="action"\]\s*\{[^}]*padding:\s*3px 6px/.test(panelCss), "état replié (compact) décrit par la feuille");
    assert.ok(/\[data-role="action"\]:not\(\[data-expanded="1"\]\)\s*>\s*\.blobby-action-label[^{]*\{[^}]*display:\s*none/.test(panelCss),
        "le libellé technique est masqué tant que la pastille est repliée");
    assert.ok(/\[data-role="action"\]\[data-short\]:not\(\[data-expanded="1"\]\)::after\s*\{[^}]*content:\s*attr\(data-short\)/.test(panelCss),
        "le RÉSUMÉ COURT est rendu REPLIÉ (aucun nœud ajouté, textContent préservé)");
}
ok("(b) CSS effectif identique : gauche, wrap, taille, espacement, états replié/déplié");

/* ════════════ (c) MARKUP IDENTIQUE : publication réelle du panneau ══════ */
console.log("(c) Même entrée ⇒ même nœud (classes, styles en ligne, rangée)");
{
    chat.innerHTML = "";
    downlink.length = 0;
    const panelChip = Blobby._addChatMessage(chat, "action", "validate_model_stack",
        { toolDetail: { name: "validate_model_stack", args: "{}", result: "ok" } });
    const panelRow = panelChip.parentNode;
    assert.ok(panelRow.classList.contains("blobby-action-row"), "le panneau range la pastille dans une rangée");
    // On utilise le message RÉELLEMENT publié (aucune reconstruction dans le test).
    const liveMsg = downlink.filter((m) => m && m.type === "message" && m.role === "action").pop();
    assert.ok(liveMsg && liveMsg.html, "le panneau publie la pastille");
    popup.doc.getElementById("msgs").innerHTML = "";
    popup.send(liveMsg);
    const popupRow = popup.doc.querySelector("#msgs .blobby-action-row");
    assert.ok(popupRow, "même rangée `.blobby-action-row` dans la popup (aucune règle de regroupement recopiée)");
    const popupChip = popupRow.querySelector('.blobby-msg[data-role="action"]');
    assert.ok(popupChip, "pastille présente");
    assert.deepStrictEqual([...popupChip.classList], [...panelChip.classList], "mêmes classes");
    assert.strictEqual(popupChip.getAttribute("data-role"), "action", "même data-role");
    assert.strictEqual(popupChip.getAttribute("style"), panelChip.getAttribute("style"),
        "mêmes styles en ligne (bulle, largeur, alignement)");
    assert.strictEqual(popupChip.dataset.short, panelChip.dataset.short, "même résumé court (data-short)");
    assert.strictEqual(popupChip.title, panelChip.title, "même infobulle (identifiant technique)");
    // Détail : construit par le panneau sur la copie (même contenu).
    assert.ok(popupChip.querySelector(".blobby-action-detail"), "détail présent dans la copie (masqué par la feuille)");
    // 2ᵉ puce DIFFÉRENTE : elle rejoint la MÊME rangée des deux côtés.
    const second = Blobby._addChatMessage(chat, "action", "describe_workflow",
        { toolDetail: { name: "describe_workflow", args: "{}", result: "ok" } });
    assert.strictEqual(second.parentNode, panelRow, "le panneau ajoute la 2ᵉ puce à la MÊME rangée");
    const liveSecond = downlink.filter((m) => m && m.type === "message" && m.role === "action").pop();
    assert.strictEqual(liveSecond.append, "chip", "le panneau dit qu'elle rejoint la rangée courante");
    popup.send(liveSecond);
    assert.strictEqual(popupRow.querySelectorAll('.blobby-msg[data-role="action"]').length, 2,
        "la popup place la 2ᵉ puce dans la MÊME rangée");
    assert.strictEqual(popup.doc.querySelectorAll(".blobby-action-row").length, 1, "toujours UNE seule rangée");
    // Appel IDENTIQUE consécutif : absorbé (×N) et REPUBLIÉ — la popup n'a donc
    // aucune règle de regroupement à recopier.
    const third = Blobby._addChatMessage(chat, "action", "describe_workflow",
        { toolDetail: { name: "describe_workflow", args: "{}", result: "ok" } });
    assert.strictEqual(third.parentNode, null, "appel identique : aucun nouveau nœud (fusion ×N)");
    assert.strictEqual(second.dataset.actionCount, "2", "compteur ×2 posé sur la puce existante");
    const replaced = downlink.filter((m) => m && m.type === "replace").pop();
    assert.ok(replaced && replaced.html.includes("describe_workflow"), "la pastille fusionnée est republiée (type `replace`)");
    popup.send(replaced);
    const popupChips = popup.doc.querySelectorAll('.blobby-msg[data-role="action"]');
    assert.strictEqual(popupChips.length, 2, "le remplacement ne crée pas de 3ᵉ puce");
    assert.strictEqual(popupChips[1].dataset.actionCount, "2", "la popup affiche le compteur ×2 publié par le panneau");
}
ok("(c) markup identique, rangée reproduite, fusion ×N republiée (aucune règle recopiée)");

/* ════════════ (d) ÉTATS IDENTIQUES (replié / déplié) ════════════════════ */
console.log("(d) Replié par défaut des deux côtés, bascule par le seul attribut");
{
    const panelChip = chat.querySelector('.blobby-msg[data-role="action"]');
    const popupChip = popup.doc.querySelector('.blobby-msg[data-role="action"]');
    assert.strictEqual(panelChip.getAttribute("data-expanded"), null, "panneau : replié");
    assert.strictEqual(popupChip.getAttribute("data-expanded"), null, "popup : replié");
    popupChip.dispatchEvent(new popup.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(popupChip.getAttribute("data-expanded"), "1", "popup : un clic déplie");
    assert.strictEqual(popupChip.getAttribute("aria-expanded"), "true", "aria-expanded suivi");
    panelChip.dispatchEvent(new panel.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(panelChip.getAttribute("data-expanded"), "1", "panneau : un clic déplie");
    assert.deepStrictEqual(
        { expanded: popupChip.getAttribute("data-expanded"), aria: popupChip.getAttribute("aria-expanded") },
        { expanded: panelChip.getAttribute("data-expanded"), aria: panelChip.getAttribute("aria-expanded") },
        "état replié/déplié observable identique dans les deux fenêtres");
    const panelDetail = panelChip.querySelector(".blobby-action-detail");
    const popupDetail = popupChip.querySelector(".blobby-action-detail");
    assert.ok(panelDetail && popupDetail, "détail présent des deux côtés");
    assert.strictEqual(popupDetail.textContent, panelDetail.textContent,
        "même CONTENU de détail (arguments + résultat, même échappement)");
    popupChip.dispatchEvent(new popup.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(popupChip.getAttribute("data-expanded"), null, "popup : un second clic replie");
}
ok("(d) états replié/déplié identiques (un attribut, une seule feuille)");

/* ════════════ (e) La popup ENVOIE par sa vraie interface ════════════════ */
console.log("(e) Champ de saisie réel de la popup : Entrée et bouton envoient");
{
    const up = [];
    const p2 = createPopup(JSDOM, { posted: up });   // page fraîche, canal neuf
    p2.send(snapshot);                                // instantané réel (feuille + contrôles)
    // Le champ du panneau est un TEXTAREA (zone de saisie portée par la brique
    // HolafChatComposer, 0.1.0) : on ne fige plus la balise, seulement le RÔLE
    // (« un champ unique, mêmes gestes »). Les assertions de comportement
    // (Entrée envoie, bouton envoie, champ vide ignoré) sont inchangées.
    const input = p2.doc.querySelector("#inputArea input, #inputArea textarea");
    const button = p2.doc.querySelector("#inputArea button");
    assert.ok(input, "champ de saisie présent dans la popup");
    assert.ok(button, "bouton d'envoi présent dans la popup");
    // Parité de CLASSE (et non littéral figé) : le champ et le bouton portent
    // les classes du panneau, y compris celles de la brique qui les construit
    // (`holaf-chat-composer__*`) — la feuille partagée doit s'appliquer des deux
    // côtés. Les classes historiques du pack restent EXIGÉES (sélecteurs de
    // l'hôte, tests et feuille `.blobby-chat-input` / `.blobby-chat-send`).
    const panelInput = doc.querySelector(".blobby-chat-input");
    const panelButton = doc.querySelector(".blobby-chat-send");
    assert.ok(panelInput && panelButton, "le panneau porte toujours ses classes historiques");
    assert.strictEqual(input.className, panelInput.className, "même classe de champ que le panneau");
    assert.strictEqual(button.className, panelButton.className, "même classe de bouton que le panneau");
    assert.ok(/(^|\s)blobby-chat-input(\s|$)/.test(input.className), "classe de champ historique conservée");
    assert.ok(/(^|\s)blobby-chat-send(\s|$)/.test(button.className), "classe de bouton historique conservée");
    assert.strictEqual(input.placeholder, doc.querySelector(".blobby-chat-input").placeholder,
        "même texte d'invite que le panneau (i18n du panneau)");

    const bubblesBefore = p2.doc.querySelectorAll("#msgs .blobby-msg").length;
    input.value = "bonjour depuis la fenêtre";
    input.dispatchEvent(new p2.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const sendMsg = up.filter((m) => m && m.type === "send").pop();
    assert.ok(sendMsg, "Entrée émet `send` vers le moteur");
    assert.strictEqual(sendMsg.text, "bonjour depuis la fenêtre", "texte intact");
    assert.strictEqual(input.value, "", "le champ est vidé après l'envoi");
    assert.strictEqual(p2.doc.querySelectorAll("#msgs .blobby-msg").length, bubblesBefore,
        "aucune bulle ajoutée localement (le panneau la republie : aucun doublon possible)");

    input.value = "via le bouton";
    button.dispatchEvent(new p2.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(up.filter((m) => m && m.type === "send").pop().text, "via le bouton",
        "le bouton émet le même `send`");

    up.length = 0;
    input.value = "   ";
    input.dispatchEvent(new p2.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.strictEqual(up.filter((m) => m && m.type === "send").length, 0, "champ vide : aucun envoi");
}
ok("(e) la popup envoie par son champ (Entrée) et son bouton ; champ vide ignoré");

/* ════════════ (f) Reconnexion : la saisie survit au remplacement ════════ */
console.log("(f) Après un nouvel instantané, la saisie fonctionne encore");
{
    const up = [];
    const p3 = createPopup(JSDOM, { posted: up });
    p3.send(snapshot);
    p3.send(snapshot);   // rechargement : les contrôles sont REMPLACÉS
    const inputs = p3.doc.querySelectorAll("#inputArea input, #inputArea textarea");
    assert.strictEqual(inputs.length, 1, "un seul champ après rechargement (aucun doublon)");
    inputs[0].value = "après reconnexion";
    inputs[0].dispatchEvent(new p3.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const msg = up.filter((m) => m && m.type === "send").pop();
    assert.ok(msg && msg.text === "après reconnexion", "la saisie fonctionne après remplacement du champ");
    // Détaché : la popup annonce l'arrêt de la session (jamais un mensonge).
    p3.send({ type: "detached" });
    // jsdom expose navigator.language = "en-US" : la page est bilingue, on
    // accepte les DEUX formulations FR/EN (aucune n'emploie « lecture seule »).
    const foot = p3.doc.getElementById("foot").textContent;
    assert.ok(/arrêt|ferm|ended|closed/i.test(foot), `la popup dit que la session est arrêtée : ${foot}`);
    assert.ok(/ComfyUI/.test(foot), "elle dit d'où vient la session");
    // ⚠ « Lecture seule » reste une valeur LÉGITIME du sélecteur de MODE de
    // l'agent (bl.mode.read, publié par le panneau) : la vérification porte donc
    // sur la TRAME de la page (bandeau/état) et sur le source de la page, jamais
    // sur les libellés du chat.
    const chrome = foot + " " + p3.doc.getElementById("state").textContent;
    assert.strictEqual(/lecture seule/i.test(chrome), false, "le bandeau ne dit jamais « lecture seule »");
    assert.strictEqual(/read-?only/i.test(chrome), false, "le bandeau ne dit jamais « read only »");
    assert.strictEqual(/lecture seule|read-?only/i.test(p3.page), false,
        "la page déportée ne contient nulle part « lecture seule » / « read only »");
}
ok("(f) reconnexion : saisie opérationnelle après remplacement, session arrêtée annoncée");

console.log(`\n✅ Parité de rendu panneau ↔ fenêtre déportée : ${n} groupes d'assertions PASSENT`);
process.exit(0);

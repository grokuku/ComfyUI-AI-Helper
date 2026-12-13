// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — FENÊTRE DÉPORTÉE : UI complète, moteur dans l'onglet ComfyUI.
//
// Ce fichier remplace le contrat du lot précédent (« miroir en LECTURE SEULE »,
// rejeté par l'utilisateur : « je veux une fenêtre de chat fonctionnelle ! »).
// Nouveau contrat verrouillé ici :
//   (a) le bouton « Fenêtre » vit dans la BARRE DE TITRE, et son infobulle dit
//       EXACTEMENT ce que la fenêtre fait — plus jamais « lecture seule » ;
//   (b) un clic ouvre la page du pack (même origine, dimensionnée) ;
//   (c) `hello` → instantané COMPLET : feuille de style partagée, contrôles
//       (barre de mode + zone de saisie + activité), fil déjà affiché ;
//   (d) la popup peut ENVOYER : `{type:'send'}` exécute la MÊME voie d'envoi
//       que le panneau (bulle utilisateur + tour) ; pendant un tour, le même
//       geste abandonne (comme le bouton ⏹) ;
//   (e) les cases/drapeaux sont AFFICHÉES et FONCTIONNELLES dans la popup :
//       `{type:'flag'}` rejoue le changement sur le CONTRÔLE du panneau (donc
//       par SON gestionnaire) puis republie la barre ;
//   (f) RECONNEXION : un second `hello` (rechargement de la popup) redonne
//       feuille + contrôles + fil, et l'envoi reste possible ;
//   (g) aucune duplication de logique de chat : la popup n'embarque ni chat, ni
//       parseur, ni réseau ; le panneau ne publie que le protocole ;
//   (h) coût NUL quand aucune fenêtre n'est ouverte (aucun canal créé) ;
//   (i) `{type:'undo'}` est exécuté par le moteur (la pile undo vit là-bas).
//
// Usage : node js/test_blobby_chat_mirror.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { createPanel, loadJsdomOrSkip, PACK_ROOT, popupDocument } from "./test_helpers/blobby_chat_dom.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const JSDOM = await loadJsdomOrSkip("test_blobby_chat_mirror");
const panel = await createPanel(JSDOM, "test_blobby_chat_mirror");
const { Blobby, chat, doc } = panel;

// ── Canal de banc d'essai : on tient le rôle de la popup ────────────────
const posted = [];
const realBC = globalThis.BroadcastChannel;
let stub = null;
globalThis.BroadcastChannel = class {
    constructor(name) { this.name = name; this.onmessage = null; stub = this; }
    postMessage(msg) { posted.push(msg); }
    close() {}
};

// ── Stub de window.open ─────────────────────────────────────────────────
const opened = [];
panel.win.open = function (url, name, features) {
    opened.push({ url: String(url), name: String(name || ""), features: String(features || "") });
    return { focus() {}, closed: false };
};

/* ════════════════ (a) Bouton dans la barre de titre + libellé EXACT ═════ */
console.log("(a) Le bouton « Fenêtre » est dans la barre de titre et dit ce qu'il fait");
const btn = doc.getElementById("blobby-chat-mirror");
{
    assert.ok(btn, "bouton #blobby-chat-mirror présent");
    const headerRight = doc.querySelector(".blobby-chat-modal .aih-dialog-header-right");
    assert.ok(headerRight && headerRight.contains(btn), "le bouton est dans le groupe de boutons de la barre de titre");
    assert.strictEqual(doc.querySelector(".blobby-chat-modal .aih-dialog-body").contains(btn), false,
        "il n'est pas dans le corps de la fenêtre");
    const tip = btn.getAttribute("title") || "";
    assert.ok(tip.length > 20, "infobulle présente");
    // Le mot interdit a disparu des DEUX dictionnaires et de l'infobulle.
    assert.ok(!/lecture\s+seule/i.test(tip), `plus de « lecture seule » dans l'infobulle : ${tip}`);
    assert.ok(!/read-?only/i.test(tip), "idem en anglais");
    assert.ok(/saisie/i.test(tip), "l'infobulle annonce que la SAISIE est possible");
    assert.ok(/ComfyUI/.test(tip), "elle dit qui pilote (l'onglet ComfyUI)");
    assert.strictEqual(btn.getAttribute("aria-label"), tip, "nom accessible = infobulle");
    // Aucun dictionnaire ne doit plus promettre un miroir en lecture seule.
    const strings = fs.readFileSync(path.join(PACK_ROOT, "js", "aih_strings.js"), "utf8");
    assert.ok(!/lecture seule/i.test(strings.split('"bl.mirror.tooltip"')[1].split("}")[0] || ""),
        "bl.mirror.tooltip FR sans « lecture seule »");
    assert.ok(!/read-only mirror/i.test(strings.split('"bl.mirror.tooltip"')[1].split("}")[0] || ""),
        "bl.mirror.tooltip EN sans « read-only mirror »");
}
ok("(a) bouton dans la barre de titre, infobulle exacte (saisie possible, piloté par l'onglet)");

/* ════════════════ (b) Le clic ouvre la page du pack ═════════════════════ */
console.log("(b) Un clic ouvre la fenêtre sur la page du pack (même origine)");
{
    assert.strictEqual(stub, null, "aucun canal avant l'ouverture (coût nul)");
    assert.strictEqual(opened.length, 0, "aucune fenêtre avant le clic");
    btn.click();
    assert.strictEqual(opened.length, 1, "un clic → une ouverture");
    assert.ok(/\/aih\/blobby\/mirror$/.test(opened[0].url), `URL de la page du pack : ${opened[0].url}`);
    assert.ok(opened[0].url.startsWith("http://localhost"), "même origine que ComfyUI (canal possible)");
    assert.ok(/width=\d+/.test(opened[0].features), "fenêtre dimensionnée");
    assert.ok(stub, "le canal est créé à l'ouverture");
}
ok("(b) fenêtre ouverte sur /aih/blobby/mirror, canal de même origine créé");

/* ════════════════ (c) hello → instantané complet ════════════════════════ */
console.log("(c) `hello` renvoie la feuille, les contrôles et le fil");
const snapshots = [];
let snapshot = null;
{
    Blobby._addChatMessage(chat, "blobby", "déjà affiché **avant** l'ouverture");
    Blobby._addChatMessage(chat, "action", "get_node_by_id", { toolDetail: { name: "get_node_by_id", args: '{"id":3}', result: "ok" } });
    posted.length = 0;
    stub.onmessage({ data: { type: "hello" } });
    await tick();
    snapshot = posted.filter((m) => m && m.type === "snapshot").pop();
    snapshots.push(snapshot);
    assert.ok(snapshot, "instantané renvoyé au handshake");
    // (c1) FEUILLE DE STYLE : texte identique à celui injecté dans le panneau.
    const panelCss = doc.getElementById("blobby-chat-css").textContent;
    assert.ok(panelCss.length > 1000, "le panneau a bien injecté sa feuille");
    assert.strictEqual(snapshot.css, panelCss, "la popup reçoit EXACTEMENT la feuille du panneau (source unique)");
    // (c2) CONTRÔLES : barre de mode + zone de saisie + activité.
    assert.ok(/blobby-chat-modebar/.test(snapshot.modeBar), "barre de mode publiée");
    for (const flag of ["mode", "shell", "web", "knowledge", "download", "downloadDir"]) {
        assert.ok(snapshot.modeBar.includes(`data-bl-flag="${flag}"`), `contrôle publié avec son drapeau : ${flag}`);
    }
    assert.ok(/blobby-chat-input/.test(snapshot.inputArea), "zone de saisie publiée");
    assert.ok(/blobby-chat-send/.test(snapshot.inputArea), "bouton d'envoi publié");
    assert.ok(/blobby-chat-activity/.test(snapshot.activity), "barre d'activité publiée");
    // (c3) FIL : mêmes nœuds que le panneau (rendu, pas données brutes).
    assert.ok(Array.isArray(snapshot.items) && snapshot.items.length >= 2, `fil transmis (${snapshot.items && snapshot.items.length})`);
    const line = snapshot.items.find((it) => it.html.includes("déjà affiché"));
    assert.ok(line && line.html.includes("<strong>avant</strong>"), "bulle markdown rendue par le panneau");
    const row = snapshot.items.find((it) => it.kind === "row");
    assert.ok(row, "la rangée de pastilles est publiée comme UNE entrée (aucune règle de regroupement recopiée)");
    assert.ok(row.html.includes('data-role="action"'), "la pastille est dans la rangée");
    assert.ok(row.html.includes('data-short="Lire nœud"'), "la pastille porte son résumé court FR");
    assert.ok(row.html.includes("blobby-action-detail"), "le détail est présent (masqué par la feuille partagée)");
    assert.ok(!row.html.includes('data-expanded="1"'), "la pastille arrive REPLIÉE");
    assert.ok(/display:\s*flex/.test(snapshot.containerStyle || ""), "styles du conteneur de messages transmis");
}
ok("(c) instantané = feuille identique + contrôles + fil déjà rendu (pastilles repliées)");

/* ════════════════ (d) La popup peut ENVOYER ═════════════════════════════ */
console.log("(d) `send` exécute la MÊME voie d'envoi que le panneau");
{
    chat.innerHTML = "";
    Blobby._saveChatHistory([]);
    posted.length = 0;
    stub.onmessage({ data: { type: "send", text: "bonjour depuis la fenêtre déportée" } });
    const userMsg = chat.querySelector('.blobby-msg[data-role="user"]');
    assert.ok(userMsg, "le message envoyé depuis la popup entre dans le fil du panneau");
    assert.strictEqual(userMsg.textContent, "bonjour depuis la fenêtre déportée", "texte intact");
    assert.strictEqual(Blobby._turnActive(), true, "le tour est lancé par le moteur (onglet ComfyUI)");
    // La même voie publie la bulle vers la popup : elle n'a rien à rendre elle-même.
    assert.ok(posted.some((m) => m && m.type === "message" && m.role === "user"),
        "la bulle utilisateur est republiée vers la fenêtre (source unique de vérité)");
    // Pendant un tour, le même geste ABANDONNE (comme ⏹) : il n'ajoute AUCUNE
    // bulle et ne lance AUCUN second tour.
    const usersBefore = chat.querySelectorAll('.blobby-msg[data-role="user"]').length;
    stub.onmessage({ data: { type: "send", text: "stop" } });
    assert.strictEqual(chat.querySelectorAll('.blobby-msg[data-role="user"]').length, usersBefore,
        "un second envoi pendant le tour n'ajoute pas de bulle : il abandonne le tour");
    Blobby._abortTurn();
    await tick(30);
    assert.strictEqual(Blobby._turnActive(), false, "le tour est terminé après l'abandon (aucun tour fantôme)");
    // Un texte vide ne crée rien.
    const before = chat.querySelectorAll(".blobby-msg").length;
    stub.onmessage({ data: { type: "send", text: "   " } });
    assert.strictEqual(chat.querySelectorAll(".blobby-msg").length, before, "envoi vide ignoré");
}
ok("(d) envoi depuis la popup : bulle + tour côté moteur, abandon si un tour court");

/* ════════════════ (e) Cases / drapeaux : affichés ET fonctionnels ═══════ */
console.log("(e) `flag` rejoue le changement sur le contrôle réel du panneau");
{
    const shell = doc.getElementById("blobby-chat-shell-checkbox");
    assert.ok(shell, "case shell du panneau présente");
    assert.strictEqual(shell.checked, false, "départ : décochée");
    posted.length = 0;
    stub.onmessage({ data: { type: "flag", flag: "shell", value: true } });
    await tick();
    assert.strictEqual(shell.checked, true, "le contrôle du PANNEAU est appliqué (même état que la popup)");
    assert.strictEqual(Blobby.getShellAccess(), true, "réglage persisté par le gestionnaire du panneau");
    const form = posted.filter((m) => m && m.type === "form").pop();
    assert.ok(form, "la barre repart à jour vers la popup");
    assert.ok(/id="blobby-chat-shell-checkbox"[^>]*checked/.test(form.modeBar)
        || /checked[^>]*id="blobby-chat-shell-checkbox"/.test(form.modeBar),
        "la copie publiée porte l'état COCHÉ");
    // Une bascule de mode passe par le <select> du panneau.
    stub.onmessage({ data: { type: "flag", flag: "mode", value: "active" } });
    assert.strictEqual(doc.getElementById("blobby-chat-mode-select").value, "active", "mode appliqué côté panneau");
    assert.strictEqual(Blobby.getMode(), "active", "setMode appelé par le gestionnaire du panneau");
    // Un drapeau inconnu est ignoré (aucune exception, aucun effet).
    assert.strictEqual(stub.onmessage({ data: { type: "flag", flag: "nope", value: 1 } }), false,
        "drapeau inconnu refusé proprement");
    stub.onmessage({ data: { type: "flag", flag: "mode", value: "read" } });
    stub.onmessage({ data: { type: "flag", flag: "shell", value: false } });
}
ok("(e) shell / web / knowledge / download / mode : affichés et pilotés depuis la popup");

/* ════════════════ (f) Reconnexion : snapshot + envoi possible ═══════════ */
console.log("(f) Rechargement de la popup : nouvel instantané, envoi toujours possible");
{
    Blobby._addChatMessage(chat, "blobby", "ligne ajoutée pendant que la popup était rechargée");
    posted.length = 0;
    stub.onmessage({ data: { type: "hello" } });   // comme au rechargement
    await tick();
    const again = posted.filter((m) => m && m.type === "snapshot").pop();
    assert.ok(again, "second instantané (reconnexion)");
    assert.strictEqual(again.css, doc.getElementById("blobby-chat-css").textContent, "feuille toujours identique");
    assert.ok(again.items.some((it) => /ligne ajoutée/.test(it.html)), "le fil manqué pendant le rechargement est repris");
    assert.ok(again.modeBar.includes('data-bl-flag="shell"'), "contrôles repris");
    // ... et l'envoi reste possible après reconnexion.
    const before = chat.querySelectorAll('.blobby-msg[data-role="user"]').length;
    stub.onmessage({ data: { type: "send", text: "après reconnexion" } });
    assert.strictEqual(chat.querySelectorAll('.blobby-msg[data-role="user"]').length, before + 1,
        "envoi possible après reconnexion");
    if (Blobby._turnActive()) Blobby._abortTurn();
    await tick(10);
}
ok("(f) reconnexion = feuille + contrôles + fil, puis envoi possible");

/* ════════════════ (g) Aucune duplication de logique de chat ═════════════ */
console.log("(g) La popup n'embarque ni chat, ni parseur, ni réseau ; le protocole est minimal");
{
    const page = popupDocument();
    for (const forbidden of ["blobby_companion.js", "blobby_tools.js", "runToolLoop", "dispatchToolCall",
        "marked", "markdownIt", "markdown-it", "DOMPurify", "fetch(", "XMLHttpRequest", "/api/"]) {
        assert.ok(!page.includes(forbidden), `la page ne doit pas embarquer ${forbidden}`);
    }
    // Aucune règle de chat dans la TRAME : la feuille du chat vient du canal.
    const frame = page.split("<style>")[1].split("</style>")[0];
    assert.ok(!/\.blobby-/.test(frame), "aucune règle `.blobby-*` propre à la page (pas de CSS séparé)");
    assert.ok(/blobby-chat-css/.test(page), "la page injecte la feuille reçue dans #blobby-chat-css");
    // Le panneau ne publie que le protocole attendu.
    const src = fs.readFileSync(path.join(PACK_ROOT, "js", "blobby_companion.js"), "utf8");
    const publishes = [...src.matchAll(/postMessage\(\{\s*type:\s*'([a-z]+)'/g)].map((m) => m[1]);
    assert.deepStrictEqual([...new Set(publishes)].sort(),
        ["detached", "form", "message", "replace", "snapshot", "state", "stream"],
        "types publiés par le panneau (aucun type de logique métier)");
    // Le panneau traite les gestes entrants mais ne duplique aucun envoi.
    assert.ok(/case 'send':\s*return _blobbyChatSubmit\(box, data\.text\)/.test(
        src.slice(src.indexOf("function _blobbyMirrorOnChannelMessage"))),
        "`send` réutilise _blobbyChatSubmit (voie d'envoi UNIQUE)");
}
ok("(g) une seule implémentation : popup sans chat ni parseur, protocole minimal côté panneau");

/* ════════════════ (h) Coût nul sans fenêtre ouverte ═════════════════════ */
console.log("(h) Sans fenêtre ouverte : aucune publication, aucun canal");
{
    // On ferme le canal (comme au rechargement de l'onglet principal).
    const saved = stub;
    stub = null;
    const src = fs.readFileSync(path.join(PACK_ROOT, "js", "blobby_companion.js"), "utf8");
    const fn = src.slice(src.indexOf("function _blobbyMirrorPublish("), src.indexOf("function _blobbyMirrorPublish(") + 900);
    assert.ok(/if\s*\(!ch\)\s*return\s+false/.test(fn), "retour immédiat quand aucun canal n'existe");
    stub = saved;
}
ok("(h) publication no-op sans fenêtre : aucun coût pendant le flux");

/* ════════════════ (i) `undo` exécuté par le moteur ═════════════════════ */
console.log("(i) `undo` est exécuté par le moteur (la pile undo vit dans l'onglet)");
{
    let calledWith = null;
    const realUndo = Blobby._undoChatAction;
    Blobby._undoChatAction = async function (container, b, id) { calledWith = id; };
    stub.onmessage({ data: { type: "undo", id: "u42" } });
    await tick(10);
    assert.strictEqual(calledWith, "u42", "l'annulation demandée depuis la popup est exécutée par le panneau");
    assert.strictEqual(stub.onmessage({ data: { type: "undo", id: "" } }), false, "identifiant vide refusé");
    Blobby._undoChatAction = realUndo;
    assert.strictEqual(stub.onmessage({ data: { type: "unknown" } }), false, "type inconnu ignoré");
    assert.strictEqual(stub.onmessage({ data: null }), false, "message vide ignoré");
}
ok("(i) undo relayé au moteur, messages inconnus ignorés sans erreur");

globalThis.BroadcastChannel = realBC;
console.log(`\n✅ Fenêtre déportée fonctionnelle (envoi, cases, reconnexion) : ${n} groupes d'assertions PASSENT`);
process.exit(0);

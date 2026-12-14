// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — PIÈCES JOINTES LOCALES (aucun backend, aucune requête).
//
// Contrat verrouillé ici (court et ciblé) :
//   (a) un FICHIER TEXTE joint passe par le VRAI chemin (tray du composer →
//       `uploadFile` local → `onSubmit` → bulle) : la bulle utilisateur porte un
//       bloc de la brique HolafChatBlock, le CONTENU du fichier part vers le
//       modèle, et aucun nœud parasite n'est ajouté dans `#blobby-chat-msgs`
//       (il ne doit y avoir QUE des bulles) ;
//   (b) une IMAGE rendue en bloc est un `<img src="data:…">` ENFANT de la bulle,
//       et l'historique persisté (`{role, text: innerHTML}` inchangé) contient la
//       data URL — jamais une URL `blob:` (morte au rechargement) ;
//   (c) la RESTAURATION (fermeture puis réouverture de la modale) réaffiche
//       l'image depuis localStorage.
//
// Ce que ce test NE fait PAS (assumé) : ni canvas (absent de jsdom, donc les
// images sont injectées comme payloads préparés), ni réseau, ni suite complète.
//
// Usage : node js/test_blobby_attachments.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { createPanel, loadJsdomOrSkip } from "./test_helpers/blobby_chat_dom.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

const JSDOM = await loadJsdomOrSkip("test_blobby_attachments");
const panel = await createPanel(JSDOM, "test_blobby_attachments");
const { Blobby, chat, doc, I18n, win } = panel;

/** Messages persistés (miroir `chatHistory` + discussion active). */
function persistedTexts() {
    let cfg = {};
    try { cfg = JSON.parse(win.localStorage.getItem("AIH_config")) || {}; } catch { cfg = {}; }
    const data = cfg.blobbyData || {};
    const out = [];
    (Array.isArray(data.chatHistory) ? data.chatHistory : []).forEach((m) => out.push(m && m.text));
    const disc = data.discussions || {};
    (Array.isArray(disc.items) ? disc.items : []).forEach((d) => {
        (d && Array.isArray(d.msgs) ? d.msgs : []).forEach((m) => out.push(m && m.text));
    });
    return out.filter((s) => typeof s === "string");
}

/* ═══════════════ (a) Fichier TEXTE : vrai chemin composer → bulle ═════════ */
console.log("(a) Un fichier texte joint part par le composer et son contenu part au modèle");
const seen = [];
const realHandle = Blobby._handleChatMessage;
let modelText = "";
Blobby._handleChatMessage = function (_box, text) { modelText = String(text); seen.push(modelText); };

// Le PANNEAU monte la zone de saisie sans id (c'est la PAGE de la popup qui
// fournit `#inputArea`) : on cible donc le champ fichier du tray par son type.
// ── Banc : le code lit les fichiers avec `FileReader`, global du NAVIGATEUR
// (absent de Node, présent sur le window jsdom). On l'expose donc au module.
globalThis.FileReader = win.FileReader;

const fileInput = doc.querySelector('input[type="file"]');
assert.ok(fileInput, "le tray de pièces jointes est monté (champ fichier présent)");
// Les libellés du tray sont ceux de l'hôte (la brique n'a aucune clé i18n) et
// ils survivent au rafraîchissement du bouton ➤/⏹ (`setLabels` remplace l'objet).
const attachBtn = doc.querySelector(".holaf-chat-composer__attach");
assert.ok(attachBtn, "le trombone est monté dans la zone de saisie");
assert.strictEqual(attachBtn.getAttribute("aria-label"), I18n.t("bl.attach.label"),
    "libellé du trombone traduit par l'hôte");
const textFile = new win.File(["contenu du fichier joint"], "note.txt", { type: "text/plain" });
Object.defineProperty(fileInput, "files", { value: [textFile], configurable: true });
fileInput.dispatchEvent(new win.Event("change"));
await tick(60);   // FileReader local (aucun réseau)

const textarea = doc.querySelector(".blobby-chat-input");
textarea.value = "voici le fichier";
textarea.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
await tick(30);
Blobby._handleChatMessage = realHandle;

assert.ok(modelText, "le tour a bien été lancé");
assert.ok(modelText.includes("contenu du fichier joint"),
    "le CONTENU du fichier texte part vers le modèle");
assert.ok(!/data:[a-z]+\//.test(modelText), "aucune data URL n'est envoyée au modèle");
const userBubble = chat.querySelector('.blobby-msg[data-role="user"]');
assert.ok(userBubble, "bulle utilisateur ajoutée");
const fileCard = userBubble.querySelector(".holaf-chat-block--file");
assert.ok(fileCard, "la bulle porte une CARTE FICHIER de la brique HolafChatBlock");
assert.ok(fileCard.textContent.includes("note.txt"), "le nom du fichier est affiché");
assert.ok(userBubble.contains(fileCard), "le bloc est un ENFANT de la bulle");
const stray = Array.from(chat.children).filter((el) => !el.classList.contains("blobby-msg")
    && !el.classList.contains("blobby-action-row"));
assert.strictEqual(stray.length, 0,
    "aucun nœud parasite dans #blobby-chat-msgs (uniquement des bulles)");
ok("(a) fichier texte : carte dans la bulle, contenu au modèle, fil sans nœud parasite");

/* ═══════════════ (b) IMAGE : bloc dans la bulle + persistance ═══════════ */
console.log("(b) Une image rendue en bloc persiste sa data URL dans l'historique");
const DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
const beforeImg = chat.children.length;
Blobby._addChatMessage(chat, "user", "voici une image", {
    attachments: [{ kind: "image", name: "photo.png", mime: "image/png", size: 2048, dataUrl: DATA_URL }],
});
const imgBubble = chat.querySelector('.blobby-msg[data-role="user"] img');
assert.ok(imgBubble, "la bulle utilisateur contient un <img>");
assert.strictEqual(imgBubble.getAttribute("src"), DATA_URL, "l'image vient de la data URL locale");
assert.strictEqual(imgBubble.closest(".blobby-msg").dataset.role, "user",
    "le bloc vit DANS la bulle utilisateur (jamais à côté)");
assert.strictEqual(chat.children.length, beforeImg + 1, "un message = une seule bulle de plus");
const stored = persistedTexts();
assert.ok(stored.some((s) => s.includes(DATA_URL)), "l'historique persisté contient la data URL");
assert.ok(!stored.some((s) => s.includes("blob:")), "aucune URL `blob:` persistée (morte au rechargement)");
ok("(b) image : <img> data URL dans la bulle, data URL persistée, aucun blob:");

/* ═══════════════ (c) Restauration : l'image revient au rechargement ══════ */
console.log("(c) Après fermeture/réouverture, l'image est réaffichée");
const modal = doc.querySelector(".blobby-chat-modal");
assert.ok(modal, "modale du chat montée");
modal.remove();
Blobby._openChatModal();
const restored = doc.getElementById("blobby-chat-msgs");
assert.ok(restored, "fil reconstruit à l'ouverture");
const restoredImg = restored.querySelector('.blobby-msg[data-role="user"] img');
assert.ok(restoredImg, "l'image est réaffichée par la restauration");
assert.strictEqual(restoredImg.getAttribute("src"), DATA_URL, "même data URL restaurée");
assert.ok(restored.querySelector(".holaf-chat-block--file"),
    "la carte fichier est restaurée elle aussi");
ok("(c) restauration : image et carte fichier réaffichées depuis l'historique");

/* ═══════════════ (d) Quota : purge des images les plus anciennes ═════════ */
console.log("(d) QuotaExceededError : l'écriture purge les images, le fil les garde");
const storeProto = Object.getPrototypeOf(win.localStorage);
const realSetItem = storeProto.setItem;
// Quota DUR : toute écriture contenant une data URL d'image échoue (comme un
// localStorage plein). La purge doit retirer les figures une par une.
storeProto.setItem = function (key, value) {
    if (key === "AIH_config" && /data:image\//.test(String(value))) {
        throw new win.DOMException("quota simulé", "QuotaExceededError");
    }
    return realSetItem.call(this, key, value);
};
try {
    Blobby._saveChatHistory();
} finally {
    storeProto.setItem = realSetItem;
}
const afterPurge = persistedTexts();
assert.ok(afterPurge.some((s) => s.includes(I18n.t("bl.attach.purged"))),
    "l'image la plus ancienne est remplacée par le texte de purge");
assert.ok(!afterPurge.some((s) => s.includes(DATA_URL)),
    "plus aucune data URL dans l'historique persisté");
const liveImg = doc.querySelector('.blobby-msg[data-role="user"] img');
assert.ok(liveImg && liveImg.getAttribute("src") === DATA_URL,
    "le fil AFFICHÉ garde son image (seule la persistance dégrade)");
ok("(d) quota : images les plus anciennes purgées de la persistance, fil intact");

console.log(`\n✅ Pièces jointes locales Blobby (composer → bulle → localStorage → restauration) : ${n} groupes d'assertions PASSENT`);

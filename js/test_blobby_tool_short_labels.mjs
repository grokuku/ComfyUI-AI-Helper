// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — RÉSUMÉ COURT (2-3 MOTS) DE CHAQUE OUTIL SUR LA PASTILLE.
//
// Demande utilisateur : « pour les outils avoir un résumé en 2 ou 3 mots ça
// pourrait être intéressant aussi ».
//
// Contrat verrouillé :
//   (a) GARDE-FOU ANTI-DÉRIVE : chaque outil du REGISTRE RÉEL
//       (`BlobbyTools.listTools()`, 40 outils) possède un libellé court FR **et**
//       EN ; un outil ajouté sans libellé fait ROUGIR ce fichier. Aucune liste
//       n'est recopiée ici : l'attendu vient du registre, jamais du test ;
//   (b) forme : 2 ou 3 mots, aucun emoji, jamais vide, jamais identique au nom
//       technique (sinon le résumé n'apporte rien) ;
//   (c) parité FR/EN stricte : mêmes clés des deux côtés, et aucun libellé
//       orphelin (une clé `bl.toolShort.<x>` sans outil `<x>` est une dette) ;
//   (d) REPLI sur le nom technique quand il n'y a pas de libellé — jamais vide ;
//   (e) la pastille porte `data-short` (rendu REPLIÉ par la feuille partagée,
//       donc sans toucher au textContent) et l'identifiant TECHNIQUE reste dans
//       `.blobby-action-label` (visible DÉPLIÉ) + dans l'infobulle ;
//   (f) la pastille arrive avec son résumé dans la fenêtre déportée (le canal
//       transporte le nœud rendu, `data-short` compris).
//
// Usage : node js/test_blobby_tool_short_labels.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { createPanel, createPopup, loadJsdomOrSkip, PACK_ROOT } from "./test_helpers/blobby_chat_dom.mjs";
import fs from "node:fs";
import path from "node:path";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;
const wordsOf = (s) => String(s).trim().split(/\s+/).filter(Boolean);

const JSDOM = await loadJsdomOrSkip("test_blobby_tool_short_labels");
const panel = await createPanel(JSDOM, "test_blobby_tool_short_labels");
const { Blobby, chat, doc } = panel;
const Tools = panel.win.BlobbyTools;
assert.ok(Tools && typeof Tools.listTools === "function", "registre d'outils disponible");

/* ════════════ (a) Garde-fou anti-dérive : les 40 outils du REGISTRE ═════ */
console.log("(a) Chaque outil du registre a un libellé court FR et EN");
const tools = Tools.listTools().map((t) => t.name).sort();
{
    assert.strictEqual(tools.length, 40, `registre de 40 outils (vu ${tools.length})`);
    const missing = [];
    for (const name of tools) {
        const fr = panel.I18n.t("bl.toolShort." + name);
        panel.I18n.setLocale("en");
        const en = panel.I18n.t("bl.toolShort." + name);
        panel.I18n.setLocale("fr");
        if (fr === "bl.toolShort." + name || en === "bl.toolShort." + name) missing.push(name);
        // Longueur : 2 ou 3 mots (un mot seul n'est pas un résumé, 4+ n'en est plus un).
        for (const [lang, value] of [["FR", fr], ["EN", en]]) {
            if (value === "bl.toolShort." + name) continue;
            const w = wordsOf(value).length;
            assert.ok(w >= 2 && w <= 3, `${name} (${lang}) : 2-3 mots attendus, vu ${w} → « ${value} »`);
            assert.strictEqual(EMOJI_RE.test(value), false, `${name} (${lang}) : aucun emoji → « ${value} »`);
            assert.notStrictEqual(value.trim(), name, `${name} (${lang}) : le résumé ne recopie pas le nom technique`);
        }
    }
    assert.deepStrictEqual(missing, [],
        `outil(s) sans libellé court (ajouter bl.toolShort.<outil> en FR ET EN) : ${missing.join(", ")}`);
}
ok("(a) 40/40 outils ont un libellé court FR + EN de 2-3 mots, sans emoji");

/* ════════════ (b) Parité FR/EN stricte + aucun libellé orphelin ═════════ */
console.log("(b) Parité FR/EN et cohérence avec le registre");
{
    const src = fs.readFileSync(path.join(PACK_ROOT, "js", "aih_strings.js"), "utf8");
    const frBlock = src.split("const FR = {")[1].split("\n    };")[0];
    const enBlock = src.split("const EN = {")[1].split("\n    };")[0];
    const keysOf = (block) => [...block.matchAll(/"bl\.toolShort\.([A-Za-z0-9_]+)":/g)].map((m) => m[1]).sort();
    const frKeys = keysOf(frBlock);
    const enKeys = keysOf(enBlock);
    assert.deepStrictEqual(frKeys, enKeys, "mêmes clés bl.toolShort.* en FR et EN (aucune asymétrie)");
    assert.strictEqual(frKeys.length, 40, `40 libellés (vu ${frKeys.length})`);
    // Aucun orphelin : chaque clé correspond à un outil RÉEL du registre.
    assert.deepStrictEqual(frKeys, tools, "les clés correspondent EXACTEMENT aux outils du registre");
    // Les deux langues ne disent pas la même chose par accident.
    const frValues = new Set(tools.map((t) => frBlock.match(new RegExp('"bl\\.toolShort\\.' + t + '": "([^"]+)"'))[1]));
    const enValues = new Set(tools.map((t) => enBlock.match(new RegExp('"bl\\.toolShort\\.' + t + '": "([^"]+)"'))[1]));
    const identical = [...frValues].filter((v) => enValues.has(v));
    assert.ok(identical.length <= 4, `FR et EN ne sont pas des copies (identiques : ${identical.join(" | ")})`);
}
ok("(b) parité stricte, 40 clés pour 40 outils, aucun orphelin, EN non recopié du FR");

/* ════════════ (c) REPLI sur le nom : jamais vide ════════════════════════ */
console.log("(c) Repli sur le nom technique quand il n'y a pas de libellé");
{
    // On passe par le rendu réel : un label d'action qui n'est pas un outil du
    // registre (une description de mutation, par exemple) reste AFFICHABLE.
    chat.innerHTML = "";
    const chip = Blobby._addChatMessage(chat, "action", "KSampler · steps = 30", { undoId: "u1" });
    assert.strictEqual(chip.dataset.short, "KSampler · steps = 30",
        "sans libellé : repli sur le nom/libellé fourni (jamais vide)");
    assert.notStrictEqual(chip.dataset.short, "", "jamais de résumé vide");
    // Un outil connu reçoit bien SON libellé.
    chat.innerHTML = "";
    const known = Blobby._addChatMessage(chat, "action", "download_file",
        { toolDetail: { name: "download_file", args: "{}", result: "ok" } });
    assert.strictEqual(known.dataset.short, "Télécharger fichier", "outil connu : libellé court FR");
    panel.I18n.setLocale("en");
    chat.innerHTML = "";
    const knownEn = Blobby._addChatMessage(chat, "action", "download_file",
        { toolDetail: { name: "download_file", args: "{}", result: "ok" } });
    assert.strictEqual(knownEn.dataset.short, "Download file", "outil connu : libellé court EN (même clé)");
    panel.I18n.setLocale("fr");
}
ok("(c) repli sur le nom si le libellé manque ; libellé localisé sinon");

/* ════════════ (d) Pastille : résumé replié, identifiant déplié ══════════ */
console.log("(d) La pastille porte le résumé (replié) et l'identifiant technique (déplié + infobulle)");
{
    const css = doc.getElementById("blobby-chat-css").textContent;
    assert.ok(/\[data-role="action"\]\[data-short\]:not\(\[data-expanded="1"\]\)::after\s*\{[^}]*content:\s*attr\(data-short\)/.test(css),
        "le résumé est rendu par la feuille quand la pastille est REPLIÉE");
    assert.ok(/\[data-role="action"\]:not\(\[data-expanded="1"\]\)\s*>\s*\.blobby-action-label[^{]*\{[^}]*display:\s*none/.test(css),
        "l'identifiant technique est masqué quand la pastille est repliée");
    chat.innerHTML = "";
    const chip = Blobby._addChatMessage(chat, "action", "get_object_info",
        { toolDetail: { name: "get_object_info", args: "{}", result: "ok" } });
    assert.strictEqual(chip.dataset.short, "Schéma nœud", "résumé court dans data-short");
    const label = chip.querySelector(".blobby-action-label");
    assert.ok(label.textContent.includes("get_object_info"), "identifiant technique dans le libellé (visible au dépliage)");
    assert.ok((chip.getAttribute("title") || "").includes("get_object_info"), "identifiant technique dans l'infobulle");
    // Le résumé ne pollue PAS le textContent (contrat ⚡ libellé[ ×N]).
    assert.strictEqual(chip.textContent, "⚡ get_object_info", "textContent inchangé (le résumé est un attribut)");
    chip.dispatchEvent(new panel.win.MouseEvent("click", { bubbles: true }));
    assert.strictEqual(chip.getAttribute("data-expanded"), "1", "déplié : le libellé technique redevient visible (CSS)");
}
ok("(d) résumé replié via data-short, identifiant technique déplié + infobulle");

/* ════════════ (e) Le résumé traverse le canal vers la fenêtre déportée ══ */
console.log("(e) Le résumé arrive tel quel dans la fenêtre déportée");
{
    const downlink = [];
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
    assert.ok(panelChannel, "canal ouvert");
    chat.innerHTML = "";
    downlink.length = 0;
    Blobby._addChatMessage(chat, "action", "validate_model_stack",
        { toolDetail: { name: "validate_model_stack", args: "{}", result: "ok" } });
    const live = downlink.filter((m) => m && m.type === "message" && m.role === "action").pop();
    assert.ok(live, "pastille publiée");
    const popup = createPopup(JSDOM, { posted: [] });
    popup.send(live);
    const popupChip = popup.doc.querySelector('.blobby-msg[data-role="action"]');
    assert.ok(popupChip, "pastille rendue dans la popup");
    assert.strictEqual(popupChip.dataset.short, "Valider pile", "résumé court identique dans la popup");
    assert.ok(popupChip.querySelector(".blobby-action-label").textContent.includes("validate_model_stack"),
        "identifiant technique conservé dans la popup aussi");
    // Les 40 résumés sont présents, aucun vide, dans les DEUX langues.
    panel.I18n.setLocale("en");
    let empty = 0;
    for (const name of tools) {
        const v = panel.I18n.t("bl.toolShort." + name);
        if (!v || v === "bl.toolShort." + name) empty++;
    }
    panel.I18n.setLocale("fr");
    assert.strictEqual(empty, 0, "aucun résumé vide en EN");
}
ok("(e) résumé + identifiant traversent le canal intacts (aucun résumé vide)");

console.log(`\n✅ Résumés courts d'outils (40, FR+EN, repli sur le nom) : ${n} groupes d'assertions PASSENT`);
process.exit(0);

// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — CARTE D'ERREUR (brique `HolafChatError`) + bouton « Réessayer ».
//
// Contrat verrouillé ici :
//   (A) un tour qui échoue affiche la CARTE de la brique à la place du texte
//       (« Désolé… ») : titre lisible + message réel, dans une bulle `system` ;
//   (B) SÛRETÉ : le message d'erreur peut venir du SERVEUR — il est ÉCHAPPÉ (le
//       HTML de la brique ne produit aucune balise à partir des données) ;
//   (C) PERSISTANCE INCHANGÉE : `{role, text: innerHTML}` + cap 50, marqueur
//       stable `data-blobby-error` ; et le contexte envoyé au modèle
//       (`_getRecentChatHistory`) ne contient JAMAIS la carte ;
//   (D) RESTAURATION : la carte revient en HTML (jamais ses balises en texte) ;
//   (E) REJEU : « Réessayer » relance le DERNIER message utilisateur SANS
//       dupliquer sa bulle, et la carte quitte le fil ET l'historique ;
//   (F) pendant un tour actif le bouton est INACTIF et un clic n'abandonne rien ;
//   (G) REPLI exact (texte historique) si la brique ne rend rien, et les trois
//       points d'échec passent bien par la carte (invariants statiques) ;
//   (H) MIROIR : la carte est publiée et s'affiche dans la fenêtre déportée,
//       SANS son bloc d'actions (la popup ne peut pas relancer un tour).
//
// Usage : node js/test_blobby_chat_error_card.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom indisponible), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { createPanel, createPopup, loadJsdomOrSkip, PACK_ROOT } from "./test_helpers/blobby_chat_dom.mjs";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

const JSDOM = await loadJsdomOrSkip("test_blobby_chat_error_card");
const panel = await createPanel(JSDOM, "test_blobby_chat_error_card");
const { Blobby, doc } = panel;
let chat = panel.chat;

// ── Canal de banc d'essai (rôle de la popup) : il porte l'ENVOI et la parité ──
const posted = [];
const realBC = globalThis.BroadcastChannel;
let stub = null;
globalThis.BroadcastChannel = class {
    constructor() { this.onmessage = null; stub = this; }
    postMessage(msg) { posted.push(msg); }
    close() {}
};
panel.win.open = () => ({ focus() {}, closed: false });
doc.getElementById("blobby-chat-mirror").click();
globalThis.BroadcastChannel = realBC;
assert.ok(stub, "canal de la fenêtre déportée créé (publication réelle dans les assertions)");

/** Envoi par la VOIE UNIQUE (celle de la popup) : bulle utilisateur + tour. */
const send = (text) => stub.onmessage({ data: { type: "send", text } });

// ── Fetch piloté : une « panne » par appel de flux ───────────────────────
//   readError : le corps du flux casse en cours de lecture → stream_network
//   http500   : le serveur répond un statut d'erreur HTTP → http_error
//   hold      : le flux reste ouvert (tour actif) pour tester le bouton inactif
//   ok        : réponse JSON non streamée (« Bonjour ! »)
const plans = [];
const streamCalls = [];
const enc = new TextEncoder();
const ndjson = (obj) => JSON.stringify(obj) + "\n";

function streamResponse(plan, signal) {
    let sent = false;
    // Le flux « hold » reste ouvert ; il n'est relâché QUE par l'abandon du
    // tour (comme un vrai fetch) — sinon le test attendrait indéfiniment.
    const waitAbort = (reject) => {
        const err = Object.assign(new Error("Aborted"), { name: "AbortError" });
        if (!signal) return;
        if (signal.aborted) { reject(err); return; }
        signal.addEventListener("abort", () => reject(err), { once: true });
    };
    const body = {
        getReader() {
            return {
                read() {
                    if (plan.kind === "hold") {
                        if (!sent) {
                            sent = true;
                            return Promise.resolve({ done: false, value: enc.encode(ndjson({ status: "start" }) + "\n") });
                        }
                        return new Promise((res, rej) => waitAbort(rej));   // connexion vivante
                    }
                    return Promise.reject(new Error("boom"));
                },
                cancel() { return Promise.resolve(); },
            };
        },
    };
    return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/x-ndjson" : null) },
        body,
        json: async () => ({}),
        text: async () => "",
    };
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

globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/api/keywords/llm-process/stream")) {
        const plan = plans.shift() || { kind: "ok" };
        streamCalls.push({ plan: plan.kind, body: init && init.body, signal: init && init.signal });
        if (plan.kind === "http500") return jsonResponse({ error: plan.error || "erreur serveur" }, plan.status || 500);
        if (plan.kind === "ok") return jsonResponse({ output: plan.output || "Bonjour !" });
        return streamResponse(plan, init && init.signal);
    }
    if (u.includes("/api/keywords/llm-process")) return jsonResponse({ output: "json-non-stream" });
    if (u.includes("/api/blobby/memory")) return jsonResponse({ results: [] });
    if (u.includes("/api/presets")) return jsonResponse([]);
    if (u.includes("/api/settings")) return jsonResponse({});
    return jsonResponse({});
};

const bubbles = (role) => [...chat.querySelectorAll(".blobby-msg")].filter((el) => el.dataset.role === role);
const cards = () => [...chat.querySelectorAll("[data-blobby-error]")];
const cardTitles = () => [...chat.querySelectorAll(".holaf-chat-error__title")].map((e) => e.textContent);
const retryBtn = (card) => card && card.querySelector("[data-blobby-error-action]");
const storedHistory = () => {
    const raw = localStorage.getItem("AIH_config");
    const cfg = raw ? JSON.parse(raw) : {};
    return (cfg.chatHistory && cfg.chatHistory.length) ? cfg.chatHistory
        : ((cfg.blobbyData && cfg.blobbyData.chatHistory) || []);
};

/* ══════════ (A) Un échec de flux affiche la CARTE (plus le texte) ═══════ */
console.log("(A) Échec de flux : la carte de la brique remplace le message texte");
{
    plans.push({ kind: "readError" });
    send("premier essai");
    for (let i = 0; i < 60 && !cards().length; i++) await tick(20);
    assert.strictEqual(bubbles("user").length, 1, "la bulle utilisateur est dans le fil");
    assert.strictEqual(cards().length, 1, "UNE carte d'erreur est affichée");
    const card = cards()[0];
    assert.strictEqual(card.getAttribute("data-blobby-error"), "stream_network",
        "code canonique conservé dans le marqueur stable");
    assert.ok(card.querySelector(".holaf-chat-error"), "la carte est bien celle de la brique");
    assert.ok(card.closest(".blobby-msg").dataset.role === "system", "elle vit dans une bulle `system`");
    assert.deepStrictEqual(cardTitles(), ["Connexion interrompue"], "titre traduit (i18n de l'hôte, pas le défaut anglais)");
    const message = card.querySelector(".holaf-chat-error__message").textContent;
    assert.ok(/Erreur réseau/.test(message), `le message RÉEL du tour est affiché : ${message}`);
    const btn = retryBtn(card);
    assert.ok(btn, "le bouton d'action est rendu");
    assert.strictEqual(btn.textContent, "Réessayer", "libellé traduit");
    assert.strictEqual(btn.disabled, false, "bouton ACTIF : le code est réessayable et un message est rejouable");
    assert.strictEqual(bubbles("blobby").filter((e) => /Désolé/.test(e.textContent)).length, 0,
        "plus aucun message « Désolé… » en texte brut");
}
ok("(A) carte d'erreur (titre + message réel + action) à la place du texte");

/* ══════════ (B) SÛRETÉ : message serveur échappé ═══════════════════════ */
console.log("(B) Le message d'erreur du SERVEUR est échappé (aucune balise, aucun handler)");
{
    const payload = '<img src=x onerror="window.__blobbyXss=1"> & <b>gras</b>';
    panel.win.__blobbyXss = 0;
    plans.push({ kind: "http500", error: payload });
    send("deuxieme essai");
    for (let i = 0; i < 60 && cards().length < 2; i++) await tick(20);
    assert.strictEqual(cards().length, 2, "une seconde carte est affichée");
    const card = cards()[1];
    assert.strictEqual(card.getAttribute("data-blobby-error"), "http_error", "code http_error");
    assert.deepStrictEqual(cardTitles().slice(1), ["Erreur du serveur"], "titre http_error traduit");
    assert.strictEqual(card.querySelectorAll("img").length, 0, "AUCUNE balise img créée depuis les données");
    assert.strictEqual(card.querySelectorAll("b").length, 0, "AUCUNE balise b créée depuis les données");
    const shown = card.querySelector(".holaf-chat-error__message").textContent;
    assert.ok(shown.includes(payload), "le message est affiché TELLE QUELLE (texte), sans interprétation");
    assert.strictEqual(card.innerHTML.includes("<img"), false, "le HTML de la carte ne contient pas la balise injectée");
    assert.ok(card.innerHTML.includes("&lt;img"), "elle est échappée en entités");
    assert.strictEqual(panel.win.__blobbyXss, 0, "aucun handler exécuté");
}
ok("(B) rendu sûr : message serveur échappé, aucune exécution");

/* ══════════ (C) Persistance inchangée + contexte du modèle propre ═══════ */
console.log("(C) `{role, text: innerHTML}` + cap 50, et le contexte du modèle ignore la carte");
{
    Blobby._saveChatHistory();
    const stored = storedHistory();
    assert.ok(Array.isArray(stored) && stored.length >= 2, "l'historique est écrit");
    const sysCards = stored.filter((m) => m.role === "system" && /data-blobby-error/.test(m.text || ""));
    assert.strictEqual(sysCards.length, 2, "les deux cartes sont persistées comme HTML dans des bulles `system`");
    const userEntries = stored.filter((m) => m.role === "user");
    assert.strictEqual(userEntries.length, 2, "les deux messages utilisateur sont persistés");
    assert.strictEqual(typeof userEntries[0].text, "string", "`text` reste le HTML de la bulle");
    assert.strictEqual(stored.every((m) => typeof m.role === "string" && typeof m.text === "string"), true,
        "format des entrées inchangé : {role, text}");
    assert.strictEqual(stored.length <= 50, true, "cap 50 respecté");
    // Ce que le MODÈLE voit : aucune trace de la carte (ni titre, ni bouton).
    const context = Blobby._getRecentChatHistory(50);
    assert.ok(context.includes("premier essai"), "les messages utilisateur sont dans le contexte");
    assert.strictEqual(/Connexion interrompue|Erreur du serveur|Réessayer/.test(context), false,
        "le contexte envoyé au modèle ne contient NI le titre, NI le bouton de la carte");
}
ok("(C) persistance HTML + cap 50 + contexte du modèle sans carte");

/* ══════════ (D) Restauration : la carte revient en HTML ════════════════ */
console.log("(D) Après rechargement, la carte est restaurée en HTML (pas en texte)");
{
    doc.querySelectorAll(".aih-dialog-root").forEach((e) => e.remove());
    Blobby._openChatModal();
    await tick(40);
    chat = doc.getElementById("blobby-chat-msgs");
    assert.ok(chat, "chat remonté");
    assert.strictEqual(cards().length, 2, "les deux cartes sont restaurées");
    const card = cards()[0];
    assert.ok(card.querySelector(".holaf-chat-error__title"), "le titre est un ÉLÉMENT (HTML interprété)");
    assert.strictEqual(/<div/.test(card.closest(".blobby-msg").textContent), false,
        "les balises ne sont pas affichées comme du texte brut");
    assert.strictEqual(retryBtn(card).disabled, false,
        "bouton actif : le texte de la bulle utilisateur suffit à rejouer (aucune pièce jointe)");
}
ok("(D) restauration en HTML + bouton recalculé");

/* ══════════ (E) Rejeu : pas de doublon, carte retirée du fil ET de l'historique ══ */
console.log("(E) « Réessayer » relance le dernier message utilisateur sans le dupliquer");
{
    const usersBefore = bubbles("user").length;
    const userTextBefore = bubbles("user").slice(-1)[0].textContent;
    const cardsBefore = cards().length;
    plans.push({ kind: "ok", output: "Bonjour !" });
    const btn = retryBtn(cards()[0]);
    btn.dispatchEvent(new panel.win.MouseEvent("click", { bubbles: true }));
    for (let i = 0; i < 60 && !bubbles("blobby").some((e) => /Bonjour/.test(e.textContent)); i++) await tick(20);
    const call = streamCalls[streamCalls.length - 1];
    assert.strictEqual(call.plan, "ok", "un NOUVEAU tour est lancé auprès du serveur");
    assert.ok(/"instruction":"premier essai"/.test(JSON.stringify(call.body)) || /premier essai/.test(JSON.stringify(call.body)),
        "le tour rejoue le DERNIER message utilisateur");
    assert.strictEqual(bubbles("user").length, usersBefore, "AUCUNE bulle utilisateur dupliquée");
    assert.strictEqual(bubbles("user").slice(-1)[0].textContent, userTextBefore, "la bulle d'origine est intacte");
    assert.strictEqual(cards().length, cardsBefore - 1, "la carte cliquée a quitté le fil");
    assert.ok(bubbles("blobby").some((e) => /Bonjour/.test(e.textContent)), "la réponse du rejeu est affichée");
    Blobby._saveChatHistory();
    const stored = storedHistory();
    assert.strictEqual(stored.filter((m) => /data-blobby-error/.test(m.text || "")).length, 1,
        "la carte retirée a aussi quitté l'HISTORIQUE (aucune accumulation)");
}
ok("(E) rejeu sans doublon + carte retirée du fil et de l'historique");

/* ══════════ (F) Pendant un tour actif : bouton inactif, clic sans effet ══ */
console.log("(F) Tour en cours : le bouton est inactif et un clic n'abandonne rien");
{
    plans.push({ kind: "readError" });
    send("troisieme essai");
    for (let i = 0; i < 60 && cards().length < 2; i++) await tick(20);
    assert.strictEqual(cards().length, 2, "une carte fraîche est affichée (tour terminé)");
    const btn = retryBtn(cards()[0]);
    assert.strictEqual(btn.disabled, false, "au repos, l'ancienne carte est réessayable");
    // Tour suivant MAINENU ouvert : la transition ➤ → ⏹ doit désactiver le bouton.
    plans.push({ kind: "hold" });
    send("quatrieme essai");
    for (let i = 0; i < 60 && !Blobby._turnActive(); i++) await tick(20);
    assert.strictEqual(Blobby._turnActive(), true, "un tour est en cours");
    assert.strictEqual(retryBtn(cards()[0]).disabled, true, "le bouton est DÉSACTIVÉ pendant le tour");
    await tick(80);   // la 1re requête du tour en cours est partie (bruit écarté)
    const before = bubbles("user").length;
    const callsBefore = streamCalls.length;
    retryBtn(cards()[0]).dispatchEvent(new panel.win.MouseEvent("click", { bubbles: true }));
    await tick(60);
    assert.strictEqual(Blobby._turnActive(), true, "le clic n'a PAS abandonné le tour en cours");
    assert.strictEqual(bubbles("user").length, before, "aucun envoi n'a été déclenché");
    assert.strictEqual(streamCalls.length, callsBefore, "aucun appel serveur supplémentaire");
    const lastBody = JSON.stringify(streamCalls[streamCalls.length - 1].body);
    assert.ok(/quatrieme essai/.test(lastBody), "le tour en cours est bien celui de l'utilisateur, pas un rejeu");
    Blobby._abortTurn();
    await tick(60);
    assert.strictEqual(Blobby._turnActive(), false, "tour clos (abandon de test)");
}
ok("(F) bouton inactif pendant le tour, clic sans effet (jamais un abandon déguisé)");

/* ══════════ (G) Repli + points d'échec couverts (invariants statiques) ══ */
console.log("(G) Repli texte exact si la brique ne rend rien + couverture des 3 échecs");
{
    const src = fs.readFileSync(path.join(PACK_ROOT, "js", "blobby_companion.js"), "utf8");
    assert.ok(/if \(!html\) return Blobby\._addChatMessage\(container, o\.role \|\| 'system', text\)/.test(src),
        "REPLI : sans HTML de carte, on ajoute le message texte historique tel quel");
    assert.ok(/try \{[\s\S]{0,600}HolafChatError\.renderErrorCard[\s\S]{0,700}\} catch \(e\) \{\s*return '';/.test(src),
        "la carte est rendue sous try/catch : une brique en échec ne casse pas le tour");
    // Une erreur SANS code (rejet de fetch remonté tel quel) reste RÉESSAYABLE.
    assert.ok(/function _blobbyNormalizedError[\s\S]{0,400}code: 'llm_error'/.test(src),
        "erreur non typée normalisée en llm_error (bouton Réessayer utilisable après une coupure)");
    // Les trois points d'échec d'un tour passent par la carte, avec leur texte en repli.
    const sites = [
        /_blobbyAddChatError\(container, toolErr, \{\s*role: 'blobby',\s*text: t\("bl\.sorry"/,
        /_blobbyAddChatError\(container, e, \{\s*role: 'blobby',\s*text: t\("bl\.sorry"/,
        /_blobbyAddChatError\(container, e, \{\s*role: 'system',\s*text: t\("bl\.error"\)/,
    ];
    for (const re of sites) assert.ok(re.test(src), `point d'échec couvert : ${re}`);
    // Aucun ancien affichage brut ne subsiste sur ces chemins.
    assert.strictEqual(/_addChatMessage\(container, 'blobby', t\("bl\.sorry"/.test(src), false,
        "plus aucun message d'erreur en texte brut sur les chemins de flux");
    // i18n : la carte n'a aucun libellé en dur, et FR/EN ont les mêmes clés.
    assert.ok(/t\('bl\.errCard\.retry'\)/.test(src), "libellé d'action via i18n");
    const strings = fs.readFileSync(path.join(PACK_ROOT, "js", "aih_strings.js"), "utf8");
    for (const key of ["bl.errCard.idle.title", "bl.errCard.network.title", "bl.errCard.http.title",
        "bl.errCard.llm.title", "bl.errCard.aborted.title", "bl.errCard.unknown.title",
        "bl.errCard.idle.msg", "bl.errCard.network.msg", "bl.errCard.http.msg",
        "bl.errCard.llm.msg", "bl.errCard.aborted.msg", "bl.errCard.unknown.msg",
        "bl.errCard.retry"]) {
        assert.strictEqual((strings.match(new RegExp('"' + key.replace(/\./g, "\\.") + '"\\s*:', "g")) || []).length, 2,
            `${key} définie exactement 2x (FR + EN)`);
    }
}
ok("(G) repli identique, trois points d'échec couverts, i18n FR/EN");

/* ══════════ (H) Miroir : carte publiée, sans bloc d'actions ════════════ */
console.log("(H) Fenêtre déportée : la carte est publiée et rendue, sans bouton mort");
{
    const cardMsg = posted.filter((m) => m && m.type === "message" && /data-blobby-error/.test(m.html || "")).pop();
    assert.ok(cardMsg, "la carte est publiée vers la fenêtre déportée");
    assert.ok(cardMsg.html.includes("holaf-chat-error__title"), "titre publié");
    assert.strictEqual(/holaf-chat-error__actions/.test(cardMsg.html), false,
        "bloc d'actions RETIRÉ de la copie (la popup ne peut pas relancer un tour)");
    assert.strictEqual(/data-blobby-error-action/.test(cardMsg.html), false, "aucun bouton inerte publié");
    // L'instantané (rechargement) porte la carte dans le fil.
    posted.length = 0;
    stub.onmessage({ data: { type: "hello" } });
    await tick();
    const snap = posted.filter((m) => m && m.type === "snapshot").pop();
    assert.ok(snap, "instantané produit");
    const item = (snap.items || []).find((it) => /data-blobby-error/.test(it.html || ""));
    assert.ok(item, "la carte est dans l'instantané du fil");
    assert.strictEqual(/holaf-chat-error__actions/.test(item.html), false, "toujours sans bloc d'actions");
    // Rendu réel dans la page de la popup (source unique de vérité : la route).
    const popup = createPopup(JSDOM);
    popup.send(snap);
    const rendered = popup.doc.querySelector("#msgs [data-blobby-error] .holaf-chat-error");
    assert.ok(rendered, "la carte est rendue dans la fenêtre déportée");
    assert.ok(rendered.querySelector(".holaf-chat-error__title"), "titre visible en popup");
    assert.strictEqual(popup.doc.querySelector("#msgs .holaf-chat-error__actions"), null,
        "aucun bouton (promesse morte) dans la fenêtre déportée");
    // La feuille partagée porte bien le style de la carte (panneau ET popup).
    const sheet = doc.getElementById("blobby-chat-css").textContent;
    assert.ok(/\.holaf-chat-error__retry\[disabled\]/.test(sheet), "le CSS de la brique est fondu dans la feuille unique");
    assert.strictEqual(popup.doc.getElementById("blobby-chat-css").textContent, sheet, "même feuille des deux côtés");
}
ok("(H) miroir : carte publiée et rendue, sans action (protocole inchangé)");

globalThis.BroadcastChannel = realBC;
console.log(`\n✅ Carte d'erreur + rejeu Blobby : ${n} groupes d'assertions PASSENT`);
process.exit(0);

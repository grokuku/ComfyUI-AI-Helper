// ─────────────────────────────────────────────────────────────────────────
// Blobby — outil `read_page` : du NAVIGATEUR jusqu'à Libry, sans nouvelle
// route dans le pack.
//
// Chaîne exercée ici :
//   dispatcher (2ᵉ barrière : web_forbidden)
//     → exec de read_page → remoteRequest("librarian/read", {POST})
//       → pont AIH (Bearer injecté) → backend AI-Helper (barrière webRead,
//         hors périmètre de ce fichier, testée côté pytest).
//
// Couverture :
//   1. case DÉCOCHÉE (défaut) : l'outil est ABSENT de getToolsForMode et le
//      dispatcher refuse `web_forbidden` SANS aucun appel réseau ;
//   2. case cochée : appel via remoteRequest sur le BON chemin, en POST, avec
//      le Bearer du pont et le corps {url[, offset][, limit]} ;
//   3. erreur Libry relayée avec SON code (web_blocked_url, rate_limited…) ;
//   4. `serverUrl` vide → échec EXPLICITE (jamais une requête relative) ;
//   5. parité i18n FR/EN stricte des clés `bl.web.*` + aucun emoji ;
//   6. URL / titre / texte TRONQUÉS dans le rendu (donnée non fiable bornée) ;
//   7. câblage du chat (case décochée par défaut, persistée, barrière passée
//      au filtrage ET au dispatcher) — vérifié dans la source, faute de jsdom.
//
// Mutants visés :
//   M5 outil présent alors que la case est décochée   → tests 1 / 7 ;
//   M6 `requiresWeb` ignoré par le filtre             → test 1 ;
//   M7 clé i18n FR seulement (parité cassée)          → test 5 ;
//   M8 final_url/title non tronqués dans le rendu     → test 6.
//
// Usage : node js/test_blobby_web_read.mjs   (aucune dépendance : pas de jsdom)
// Code de sortie : 0 = PASS, 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { getToolsForMode, dispatchToolCall, listTools } from "./blobby_tools.js";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const sourceUrl = (rel) => fileURLToPath(new URL(rel, import.meta.url));

// ── Bac à sable navigateur minimal (localStorage + fetch) ───────────────────
// Le pont AIH résout sa config dans localStorage("AIH_config") et émet via
// `fetch` : deux stubs suffisent, aucun DOM n'est nécessaire.
function installBrowserStubs(config) {
    const calls = [];
    globalThis.localStorage = {
        _data: config === null ? {} : { AIH_config: JSON.stringify(config) },
        getItem(k) { return this._data[k] === undefined ? null : this._data[k]; },
        setItem(k, v) { this._data[k] = String(v); },
        removeItem(k) { delete this._data[k]; },
    };
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init: init || {} });
        const payload = globalThis.__nextPayload
            || { ok: true, url: "https://example.com/page", final_url: "https://example.com/page",
                 title: "Exemple", text: "Texte de la page", total_chars: 16, truncated: false };
        const status = globalThis.__nextStatus || 200;
        return new Response(JSON.stringify(payload), {
            status,
            headers: { "content-type": "application/json" },
        });
    };
    return calls;
}

const CFG_OK = { serverUrl: "https://aih.example.com", apiKey: "aih_TEST_KEY" };

/* ══════════════ 1. Case décochée (défaut) : absent + refus ══════════════ */
console.log("1. Barrière web côté pack (défaut : décochée)");
{
    installBrowserStubs(CFG_OK);

    // (1ʳᵉ barrière) L'outil n'est PAS proposé au LLM.
    const namesOff = getToolsForMode("read", { webRead: false }).map((t) => t.function.name);
    const namesDefault = getToolsForMode("read").map((t) => t.function.name);
    assert.ok(!namesOff.includes("read_page"), "webRead=false : read_page ABSENT du schéma (M5/M6)");
    assert.ok(!namesDefault.includes("read_page"), "opts absents : read_page ABSENT (défaut sûr)");
    assert.ok(!getToolsForMode("active", { shellAccess: true }).map((t) => t.function.name).includes("read_page"),
        "webRead absent : read_page filtré même en mode Actif (barrière orthogonale au mode)");
    ok("case décochée : read_page absent de getToolsForMode (read ET active)");

    // Contrôle négatif : la case cochée le PROPOSE bien (sinon le test ci-dessus
    // passerait aussi si l'outil n'existait pas du tout).
    const namesOn = getToolsForMode("read", { webRead: true }).map((t) => t.function.name);
    assert.ok(namesOn.includes("read_page"), "webRead=true : read_page proposé");
    ok("contrôle négatif : case cochée → read_page proposé");

    // (2ᵉ barrière) Le dispatcher refuse SANS exécuter — donc ZÉRO requête.
    let remoteCalls = 0;
    const spy = () => { remoteCalls++; return Promise.resolve({ ok: true }); };
    const res = await dispatchToolCall("read_page", { url: "https://example.com" },
        { mode: "read", webRead: false, remoteRequest: spy });
    assert.strictEqual(res.ok, false, "refusé sans webRead");
    assert.strictEqual(res.code, "web_forbidden", "code web_forbidden");
    assert.strictEqual(remoteCalls, 0, "aucun appel réseau (remoteRequest jamais appelé)");
    assert.ok(typeof res.error === "string" && res.error.length > 0, "message d'erreur réinjectable");
    ok("case décochée : dispatcher → web_forbidden, zéro appel réseau");
}

/* ══════════════ 2. Case cochée : chemin, méthode, Bearer ══════════════ */
console.log("2. Case cochée : appel via remoteRequest (Bearer du pont)");
{
    const calls = installBrowserStubs(CFG_OK);

    const res = await dispatchToolCall("read_page",
        { url: "https://example.com/page", offset: 10, limit: 500 },
        { mode: "read", webRead: true });

    assert.strictEqual(res.ok, true, `succès attendu, obtenu ${JSON.stringify(res)}`);
    assert.strictEqual(calls.length, 1, "UNE requête émise");
    const sent = calls[0];
    assert.strictEqual(sent.url, "https://aih.example.com/api/librarian/read",
        "chemin distant exact : /api/librarian/read (aucune route pack)");
    assert.strictEqual(String(sent.init.method || "GET").toUpperCase(), "POST", "méthode POST");
    assert.strictEqual(sent.init.headers.Authorization, "Bearer aih_TEST_KEY", "Bearer du pont injecté");
    assert.deepStrictEqual(JSON.parse(sent.init.body), { url: "https://example.com/page", offset: 10, limit: 500 },
        "corps = {url, offset, limit} (contrat exact)");
    ok("case cochée : POST /api/librarian/read + Bearer + corps exact");

    // Corps minimal : ni offset ni limit inventés.
    calls.length = 0;
    await dispatchToolCall("read_page", { url: "https://example.com" }, { mode: "read", webRead: true });
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { url: "https://example.com" },
        "offset/limit absents ne sont pas envoyés");
    ok("corps minimal : url seule quand offset/limit sont absents");

    // Donnée marquée NON FIABLE pour le modèle.
    assert.strictEqual(res.data.untrusted, true, "le rendu porte untrusted:true (anti-injection)");
}

/* ══════════════ 3. Erreurs du backend relayées avec LEUR code ══════════════ */
console.log("3. Erreurs Libry relayées telles quelles");
{
    installBrowserStubs(CFG_OK);

    for (const [status, code] of [[403, "web_blocked_url"], [429, "rate_limited"],
        [503, "web_backend_auth"], [504, "fetch_timeout"], [415, "non_text_content"]]) {
        globalThis.__nextStatus = status;
        globalThis.__nextPayload = { ok: false, code: code, error: "message FR du backend" };
        const res = await dispatchToolCall("read_page", { url: "https://example.com" },
            { mode: "read", webRead: true });
        assert.strictEqual(res.ok, false, `HTTP ${status} doit échouer`);
        assert.strictEqual(res.code, code, `code relayé tel quel (attendu ${code}, obtenu ${res.code})`);
        assert.strictEqual(res.error, "message FR du backend", "message du backend conservé");
    }
    globalThis.__nextStatus = 200;
    globalThis.__nextPayload = null;

    // Défense en profondeur : un 200 avec {ok:false} n'est pas un succès.
    globalThis.__nextPayload = { ok: false, code: "web_disabled", error: "web désactivé sur le compte" };
    const soft = await dispatchToolCall("read_page", { url: "https://example.com" },
        { mode: "read", webRead: true });
    assert.strictEqual(soft.ok, false);
    assert.strictEqual(soft.code, "web_disabled", "un 200 {ok:false} reste un échec codé");
    ok("erreurs relayées : 403/429/503/504/415 + 200 {ok:false}");
}

/* ══════════════ 4. serverUrl vide → échec explicite ══════════════ */
console.log("4. serveur AIH non configuré");
{
    const calls = installBrowserStubs({ serverUrl: "", apiKey: "aih_TEST_KEY" });
    const res = await dispatchToolCall("read_page", { url: "https://example.com" },
        { mode: "read", webRead: true });
    assert.strictEqual(res.ok, false, "échec explicite sans serveur configuré");
    assert.ok(typeof res.error === "string" && /non configur/i.test(res.error),
        `message explicite attendu, obtenu ${JSON.stringify(res.error)}`);
    assert.strictEqual(calls.length, 0, "AUCUNE requête (jamais d'URL relative)");
    ok("serverUrl vide → échec explicite, zéro requête");
}

/* ══════════════ 5. i18n : parité FR/EN + aucun emoji ══════════════ */
console.log("5. i18n bl.web.* (parité stricte, aucun emoji)");
{
    const src = readFileSync(sourceUrl("./aih_strings.js"), "utf8");
    const cut = src.indexOf("const EN = {");
    assert.ok(cut > 0, "bloc EN localisé dans aih_strings.js");
    const frPart = src.slice(0, cut);
    const enPart = src.slice(cut);

    const keysOf = (part) => [...part.matchAll(/"(bl\.(?:web|toolErr\.web)[A-Za-z.]*)":/g)].map((m) => m[1]);
    const frKeys = keysOf(frPart);
    const enKeys = keysOf(enPart);

    assert.ok(frKeys.length >= 8, `clés bl.web.* présentes (${frKeys.length})`);
    const missingEn = frKeys.filter((k) => !enKeys.includes(k));
    const extraEn = enKeys.filter((k) => !frKeys.includes(k));
    assert.deepStrictEqual(missingEn, [], `clés FR sans traduction EN (M7) : ${missingEn.join(", ")}`);
    assert.deepStrictEqual(extraEn, [], `clés EN sans équivalent FR : ${extraEn.join(", ")}`);
    ok(`parité FR/EN OK : ${frKeys.length} clés, 0 manquante de chaque côté`);

    // Aucun emoji dans les libellés ajoutés (règle du pack : pas de ★ ni de
    // pictogramme ; les libellés d'action existants, plus anciens, sont hors
    // périmètre de ce test).
    const EMOJI = /[\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F000}-\u{1FAFF}\u{FE0F}]/u;
    const lines = [...frPart.split("\n"), ...enPart.split("\n")]
        .filter((l) => /"bl\.(?:web|toolErr\.web)[A-Za-z.]*":/.test(l));
    const withEmoji = lines.filter((l) => EMOJI.test(l));
    assert.deepStrictEqual(withEmoji, [], `emoji interdit dans les clés ajoutées : ${withEmoji.join(" | ")}`);
    ok(`aucun emoji dans les ${lines.length} entrées i18n ajoutées`);

    // La règle anti-injection est bien un texte dédié, présent dans les 2 langues.
    assert.ok(frKeys.includes("bl.web.promptOn") && enKeys.includes("bl.web.promptOn"),
        "consigne anti-injection présente en FR et EN");
}

/* ══════════════ 6. URL / titre / texte tronqués ══════════════ */
console.log("6. Rendu borné (URL, titre, texte)");
{
    installBrowserStubs(CFG_OK);
    const longUrl = "https://example.com/" + "a".repeat(900);
    const longTitle = "T".repeat(900);
    const longText = "x".repeat(20000);
    globalThis.__nextPayload = {
        ok: true,
        url: longUrl,
        final_url: longUrl + "?final=1",
        title: longTitle,
        text: longText,
        total_chars: 20000,
        truncated: false,
    };

    const res = await dispatchToolCall("read_page", { url: longUrl },
        { mode: "read", webRead: true });
    assert.strictEqual(res.ok, true);
    const d = res.data;
    assert.ok(d.url.length <= 301 && d.url.endsWith("…"), `url tronquée (len=${d.url.length}) (M8)`);
    assert.ok(d.final_url.length <= 301 && d.final_url.endsWith("…"), `final_url tronquée (len=${d.final_url.length}) (M8)`);
    assert.ok(d.title.length <= 201 && d.title.endsWith("…"), `title tronqué (len=${d.title.length}) (M8)`);
    assert.ok(d.text.length <= 6001 && d.text.endsWith("…"), `texte tronqué (len=${d.text.length})`);
    assert.strictEqual(d.truncated, true, "la troncature est signalée au modèle");
    // Le rendu complet doit rester sous TOOL_CONTENT_MAX (8000) : jamais de
    // JSON coupé au milieu par renderToolContent.
    assert.ok(JSON.stringify(d).length < 8000, `rendu sérialisé borné (${JSON.stringify(d).length})`);
    // Une action lisible pour le journal (titre borné aussi).
    assert.ok(typeof res.action === "string" && res.action.length < 260, "libellé d'action borné");
    ok("URL/final_url/titre/texte tronqués + truncated:true + rendu < 8000");

    globalThis.__nextPayload = null;
}

/* ══════════════ 7. Câblage du chat (source, sans jsdom) ══════════════ */
console.log("7. Câblage du chat (case décochée par défaut, persistée, propagée)");
{
    const src = readFileSync(sourceUrl("./blobby_companion.js"), "utf8");

    assert.ok(/webRead:\s*false/.test(src), "état initial webRead:false (case décochée par défaut) (M5)");
    assert.ok(/_blobbySaveWebRead\(v\)/.test(src), "persistance localStorage (blobbyWebRead)");
    assert.ok(/_blobbyLoadWebRead\(false\)/.test(src), "rechargement avec défaut FALSE");
    assert.ok(/webRead:\s*this\.getWebRead\(\)\s*\}\)/.test(src),
        "getToolsForMode reçoit webRead (1ʳᵉ barrière branchée) (M6)");
    assert.ok(/webRead:\s*self\.getWebRead\(\)/.test(src),
        "dispatch reçoit webRead (2ᵉ barrière branchée)");
    assert.ok(/blobby-chat-web-checkbox/.test(src), "case à cocher présente dans la barre du chat");
    assert.ok(/t\('bl\.web\.label'\)/.test(src), "libellé i18n de la case");
    assert.ok(/_initWebRead\(\)/.test(src), "état restauré au démarrage de l'extension");
    assert.ok(/code === 'web_forbidden'/.test(src), "refus web_forbidden affiché dans le chat");
    ok("chat : case décochée par défaut, persistée, propagée au filtre ET au dispatcher");

    // Aucune route pack nouvelle : le pack ne déclare aucun handler HTTP pour
    // read_page (l'outil ne parle qu'au backend AI-Helper via remoteRequest).
    const toolsSrc = readFileSync(sourceUrl("./blobby_tools.js"), "utf8");
    const readPageBlock = toolsSrc.slice(toolsSrc.indexOf('name: "read_page"'));
    const block = readPageBlock.slice(0, readPageBlock.indexOf("registerTool({"));
    assert.ok(block.includes('remote("librarian/read"'), "exec appelle remoteRequest('librarian/read')");
    assert.ok(!/\/aih\/blobby\/read|app\.route|fetch\(/.test(block), "aucune route pack ni fetch direct dans read_page");
    ok("aucune nouvelle route pack : read_page ne sort que par le pont AIH");

    // Le registre reste cohérent : read_page est un outil 'read' + requiresWeb.
    const tool = listTools().find((t) => t.name === "read_page");
    assert.ok(tool, "read_page enregistré");
    assert.strictEqual(tool.mode, "read", "mode read (lire n'est pas une mutation)");
    assert.strictEqual(tool.requiresWeb, true, "requiresWeb:true (barrière dédiée)");
    assert.deepStrictEqual(tool.schema.required, ["url"], "schéma minimal : url requis");
    assert.ok(tool.schema.properties.offset && tool.schema.properties.limit, "offset/limit optionnels déclarés");
    ok("registre : mode read, requiresWeb, schéma minimal {url requis, offset/limit optionnels}");
}

console.log(`\n✅ Blobby read_page (accès web en lecture) : TOUS LES TESTS PASSENT (${n} groupes d'assertions)`);

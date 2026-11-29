// ─────────────────────────────────────────────────────────────────────────
// Blobby — outil `download_file` : téléchargement exécuté DANS LE PACK
//
// Chaîne exercée ici (navigateur → pack Python → disque ComfyUI) :
//   dispatcher (2ᵉ barrière : web_forbidden)
//     → exec de download_file → HolafFetch (SAME-ORIGIN)
//       → POST /aih/blobby/download (barrière serveur `blobbyWebDownload`,
//         politique anti-SSRF, plafonds — testés côté pytest)
//
// Couverture :
//   1. cases DÉCOCHÉES (défaut) : outil ABSENT de getToolsForMode et dispatcher
//      refusant `web_forbidden` SANS aucun appel réseau ;
//   2. les DEUX drapeaux sont nécessaires (webRead ET webDownload) ;
//   3. case cochée : POST same-origin sur le BON chemin, corps exact
//      {url[, name]}, timeout supérieur au plafond serveur de 60 s ;
//   4. aucunn chemin, aucun plafond dans le schéma ni dans le corps ;
//   5. `app.refreshComboInNodes()` appelé APRÈS SUCCÈS seulement, jamais
//      bloquant, jamais en échec ;
//   6. réponse plate et courte (JSON < TOOL_CONTENT_MAX), `dir` = label ;
//   7. erreurs du pack relayées avec LEUR code (web_blocked_url, too_large…) ;
//   8. parité i18n FR/EN stricte des clés `bl.web.download*` + aucun emoji ;
//   9. câblage du chat (case + destination + publication vers le pack).
//
// Mutants visés :
//   M22 outil présent alors que la case est décochée   → tests 1 / 2 ;
//   M23 `requiresWeb` ignoré par le filtre             → test 2 ;
//   M24 `refreshComboInNodes` appelé sur échec         → test 5 ;
//   M25 parité i18n cassée (clé FR sans EN)            → test 8.
//
// Usage : node js/test_blobby_download.mjs   (aucune dépendance : pas de jsdom)
// Code de sortie : 0 = PASS, 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { getToolsForMode, dispatchToolCall, listTools } from "./blobby_tools.js";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const sourceUrl = (rel) => fileURLToPath(new URL(rel, import.meta.url));

const ORIGIN = "http://comfy.local:8188";

// ── Bac à sable navigateur minimal (window.location + fetch) ───────────────
function installBrowserStubs() {
    const calls = [];
    globalThis.window = {
        location: { origin: ORIGIN, protocol: "http:" },
    };
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init: init || {} });
        const payload = globalThis.__nextPayload || {
            ok: true, name: "abcdef0123456789.png", dir: "input", size: 1024,
            mime: "image/png", sha256: "a".repeat(64),
            final_url: "https://example.com/img.png", dedup: false,
        };
        const status = globalThis.__nextStatus || 200;
        return new Response(JSON.stringify(payload), {
            status,
            headers: { "content-type": "application/json" },
        });
    };
    return calls;
}

/** App spy de HolafFetch (injecté par ctx) : même contrat que la brique. */
function spyFetch(handler) {
    const calls = [];
    const api = {
        async request(url, opts) {
            calls.push({ url, opts: opts || {} });
            return handler(calls.length, url, opts || {});
        },
    };
    return { api, calls };
}

/* ═══════════ 1. Cases décochées (défaut) : absent + refus ═══════════ */
console.log("1. Barrière de téléchargement côté pack (défaut : décochée)");
{
    installBrowserStubs();

    const namesOff = getToolsForMode("active", { webRead: true, webDownload: false })
        .map((t) => t.function.name);
    assert.ok(!namesOff.includes("download_file"),
        "webDownload=false : download_file ABSENT du schéma (M22)");
    const namesDefault = getToolsForMode("active", { webRead: true })
        .map((t) => t.function.name);
    assert.ok(!namesDefault.includes("download_file"),
        "opts.webDownload absent : download_file ABSENT (défaut sûr)");
    ok("case décochée : download_file absent de getToolsForMode");

    // Contrôle négatif : les deux cases cochées le PROPOSENT (sinon le test
    // ci-dessus passerait aussi si l'outil n'existait pas du tout).
    const namesOn = getToolsForMode("active", { webRead: true, webDownload: true })
        .map((t) => t.function.name);
    assert.ok(namesOn.includes("download_file"), "les deux cases cochées : proposé");
    ok("contrôle négatif : webRead + webDownload ⇒ download_file proposé");

    // (2ᵉ barrière) dispatcher : refus SANS exécution → ZÉRO requête.
    let requests = 0;
    const api = { async request() { requests++; return { ok: true }; } };
    const res = await dispatchToolCall("download_file", { url: "https://example.com/a.png" },
        { mode: "active", webRead: true, webDownload: false, holafFetch: api, app: null });
    assert.strictEqual(res.ok, false, "refusé sans webDownload");
    assert.strictEqual(res.code, "web_forbidden", "code web_forbidden");
    assert.strictEqual(requests, 0, "aucun appel réseau (HolafFetch jamais appelé)");
    assert.ok(typeof res.error === "string" && res.error.length > 0, "message réinjectable");
    ok("case décochée : dispatcher → web_forbidden, zéro appel réseau");
}

/* ═══════════ 2. Les DEUX drapeaux (webRead ET webDownload) ═══════════ */
console.log("2. webRead ET webDownload sont tous deux nécessaires");
{
    installBrowserStubs();

    const onlyDownload = getToolsForMode("active", { webDownload: true })
        .map((t) => t.function.name);
    assert.ok(!onlyDownload.includes("download_file"),
        "webRead absent : download_file filtré (requiresWeb) (M23)");
    ok("webRead absent ⇒ download_file filtré même si webDownload est vrai (M23)");

    let requests = 0;
    const api = { async request() { requests++; return { ok: true }; } };
    const res = await dispatchToolCall("download_file", { url: "https://example.com/a.png" },
        { mode: "active", webDownload: true, holafFetch: api, app: null });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.code, "web_forbidden");
    assert.strictEqual(requests, 0, "aucun appel réseau sans webRead");
    ok("dispatcher : refus sans webRead, zéro appel réseau (M23)");

    // Le mode reste la 1ʳᵉ barrière : en Lecture seule, jamais proposé.
    const readMode = getToolsForMode("read", { webRead: true, webDownload: true })
        .map((t) => t.function.name);
    assert.ok(!readMode.includes("download_file"),
        "outil 'active' : absent en mode Lecture seule");
    const denied = await dispatchToolCall("download_file", { url: "https://example.com/a.png" },
        { mode: "read", webRead: true, webDownload: true, holafFetch: api, app: null });
    assert.strictEqual(denied.code, "mode_forbidden", "mode Actif exigé (écriture)");
    ok("mode Lecture seule : download_file absent puis mode_forbidden");
}

/* ═══════════ 3. Chemin, méthode et corps EXACTS (HolafFetch) ═══════════ */
console.log("3. Case cochée : POST same-origin via HolafFetch");
{
    const calls = installBrowserStubs();

    const res = await dispatchToolCall("download_file",
        { url: "  https://example.com/img.png  " },
        { mode: "active", webRead: true, webDownload: true, app: null });

    assert.strictEqual(res.ok, true, `succès attendu, obtenu ${JSON.stringify(res)}`);
    assert.strictEqual(calls.length, 1, "UNE requête émise (brique réelle + fetch stubbé)");
    const sent = calls[0];
    assert.strictEqual(sent.url, ORIGIN + "/aih/blobby/download",
        "same-origin : origine ComfyUI + /aih/blobby/download");
    assert.strictEqual(String(sent.init.method || "GET").toUpperCase(), "POST", "méthode POST");
    assert.deepStrictEqual(JSON.parse(sent.init.body), { url: "https://example.com/img.png" },
        "corps = {url} (URL nettoyée, aucun chemin, aucun plafond)");
    assert.strictEqual((sent.init.headers || {}).Authorization, undefined,
        "aucune authentification (le pack n'en a pas)");
    ok("case cochée : POST /aih/blobby/download + corps {url}");

    // Le timeout passé à la brique dépasse le plafond SERVEUR de 60 s : sinon
    // la brique couperait un téléchargement légitime (défaut HolafFetch = 30 s).
    {
        const { api, calls: spyCalls } = spyFetch(() => ({
            ok: true, name: "t.png", dir: "input", size: 1, mime: "image/png",
            sha256: "d".repeat(64), final_url: "https://example.com/t.png", dedup: false,
        }));
        await dispatchToolCall("download_file", { url: "https://example.com/t.png" },
            { mode: "active", webRead: true, webDownload: true, app: null, holafFetch: api });
        assert.ok(Number(spyCalls[0].opts.timeout || 0) > 60000,
            `timeout local > 60 s (obtenu ${spyCalls[0].opts.timeout})`);
        assert.strictEqual(spyCalls[0].url, ORIGIN + "/aih/blobby/download", "même chemin");
        assert.strictEqual(spyCalls[0].opts.method, "POST");
        ok("timeout local > 60 s et chemin same-origin (brique injectée)");
    }

    // name : préfixe optionnel, borné à 48 caractères.
    calls.length = 0;
    await dispatchToolCall("download_file",
        { url: "https://example.com/x.zip", name: "modele_" + "z".repeat(80) },
        { mode: "active", webRead: true, webDownload: true, app: null });
    const body = JSON.parse(calls[0].init.body);
    assert.deepStrictEqual(Object.keys(body).sort(), ["name", "url"], "contrat exact url/name");
    assert.strictEqual(body.name.length, 48, "name borné à 48 caractères côté outil");
    ok("name transmis comme préfixe borné à 48 caractères");

    // name vide/absent n'est jamais inventé.
    calls.length = 0;
    await dispatchToolCall("download_file", { url: "https://example.com/x.zip", name: "   " },
        { mode: "active", webRead: true, webDownload: true, app: null });
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), { url: "https://example.com/x.zip" },
        "name vide : aucun champ envoyé");
    ok("name vide : omis du corps");
}

/* ═══════════ 4. Aucun chemin / plafond côté client ═══════════ */
console.log("4. Le client ne peut ni choisir un dossier ni un plafond");
{
    const tool = listTools().find((t) => t.name === "download_file");
    assert.ok(tool, "download_file enregistré");
    assert.deepStrictEqual(Object.keys(tool.schema.properties).sort(), ["name", "url"],
        "schéma : url et name SEULEMENT");
    assert.deepStrictEqual(tool.schema.required, ["url"], "seule url est requise");
    assert.strictEqual(tool.mode, "active", "mode Actif (écriture sur disque)");
    assert.strictEqual(tool.requiresWeb, true, "requiresWeb:true");
    assert.strictEqual(tool.requiresDownload, true, "requiresDownload:true");

    const src = readFileSync(sourceUrl("./blobby_tools.js"), "utf8");
    const start = src.indexOf('name: "download_file"');
    assert.ok(start > 0, "bloc download_file localisé");
    const block = src.slice(start, src.indexOf("// ─── Exécution ('active'"));
    assert.ok(!/directory|max_bytes|max_total/.test(block),
        "aucun argument de dossier ou de plafond dans l'outil");
    assert.ok(block.includes("fetchApi.request("), "passe par HolafFetch (brique)");
    assert.ok(!/[^.\w]fetch\(/.test(block), "aucun fetch() direct dans l'outil");
    assert.ok(!/\/aih\/blobby\/download['"]\s*\+/.test(block), "URL construite depuis window.location.origin");
    ok("schéma minimal, mode active, requiresWeb+requiresDownload, aucun chemin/plafond");
}

/* ═══════════ 5. refreshComboInNodes : après succès SEULEMENT ═══════════ */
console.log("5. refreshComboInNodes après succès uniquement (M24)");
{
    installBrowserStubs();

    let refreshes = 0;
    const app = { async refreshComboInNodes() { refreshes++; } };

    const success = await dispatchToolCall("download_file", { url: "https://example.com/a.png" },
        { mode: "active", webRead: true, webDownload: true, app: app });
    assert.strictEqual(success.ok, true);
    assert.strictEqual(refreshes, 1, "combos rafraîchis APRÈS le succès");
    assert.strictEqual(success.data.combo_refreshed, true, "rafraîchissement rapporté");
    ok("succès : refreshComboInNodes appelé une fois");

    // Échec du pack : AUCUN rafraîchissement (M24).
    refreshes = 0;
    const { api } = spyFetch(() => { throw Object.assign(new Error("refus"), { data: { code: "web_blocked_url", error: "bloquée" } }); });
    const failure = await dispatchToolCall("download_file", { url: "http://10.0.0.1/a.png" },
        { mode: "active", webRead: true, webDownload: true, app: app, holafFetch: api });
    assert.strictEqual(failure.ok, false);
    assert.strictEqual(refreshes, 0, "aucun rafraîchissement sur échec (M24)");
    ok("échec : refreshComboInNodes JAMAIS appelé (M24)");

    // API absente : l'outil réussit quand même (jamais bloquant).
    const { api: api2 } = spyFetch(() => ({ ok: true, name: "x.png", dir: "input", size: 3, mime: "image/png", sha256: "b".repeat(64), final_url: "https://example.com/x.png", dedup: false }));
    const noApi = await dispatchToolCall("download_file", { url: "https://example.com/x.png" },
        { mode: "active", webRead: true, webDownload: true, holafFetch: api2, app: {} });
    assert.strictEqual(noApi.ok, true, "app sans refreshComboInNodes : succès conservé");
    assert.strictEqual(noApi.data.combo_refreshed, false, "non rafraîchi, signalé");
    ok("app sans refreshComboInNodes : succès conservé, combo_refreshed:false");
}

/* ═══════════ 6. Réponse plate, courte, dir = label ═══════════ */
console.log("6. Rendu plat et borné");
{
    installBrowserStubs();
    const longUrl = "https://example.com/" + "a".repeat(900);
    globalThis.__nextPayload = {
        ok: true, name: "deadbeefdeadbeef.webp", dir: "downloads", size: 2048,
        mime: "image/webp", sha256: "c".repeat(64), final_url: longUrl, dedup: true,
    };

    const res = await dispatchToolCall("download_file", { url: longUrl },
        { mode: "active", webRead: true, webDownload: true, app: null });
    assert.strictEqual(res.ok, true);
    const d = res.data;
    assert.strictEqual(d.saved, true);
    assert.strictEqual(d.name, "deadbeefdeadbeef.webp");
    assert.strictEqual(d.dir, "downloads", "dir = label serveur");
    assert.strictEqual(d.dedup, true);
    assert.ok(d.final_url.length <= 200, `final_url bornée (len=${d.final_url.length})`);
    assert.ok(JSON.stringify(d).length < 8000,
        `rendu sérialisé < 8000 (${JSON.stringify(d).length})`);
    assert.ok(typeof res.action === "string" && res.action.length < 260, "libellé d'action borné");
    // Aucun chemin absolu dans le rendu (label uniquement).
    assert.ok(!/\/tmp\/|\/home\/|\/projects\//.test(JSON.stringify(d)), "aucun chemin absolu");
    globalThis.__nextPayload = null;
    ok("rendu plat, final_url bornée, JSON < 8000, aucun chemin absolu");
}

/* ═══════════ 7. Erreurs du pack relayées avec LEUR code ═══════════ */
console.log("7. Erreurs du pack relayées telles quelles");
{
    installBrowserStubs();

    for (const [status, payload] of [
        [403, { ok: false, code: "web_forbidden", error: "téléchargement non autorisé" }],
        [403, { ok: false, code: "web_blocked_url", error: "adresse refusée" }],
        [413, { ok: false, code: "too_large", error: "trop gros" }],
        [507, { ok: false, code: "quota_exceeded", error: "quota" }],
        [415, { ok: false, code: "unsupported_encoding", error: "gzip" }],
        [422, { ok: false, code: "empty_body", error: "vide" }],
        [502, { ok: false, code: "http_error", error: "HTTP 404", status: 404 }],
        [504, { ok: false, code: "fetch_timeout", error: "délai" }],
    ]) {
        globalThis.__nextStatus = status;
        globalThis.__nextPayload = payload;
        const res = await dispatchToolCall("download_file", { url: "https://example.com/a.png" },
            { mode: "active", webRead: true, webDownload: true, app: null });
        assert.strictEqual(res.ok, false, `HTTP ${status} doit échouer`);
        assert.strictEqual(res.code, payload.code, `code relayé (attendu ${payload.code}, obtenu ${res.code})`);
        assert.strictEqual(res.error, payload.error, "message du pack conservé");
    }
    globalThis.__nextStatus = 200;
    globalThis.__nextPayload = null;

    // Défense en profondeur : un 200 avec {ok:false} n'est pas un succès.
    globalThis.__nextPayload = { ok: false, code: "write_failed", error: "écriture impossible" };
    const soft = await dispatchToolCall("download_file", { url: "https://example.com/a.png" },
        { mode: "active", webRead: true, webDownload: true, app: null });
    assert.strictEqual(soft.ok, false);
    assert.strictEqual(soft.code, "write_failed", "un 200 {ok:false} reste un échec codé");
    globalThis.__nextPayload = null;
    ok("erreurs relayées : 403/413/507/415/422/502/504 + 200 {ok:false}");
}

/* ═══════════ 8. i18n : parité FR/EN + aucun emoji ═══════════ */
console.log("8. i18n bl.web.download* (parité stricte, aucun emoji)");
{
    const src = readFileSync(sourceUrl("./aih_strings.js"), "utf8");
    const cut = src.indexOf("const EN = {");
    assert.ok(cut > 0, "bloc EN localisé");
    const frPart = src.slice(0, cut);
    const enPart = src.slice(cut);

    const keysOf = (part) =>
        [...part.matchAll(/"(bl\.(?:web\.download|web\.downloadDir|toolErr\.download|toolAct\.downloadFile)[A-Za-z.]*)":/g)]
            .map((m) => m[1]);
    const frKeys = keysOf(frPart);
    const enKeys = keysOf(enPart);

    assert.ok(frKeys.length >= 12, `clés FR présentes (${frKeys.length})`);
    assert.ok(frKeys.includes("bl.web.downloadLabel"), "libellé de la case");
    assert.ok(frKeys.includes("bl.web.downloadDir.input") && frKeys.includes("bl.web.downloadDir.downloads"),
        "les DEUX valeurs de l'enum de destination sont traduites");
    const missingEn = frKeys.filter((k) => !enKeys.includes(k));
    const extraEn = enKeys.filter((k) => !frKeys.includes(k));
    assert.deepStrictEqual(missingEn, [], `clés FR sans traduction EN (M25) : ${missingEn.join(", ")}`);
    assert.deepStrictEqual(extraEn, [], `clés EN sans équivalent FR : ${extraEn.join(", ")}`);
    ok(`parité FR/EN OK : ${frKeys.length} clés, 0 manquante de chaque côté (M25)`);

    const EMOJI = /[\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F000}-\u{1FAFF}\u{FE0F}]/u;
    const lines = [...frPart.split("\n"), ...enPart.split("\n")]
        .filter((l) => /"(bl\.(?:web\.download|web\.downloadDir|toolErr\.download|toolAct\.downloadFile)[A-Za-z.]*)":/.test(l));
    const withEmoji = lines.filter((l) => EMOJI.test(l));
    assert.deepStrictEqual(withEmoji, [], `emoji interdit dans les clés ajoutées : ${withEmoji.join(" | ")}`);
    ok(`aucun emoji dans les ${lines.length} entrées i18n ajoutées`);
}

/* ═══════════ 9. Câblage du chat (source, sans jsdom) ═══════════ */
console.log("9. Câblage du chat (case décochée, destination, publication)");
{
    const src = readFileSync(sourceUrl("./blobby_companion.js"), "utf8");

    assert.ok(/webDownload:\s*false/.test(src), "état initial webDownload:false (M22)");
    assert.ok(/_blobbySaveWebDownload\(v\)/.test(src), "persistance localStorage");
    assert.ok(/_blobbyLoadWebDownload\(false\)/.test(src), "rechargement avec défaut FALSE");
    assert.ok(/_blobbyPublishSetting\('blobbyWebDownload'/.test(src),
        "publication de la barrière serveur vers le pack (autorité)");
    assert.ok(/_blobbyPublishSetting\('blobbyDownloadDir'/.test(src),
        "publication de la destination (enum serveur)");
    assert.ok(/webDownload:\s*this\.getWebDownload\(\)\s*\}\)/.test(src),
        "getToolsForMode reçoit webDownload (1ʳᵉ barrière)");
    assert.ok(/webDownload:\s*self\.getWebDownload\(\)/.test(src),
        "dispatch reçoit webDownload (2ᵉ barrière)");
    assert.ok(/blobby-chat-download-checkbox/.test(src), "case à cocher présente");
    assert.ok(/blobby-chat-download-dir/.test(src), "select de destination présent");
    assert.ok(/t\('bl\.web\.downloadLabel'\)/.test(src), "libellé i18n de la case");
    assert.ok(/t\('bl\.web\.downloadDir\.input'\)/.test(src)
        && /t\('bl\.web\.downloadDir\.downloads'\)/.test(src),
        "les deux labels de destination sont câblés");
    assert.ok(/_initWebDownload\(\)/.test(src), "état restauré au démarrage");
    assert.ok(/_initDownloadDir\(\)/.test(src), "destination restaurée au démarrage");
    assert.ok(/code === 'web_forbidden'/.test(src), "refus web affiché dans le chat");
    assert.ok(/t\('bl\.web\.downloadRefused'\)/.test(src),
        "message de refus dédié au téléchargement (case distincte)");
    // La destination n'est JAMAIS un chemin libre : enum à deux valeurs.
    assert.ok(/setDownloadDir\(dir\)/.test(src) && /'\s*downloads'\s*:\s*'input'/.test(src) ||
        /\(dir === 'downloads'\) \? 'downloads' : 'input'/.test(src),
        "setDownloadDir normalise vers l'enum input|downloads");
    ok("chat : case décochée par défaut, destination enum, publication vers le pack");

    // Le pack DÉCIDE : l'outil ne contourne jamais la route (aucun accès disque
    // direct depuis le navigateur, aucune autre route).
    const toolsSrc = readFileSync(sourceUrl("./blobby_tools.js"), "utf8");
    const dlStart = toolsSrc.indexOf('name: "download_file"');
    const dlBlock = toolsSrc.slice(dlStart, toolsSrc.indexOf("// ─── Exécution ('active'"));
    assert.ok(!/aih\/blobby\/exec/.test(dlBlock), "download_file n'utilise pas la route shell");
    assert.ok(/\/aih\/blobby\/download/.test(dlBlock), "la seule route appelée est /aih/blobby/download");
}

console.log(`\n✅ Blobby download_file (téléchargement dans le pack) : TOUS LES TESTS PASSENT (${n} groupes d'assertions)`);

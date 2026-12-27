// ─────────────────────────────────────────────────────────────────────────
// BALAYAGE STATIQUE — aucun caractère DEVANAGARI parasite dans le pack.
//
// Historique : un résidu de texte devanagari (« जाये ») traînait dans le
// libellé du bouton « Extraire » du panneau gauche de la galerie
// (js/image_viewer/image_viewer_ui.js, bloc Actions, à côté d'« Injecter »).
// Introduit par erreur, il s'affichait comme un glyphe parasite devant
// « Extraire ». Ce banc verrouille sa disparition :
//   - le libellé du bouton Extract est EXACTEMENT `${t('iv.extract')}` ;
//   - aucun fichier du front (js/**, aih_frontend/**) ni les libellés
//     i18n FR/EN (js/aih_strings.js) ne contient de caractère de la plage
//     Unicode devanagari U+0900–U+097F ;
//   - un contrôle NÉGATIF synthétique prouve que le scanner DÉTECTE bien un
//     caractère devanagari (sinon le test serait vert à tort).
//
// Usage : node js/test_no_devanagari.mjs
// Code de sortie : 0 = PASS, 1 = FAIL. (Pas de jsdom requis.)
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACK = join(HERE, "..");

// Plage Unicode devanagari (U+0900–U+097F) : aucune raison légitime d'en
// trouver dans les sources ou les libellés de ce pack.
const DEVANAGARI = /[\u0900-\u097F]/;

/** Retourne les occurrences devanagari trouvées dans `src` (contrôle testable). */
export function scanDevanagari(src) {
    const hits = [];
    for (const [i, line] of String(src).split(/\r?\n/).entries()) {
        if (DEVANAGARI.test(line)) hits.push({ line: i + 1, text: line.trim().slice(0, 200) });
    }
    return hits;
}

// Fichiers front/pack à balayer : js/**/*.js, aih_frontend/**/*.js
// (hors briques vendor, helpers de test, node_modules, css et tests).
const SKIP_DIRS = new Set([
    "vendor", "minipaint_vendor", "test_helpers", "node_modules",
    "css", "__pycache__", ".git",
]);

function collectFiles(dir, exts, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) collectFiles(full, exts, out);
        else if (exts.some((e) => entry.name.endsWith(e)) && !entry.name.startsWith("test_")) out.push(full);
    }
    return out;
}

let n = 0;
const ok = (m) => { n++; console.log("  ✓ " + m); };

console.log("1. Contrôle NÉGATIF : le scanner détecte bien un caractère devanagari");
{
    const bad = '<button id="b"> \u091C\u093E\u092F\u0947 Extract</button>';
    const found = scanDevanagari(bad);
    assert.strictEqual(found.length, 1, "le scanner doit voir la ligne parasite");
    assert.strictEqual(scanDevanagari("texte français normal — ok").length, 0, "aucun faux positif sur du texte français");
    ok("un libellé synthétique pollué est bien signalé (scanner non vide)");
}

console.log("2. Le bouton « Extraire » de la galerie n'a plus de glyphe parasite");
{
    const ui = readFileSync(join(HERE, "image_viewer", "image_viewer_ui.js"), "utf8");
    const m = ui.match(/<button id="holaf-viewer-btn-extract"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(m, "le bouton holaf-viewer-btn-extract est introuvable dans image_viewer_ui.js");
    assert.strictEqual(m[1], "${t('iv.extract')}", "le libellé doit être exactement ${t('iv.extract')}, sans préfixe parasite");
    assert.deepStrictEqual(scanDevanagari(m[1]), [], "le libellé ne contient aucun caractère devanagari");
    ok("libellé du bouton Extract = ${t('iv.extract')} — aucun caractère parasite");
}

console.log("3. Balayage EXHAUSTIF des sources du pack (js/**, aih_frontend/**)");
{
    const files = [
        ...collectFiles(HERE, [".js", ".mjs"]),
        ...collectFiles(join(PACK, "aih_frontend"), [".js"]),
    ];
    assert.ok(files.length > 20, `trop peu de fichiers analysés : ${files.length}`);
    const violations = [];
    for (const f of files) {
        const hits = scanDevanagari(readFileSync(f, "utf8"));
        if (hits.length) violations.push({ file: relative(PACK, f), hits });
    }
    for (const v of violations) {
        for (const h of v.hits) console.error(`   ✗ ${v.file}:${h.line}: ${h.text}`);
    }
    assert.deepStrictEqual(violations, [], `${violations.length} fichier(s) contiennent encore des caractères devanagari`);
    ok(`${files.length} fichiers analysés — ZÉRO caractère devanagari`);
}

console.log("4. Les libellés i18n FR/EN (js/aih_strings.js) sont propres");
{
    const strings = readFileSync(join(HERE, "aih_strings.js"), "utf8");
    assert.deepStrictEqual(scanDevanagari(strings), [], "aih_strings.js ne doit contenir aucun caractère devanagari");
    // Non-régression : les libellés du bouton Extract existent toujours en FR et EN.
    assert.ok(strings.includes('"iv.extract": "Extraire"'), "libellé FR « Extraire » présent");
    assert.ok(strings.includes('"iv.extract": "Extract"'), "libellé EN « Extract » présent");
    ok("aih_strings.js propre ; libellés FR/EN « Extraire »/« Extract » intacts");
}

console.log(`\n✅ test_no_devanagari : ${n} groupes PASSENT`);

// Test P4 — le CONTRAT de galerie n'existe QU'UNE fois dans le pack.
// Usage : node js/test_iv_contract_vendor.mjs
//
// Le pack consomme la brique VENDUE `js/vendor/holaf/holaf-gallery.js`
// (installée par `scripts/holaf install gallery <dest>`, jamais éditée à la
// main). Ce test verrouille la BASCULE, c'est-à-dire l'absence de retour en
// arrière silencieux :
//   1. la brique vendue est EXACTEMENT celle de holaf-lib (sha256/octets) et sa
//      version est celle du manifest → MUTANT « vendor non propagé / périmé »
//      ⇒ ROUGE ;
//   2. aucun module du pack ne REDÉFINIT un symbole du contrat (boutons, tri) :
//      ils sont importés puis ré-exportes → MUTANT « BUTTON_SPECS local
//      réintroduit » ⇒ ROUGE. Seule exception DOCUMENTÉE : le littéral
//      `SORT_OPTIONS` de image_viewer_source.js, verrouillé par
//      tests/test_iv_list_sort.py (qui le lit dans la source) et contrôlé
//      ci-dessous contre la brique ;
//   3. parité de la LISTE des tris : littéral de l'hôte == brique vendue ==
//      liste publiée par le provider serveur (`REMOTE_SORT_VALUES`) → MUTANT
//      « vocabulaire de tri divergent » ⇒ ROUGE ;
//   4. aucun `if (source === 'local'|'remote')` dans le code du pack (règle du
//      contrat : l'UI dérive TOUT des capacités) → MUTANT « branchement sur
//      l'identité de la source » ⇒ ROUGE.
//
// Code de sortie : 0 = PASS, 2 = SKIP (jamais utilisé : aucune dépendance), 1 = FAIL.
import assert from "node:assert";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = join(HERE, "vendor", "holaf");
const BRICK = join(VENDOR_DIR, "holaf-gallery.js");
const MANIFEST = join(VENDOR_DIR, "holaf-manifest.json");
const LIB_DIR = "/projects/holaf-lib/js";

let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };

/* ── Helpers ─────────────────────────────────────────────────────────────── */

/**
 * Lignes de CODE : on écarte les lignes de commentaire (`//`, `*`, `/*`).
 * (Un vrai analyseur ne serait pas nécessaire ici : dans ces fichiers, les
 * définitions et les branchages sont en début de ligne ; en revanche les
 * commentaires CITENT du code — `if (source === 'remote')` — et ne doivent
 * jamais faire rougir un garde-fou statique.)
 * @param {string} src
 * @returns {string}
 */
function codeLines(src) {
    return src
        .split("\n")
        .filter((line) => {
            const t = line.trim();
            return t !== "" && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        })
        .join("\n");
}

/** Modules JS du PACK (hors briques vendues : on ne les édite jamais). */
function packModules() {
    const out = [];
    for (const dir of ["image_viewer", "."]) {
        const abs = join(HERE, dir);
        for (const f of readdirSync(abs)) {
            if (!/\.js$/.test(f)) continue;
            if (dir === "." && !/^(image_viewer_|holaf_image_viewer)/i.test(f)) continue;
            const rel = dir === "." ? f : `image_viewer/${f}`;
            out.push({ rel, src: readFileSync(join(abs, f), "utf8") });
        }
    }
    return out;
}

/* ══ 1. Brique vendue = brique de holaf-lib, version du manifest ═════════ */
console.log("1. Brique `gallery` vendue : identique à holaf-lib, version du manifest");
{
    const src = readFileSync(BRICK, "utf8");
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
    assert.ok(Object.prototype.hasOwnProperty.call(manifest, "gallery"),
        "holaf-manifest.json doit déclarer `gallery` (propagation via scripts/holaf)");

    const declared = manifest.gallery;
    const header = src.match(/Brique HolafGallery · version ([0-9]+\.[0-9]+\.[0-9]+)/);
    assert.ok(header, "en-tête de version introuvable dans la brique vendue");
    const exported = src.match(/export const VERSION = "([0-9]+\.[0-9]+\.[0-9]+)"/);
    assert.ok(exported, "constante VERSION introuvable dans la brique vendue");
    assert.strictEqual(header[1], declared,
        `manifest (${declared}) ≠ en-tête de la brique (${header[1]}) — vendor non propagé ?`);
    assert.strictEqual(exported[1], declared,
        `manifest (${declared}) ≠ VERSION exportée (${exported[1]})`);

    if (existsSync(join(LIB_DIR, "holaf-gallery.js"))) {
        const lib = readFileSync(join(LIB_DIR, "holaf-gallery.js"), "utf8");
        assert.strictEqual(src, lib,
            "la copie vendue n'est pas BYTE-IDENTIQUE à /projects/holaf-lib/js/holaf-gallery.js " +
            "(propager par `scripts/holaf upgrade gallery <dest>`, jamais à la main)");
        ok(`brique vendue byte-identique à holaf-lib et à la version du manifest (${declared})`);
    } else {
        ok(`holaf-lib introuvable : contrôle d'identité réduit à la version du manifest (${declared})`);
    }
}

/* ══ 1bis. Brique vendue `imageeditor` = brique de holaf-lib (P0) ════════ */
console.log("1bis. Brique `imageeditor` vendue : identique à holaf-lib, version du manifest");
{
    // La brique holaf-image-editor est un module PUR (aucun global) : elle est
    // vendue mais exposée par un adaptateur de l'hôte. La copie vendorée ne
    // doit JAMAIS être retouchée à la main → MUTANT M1 (identité non testée) :
    // une retouche de la copie vendue doit faire rougir CE contrôle.
    const EDITOR_BRICK = join(VENDOR_DIR, "holaf-image-editor.js");
    const src = readFileSync(EDITOR_BRICK, "utf8");
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
    assert.ok(Object.prototype.hasOwnProperty.call(manifest, "imageeditor"),
        "holaf-manifest.json doit déclarer `imageeditor` (propagation via scripts/holaf)");
    const declared = manifest.imageeditor;
    const header = src.match(/Brique HolafImageEditor · version ([0-9]+\.[0-9]+\.[0-9]+)/);
    assert.ok(header, "en-tête de version introuvable dans la brique image-editor vendue");
    assert.strictEqual(header[1], declared,
        `manifest (${declared}) ≠ en-tête de la brique image-editor (${header[1]})`);
    if (existsSync(join(LIB_DIR, "holaf-image-editor.js"))) {
        const lib = readFileSync(join(LIB_DIR, "holaf-image-editor.js"), "utf8");
        assert.strictEqual(src, lib,
            "la copie vendue de holaf-image-editor.js n'est pas BYTE-IDENTIQUE à " +
            "holaf-lib/js/holaf-image-editor.js (propager par `scripts/holaf install imageeditor`, jamais à la main)");
        ok(`brique imageeditor byte-identique à holaf-lib et à la version du manifest (${declared})`);
    } else {
        ok(`holaf-lib introuvable : contrôle imageeditor réduit à la version du manifest (${declared})`);
    }
}

/* ══ 2. Aucune redéfinition locale d'un symbole du contrat ════════════════ */
console.log("2. Aucune copie locale des symboles du contrat (boutons, tri)");
{
    const modules = packModules();
    // Symboles qui doivent VENIR de la brique (import + ré-export seulement).
    const FORBIDDEN = [
        ["BUTTON_SPECS", /export\s+const\s+BUTTON_SPECS\b/],
        ["DEFAULT_SORT", /export\s+const\s+DEFAULT_SORT\b/],
        ["deriveButtons", /export\s+function\s+deriveButtons\b|(?:const|let|var)\s+deriveButtons\s*=/],
        ["itemAllowsButton", /export\s+function\s+itemAllowsButton\b|(?:const|let|var)\s+itemAllowsButton\s*=/],
        ["resolveSort", /export\s+function\s+resolveSort\b|(?:const|let|var)\s+resolveSort\s*=/],
        ["sortChoices", /export\s+function\s+sortChoices\b|(?:const|let|var)\s+sortChoices\s*=/],
        ["_sortOptionsOf", /function\s+_sortOptionsOf\b|(?:const|let|var)\s+_sortOptionsOf\s*=/],
        ["normalizeCapabilities", /export\s+function\s+normalizeCapabilities\b/],
    ];
    const offenders = [];
    for (const { rel, src } of modules) {
        const code = codeLines(src);
        for (const [name, re] of FORBIDDEN) {
            if (re.test(code)) offenders.push(`${rel} : ${name}`);
        }
    }
    assert.deepStrictEqual(offenders, [],
        "symbole(s) du contrat redéfinis localement (importer depuis ../vendor/holaf/holaf-gallery.js) : " +
        offenders.join(", "));

    // Le littéral `SORT_OPTIONS` : UNE seule définition, dans image_viewer_source.js.
    const sortDefs = modules
        .filter(({ src }) => /export\s+const\s+SORT_OPTIONS\s*=/.test(codeLines(src)))
        .map(({ rel }) => rel);
    assert.deepStrictEqual(sortDefs, ["image_viewer/image_viewer_source.js"],
        "le littéral SORT_OPTIONS ne doit exister QUE dans image_viewer_source.js " +
        "(verrouillé par tests/test_iv_list_sort.py) ; trouvé : " + sortDefs.join(", "));

    // …et l'import de la brique doit être réellement présent.
    const source = readFileSync(join(HERE, "image_viewer", "image_viewer_source.js"), "utf8");
    const imported = source.match(/import\s*\{([\s\S]*?)\}\s*from\s*'\.\.\/vendor\/holaf\/holaf-gallery\.js'/);
    assert.ok(imported, "image_viewer_source.js doit importer la brique vendue");
    for (const name of ["BUTTON_SPECS", "deriveButtons", "itemAllowsButton"]) {
        assert.ok(imported[1].includes(name),
            `${name} doit être importé de la brique vendue (plus de copie locale)`);
    }

    // MIRROIRS CONNUS, TOLÉRÉS ET ÉPINGLÉS (un seul fichier chacun) :
    //  - `normalizeItem` (provider serveur) : MAPPING DE TRANSPORT
    //    `_media_json` → shape d'item du pack. Elle émet `server_status` (et non
    //    `status`/`source_id` comme le contrat) et c'est `server_status` que
    //    `js/test_iv_remote_source.mjs:140` épingle : la remplacer par celle du
    //    contrat changerait le shape consommé par le rendu (hors périmètre P4).
    //  - `buttonEnabled` (registry) : composition `bouton → capacités de la
    //    source ACTIVE`, absente du contrat.
    // Épingler le fichier interdit une SECONDE copie ailleurs.
    const PINNED = {
        normalizeItem: "image_viewer/image_viewer_source_remote.js",
    };
    for (const [name, file] of Object.entries(PINNED)) {
        const def = new RegExp(`export\\s+function\\s+${name}\\b`);
        const defs = modules
            .filter(({ src }) => def.test(codeLines(src)))
            .map(({ rel }) => rel);
        assert.deepStrictEqual(defs, [file],
            `${name} doit être défini UNIQUEMENT dans ${file} (mirroir de transport épinglé) ; trouvé : ` +
            defs.join(", "));
    }
    ok(`${modules.length} modules du pack : aucun symbole du contrat redéfini hors brique ` +
       `(mirroirs épinglés : ${Object.keys(PINNED).join(", ")})`);
}

/* ══ 3. Parité de la LISTE des tris : hôte ↔ brique ↔ provider serveur ═══ */
console.log("3. Parité du vocabulaire de tri (littéral hôte ↔ brique ↔ provider)");
{
    const { SORT_OPTIONS, DEFAULT_SORT, resolveSort, sortChoices } =
        await import("./image_viewer/image_viewer_source.js");
    const { REMOTE_SORT_VALUES } = await import("./image_viewer/image_viewer_source_remote.js");
    const brick = await import("./vendor/holaf/holaf-gallery.js");

    assert.deepStrictEqual(SORT_OPTIONS.slice(), brick.SORT_OPTIONS.slice(),
        `littéral hôte ≠ brique vendue — hôte=${SORT_OPTIONS} brique=${brick.SORT_OPTIONS}`);
    assert.deepStrictEqual(REMOTE_SORT_VALUES.slice(), brick.SORT_OPTIONS.slice(),
        "le provider serveur doit publier la liste de la BRIQUE (pas une copie)");
    assert.strictEqual(DEFAULT_SORT, brick.DEFAULT_SORT, "défaut de tri : celui du contrat");

    // Les fonctions sont CELLES du contrat (identité de référence, pas un miroir).
    assert.strictEqual(resolveSort, brick.resolveSort,
        "resolveSort doit ÊTRE la fonction de la brique (ré-export, pas une copie)");
    assert.strictEqual(sortChoices, brick.sortChoices,
        "sortChoices doit ÊTRE la fonction de la brique (ré-export, pas une copie)");
    ok(`6 tris identiques : littéral hôte == brique == provider serveur (${SORT_OPTIONS.length})`);
}

/* ══ 4. Aucun branchement sur l'IDENTITÉ de la source ═════════════════════ */
console.log("4. Aucun `if (source === 'local' | 'remote' | 'online')` dans le pack");
{
    const re = /(?:source|src|provider|_activeId|activeId|id)\s*[!=]==\s*['"](?:local|remote|online)['"]/;
    const offenders = [];
    for (const { rel, src } of packModules()) {
        codeLines(src).split("\n").forEach((line) => {
            if (re.test(line)) offenders.push(`${rel} : ${line.trim().slice(0, 80)}`);
        });
    }
    assert.deepStrictEqual(offenders, [],
        "l'UI doit dériver ses boutons des CAPACITÉS, jamais de l'identité de la source : " +
        offenders.join(", "));
    ok("aucun test d'identité de source dans le code du pack");
}

console.log(`\n✅ test_iv_contract_vendor : ${n} groupes PASSENT`);

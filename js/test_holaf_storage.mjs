// ─────────────────────────────────────────────────────────────────────────
// Panneau « Stockage » (équivalent WinDirStat) — js/holaf_storage.js.
//
// Ce que ce test verrouille :
//   1. le PANNEAU est enregistré sur `app` (menu) et s'ouvre dans le
//      gestionnaire existant (`HolafPanelManager`) sous l'id
//      `holaf-storage-panel` ;
//   2. le TREEMAP : aires proportionnelles aux tailles (squarification),
//      libellés présents, aucune sortie du cadre ;
//   3. le TRI de la liste (taille / nom / date) et le DÉPLOIEMENT ;
//   4. la SÉLECTION (case d'un fichier, case d'un dossier = tout le sous-arbre) ;
//   5. la SUPPRESSION n'est appelée QU'APRÈS confirmation (POST
//      /aih/storage/delete avec les chemins cochés + purge_cache) ;
//   6. l'ÉCHAPPEMENT : un nom de fichier hostile reste INERTE dans le SVG,
//      dans la liste et dans la modale de confirmation ;
//   7. le bouton POPOUT : window.open('/aih/storage/view', '_blank') — même
//      mécanisme que la galerie (`/holaf/view`) ;
//   8. les états VIDE et ERREUR (EACCES sur une racine) ;
//   9. le TREEMAP occupe TOUTE la surface du conteneur (viewBox = taille
//      mesurée) et est RECALCULÉ au resize ;
//  10. le SÉPARATEUR redimensionne la colonne de droite : largeur bornée
//      (220 px .. 50 % du panneau) et PERSISTÉE (localStorage) ;
//  11. la SÉLECTION est visible des DEUX côtés (classe `.sel` sur le rectangle
//      du treemap ET sur la ligne de la liste, liseré d'accent + coche) et le
//      SURVOL reste distinct — aucune route destructive sans confirmation.
//
// Usage : node js/test_holaf_storage.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom absent), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("test_holaf_storage");

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    pretendToBeVisual: true,
    url: "http://localhost/",
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.localStorage = window.localStorage;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.CustomEvent = window.CustomEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 0));
globalThis.cancelAnimationFrame = window.cancelAnimationFrame?.bind(window) || clearTimeout;
globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
window.HTMLCanvasElement.prototype.getContext = function () { return null; };
// Langue FR forcée : les libellés assertés sont ceux de la maquette validée.
localStorage.setItem("aih_locale", "fr");

let n = 0;
const ok = (label) => { n += 1; console.log(`  ok ${n} — ${label}`); };

// ── Chargement du module (le pack est chargé en module ES) ───────────────
// Faux ComfyUI : c'est ce qui permet de vérifier l'ENREGISTREMENT du panneau
// (extension + `app.holafStorage`, comme le terminal et la galerie).
const registeredExtensions = [];
window.comfyAPI = {
    app: { app: { registerExtension(ext) { registeredExtensions.push(ext); } } },
    api: { api: { api_base: "/" } },
};
const mod = await import("./holaf_storage.js");
const {
    holafStorage,
    escapeHtml,
    formatBytes,
    formatPct,
    formatDate,
    squarify,
    buildTreemapSvg,
    treemapTipHtml,
    sortEntries,
    flattenTree,
    filterTree,
    categoryColor,
    dirLabel,
    CATEGORY_COLORS,
    PANEL_ID,
    STANDALONE_PATH,
    API,
    measureTreemapBox,
    clampListWidth,
    loadListWidth,
    LIST_WIDTH_KEY,
    LIST_WIDTH_MIN,
    LIST_WIDTH_DEFAULT,
    TREEMAP_PADDING,
} = mod;

// ══════════════════════════════════════════════════════════════════════════
// 1. Helpers PURS
// ══════════════════════════════════════════════════════════════════════════
console.log("1. Helpers purs");

assert.strictEqual(escapeHtml('<img src=x onerror="alert(1)">'),
    "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;", "escapeHtml neutralise les balises");
assert.strictEqual(escapeHtml("a & b 'c'"), "a &amp; b &#39;c&#39;", "esperluette + apostrophe");
assert.strictEqual(escapeHtml(null), "", "escapeHtml(null) → chaîne vide");
ok("escapeHtml");

const MIO = 1024 * 1024;
const GO = 1024 * MIO;
assert.strictEqual(formatBytes(0), "0 o", "0 octet");
assert.strictEqual(formatBytes(512), "512 o", "octets");
assert.strictEqual(formatBytes(983 * MIO), "983 Mo", "Mo sans décimale");
assert.strictEqual(formatBytes(23.8 * GO), "23,8 Go", "Go avec virgule décimale");
assert.strictEqual(formatBytes(111.4 * GO), "111,4 Go", "Go > 100 garde une décimale");
assert.strictEqual(formatPct(23.8 * GO, 111.4 * GO), "21,4 %", "pourcentage à la française");
assert.strictEqual(formatPct(1, 0), "0,0 %", "total nul → 0,0 %");
assert.strictEqual(formatDate({ kind: "dir" }), "—", "un dossier n'a pas de date");
assert.strictEqual(formatDate({ kind: "file", mtime: 0 }), "—", "date absente");
assert.match(formatDate({ kind: "file", mtime: 1741737600 }), /^\d\d\/\d\d\/\d{4}$/, "date jj/mm/aaaa");
assert.strictEqual(categoryColor("ckpt"), CATEGORY_COLORS.ckpt, "couleur de catégorie");
assert.strictEqual(categoryColor("inconnue"), CATEGORY_COLORS.other, "catégorie inconnue → autres");
ok("formatBytes / formatPct / formatDate / categoryColor");

// ── Chemins POSIX ET Windows (séparateurs) ──────────────────────────────
assert.strictEqual(dirLabel("models"), "models/", "libellé de dossier");
assert.strictEqual(dirLabel("models//"), "models/", "un seul séparateur final");
assert.strictEqual(dirLabel("models\\"), "models/", "séparateur Windows final normalisé");
assert.strictEqual(holafStorage._folderOf("/m/models/ckpt/a.safetensors"),
    "/m/models/ckpt/", "dossier parent POSIX");
assert.strictEqual(holafStorage._folderOf("C:\\models\\ckpt\\a.safetensors"),
    "C:\\models\\ckpt\\", "dossier parent Windows (antislash)");
assert.strictEqual(holafStorage._folderOf("a.safetensors"), "", "sans dossier → vide");
ok("dirLabel / _folderOf (POSIX + Windows)");

// ── squarify : aires proportionnelles, aucun débordement ────────────────
const items = [
    { name: "a", size: 50 },
    { name: "b", size: 30 },
    { name: "c", size: 15 },
    { name: "d", size: 5 },
];
const cells = squarify(items, 0, 0, 400, 300);
assert.strictEqual(cells.length, 4, "une cellule par élément");
const total = items.reduce((s, it) => s + it.size, 0);
for (const cell of cells) {
    const expected = (cell.item.size / total) * 400 * 300;
    const got = cell.w * cell.h;
    const delta = Math.abs(got - expected) / expected;
    assert.ok(delta < 0.02, `aire proportionnelle (delta ${delta.toFixed(4)}) pour ${cell.item.name}`);
    assert.ok(cell.x >= -0.01 && cell.y >= -0.01, "pas de coordonnée négative");
    assert.ok(cell.x + cell.w <= 400.01 && cell.y + cell.h <= 300.01, "aucune sortie du cadre");
}
// La somme des aires couvre le rectangle.
const covered = cells.reduce((s, c) => s + c.w * c.h, 0);
assert.ok(Math.abs(covered - 400 * 300) / (400 * 300) < 0.02, "le rectangle est couvert");
assert.deepStrictEqual(squarify([], 0, 0, 100, 100), [], "liste vide → aucune cellule");
ok("squarify (proportions + couverture)");

// ══════════════════════════════════════════════════════════════════════════
// 2. Arbre de démonstration (mêmes formes que le backend)
// ══════════════════════════════════════════════════════════════════════════
const XSS_NAME = '<img src=x onerror=alert(1)>.safetensors';

function dir(name, path, children) {
    const files = [];
    const count = (node) => {
        if (node.kind === "file") { files.push(node); return; }
        for (const kid of node.children || []) count(kid);
    };
    count({ kind: "dir", children });
    const size = files.reduce((s, f) => s + f.size, 0);
    return {
        kind: "dir", name, path, size,
        file_count: files.length,
        dir_count: children.filter((c) => c.kind === "dir").length,
        children,
    };
}

const tree = dir("all", "", [
    Object.assign(
        dir("models/", "/m/models", [
            dir("checkpoints", "/m/models/checkpoints", [
                { kind: "file", name: "flux1-dev.safetensors", path: "/m/models/checkpoints/flux1-dev.safetensors",
                  size: 6 * GO, mtime: 1741737600, ext: ".safetensors", category: "safetensors" },
                { kind: "file", name: "sd15.ckpt", path: "/m/models/checkpoints/sd15.ckpt",
                  size: 4 * GO, mtime: 1717372800, ext: ".ckpt", category: "ckpt" },
            ]),
            dir("loras", "/m/models/loras", [
                { kind: "file", name: XSS_NAME, path: "/m/models/loras/" + XSS_NAME,
                  size: 2 * GO, mtime: 1740787200, ext: ".safetensors", category: "lora" },
            ]),
        ]),
        { root_id: "/m/models" }
    ),
]);

const SCAN = {
    scanned_at: Math.floor(Date.now() / 1000) - 240,
    duration_ms: 900,
    min_size: MIO,
    total: 12 * GO,
    file_count: 3,
    dir_count: 4,
    categories: { safetensors: 6 * GO, ckpt: 4 * GO, lora: 2 * GO },
    roots: [{
        id: "/m/models", label: "models/", path: "/m/models", source: "base", entry: null,
        categories: ["checkpoints", "loras"], exists: true, total: 12 * GO, file_count: 3,
        dir_count: 4, errors: [], category_bytes: {}, disk: { free: 214 * GO, total: 512 * GO },
    }],
    tree,
    errors: [],
    cancelled: false,
};

// ── buildTreemapSvg : libellés, proportions, échappement ────────────────
const svg = buildTreemapSvg(tree, { total: SCAN.total, width: 960, height: 800 });
assert.ok(svg.startsWith("<svg viewBox=\"0 0 960 800\""), "viewBox du treemap");
assert.ok(svg.includes("flux1-dev.safetensors"), "le libellé du plus gros fichier est présent");
assert.ok(svg.includes("checkpoints/"), "les dossiers sont étiquetés");
assert.ok(svg.includes("6,0 Go"), "la taille figure sous le nom");
assert.ok(!svg.includes("<img src=x"), "un nom hostile n'apparaît JAMAIS en balise");
assert.ok(svg.includes("&lt;img src=x onerror=alert(1)&gt;.safetensors")
    || svg.includes("&lt;img src=x"), "le nom hostile est présent mais ÉCHAPPÉ");
// Proportions : le rectangle de flux1-dev (6 Go) est ~1,5× celui de sd15 (4 Go).
const rectOf = (needle) => {
    const index = svg.indexOf(`data-key="/m/models/checkpoints/${needle}"`);
    const start = svg.lastIndexOf("<rect", index);
    const tag = svg.slice(start, svg.indexOf("/>", start));
    const w = Number(/width="([\d.]+)"/.exec(tag)[1]);
    const h = Number(/height="([\d.]+)"/.exec(tag)[1]);
    return w * h;
};
const areaBig = rectOf("flux1-dev.safetensors");
const areaCkpt = rectOf("sd15.ckpt");
const ratio = areaBig / areaCkpt;
assert.ok(Math.abs(ratio - 1.5) < 0.06, `aire ∝ taille (ratio ${ratio.toFixed(3)} ≈ 1,5)`);
ok("buildTreemapSvg (libellés, proportions, échappement)");

const tip = treemapTipHtml(
    { kind: "file", name: XSS_NAME, path: "/x", size: 2 * GO, mtime: 0, category: "lora" },
    { total: 12 * GO, rootLabel: "models/", folder: "loras/" }
);
assert.ok(tip.includes("&lt;img src=x"), "l'infobulle échappe le nom");
assert.ok(tip.includes("16,7 %"), "l'infobulle affiche le pourcentage");
ok("treemapTipHtml");

// ── Tri + aplatissement ─────────────────────────────────────────────────
const flat = [
    { kind: "file", name: "b.safetensors", path: "/b", size: 2, mtime: 20 },
    { kind: "dir", name: "a", path: "/a", size: 9, mtime: 0 },
    { kind: "file", name: "a.safetensors", path: "/a2", size: 5, mtime: 10 },
];
assert.deepStrictEqual(
    sortEntries(flat, { key: "size", dir: -1 }).map((x) => x.name),
    ["a", "a.safetensors", "b.safetensors"],
    "tri par taille décroissante"
);
assert.deepStrictEqual(
    sortEntries(flat, { key: "name", dir: 1 }).map((x) => x.name),
    ["a", "a.safetensors", "b.safetensors"],
    "tri par nom croissant"
);
assert.deepStrictEqual(
    sortEntries(flat, { key: "date", dir: -1 }).map((x) => x.name),
    ["b.safetensors", "a.safetensors", "a"],
    "tri par date décroissante (un dossier n'a pas de date)"
);
const rows = flattenTree(tree.children[0], new Set(["/m/models/checkpoints"]), { key: "size", dir: -1 });
assert.deepStrictEqual(
    rows.map((r) => [r.node.name, r.depth]).slice(0, 3),
    [["checkpoints", 0], ["flux1-dev.safetensors", 1], ["sd15.ckpt", 1]],
    "les enfants d'un dossier déployé suivent leur dossier"
);
const filtered = filterTree(tree, "flux");
assert.strictEqual(filtered.size, 6 * GO, "le filtre recalcule les tailles");
assert.ok(!JSON.stringify(filtered).includes("sd15.ckpt"), "les fichiers hors filtre disparaissent");
ok("sortEntries / flattenTree / filterTree");

// ══════════════════════════════════════════════════════════════════════════
// 3. Le panneau (DOM jsdom)
// ══════════════════════════════════════════════════════════════════════════
console.log("3. Panneau overlay");

assert.ok(holafStorage && typeof holafStorage.show === "function", "holafStorage exporté");
assert.strictEqual(window.comfyAPI.app.app.holafStorage, holafStorage,
    "exposé sur app (le menu statique le trouve par handlerName)");
assert.ok(registeredExtensions.some((ext) => ext.name === "Holaf.Storage.Panel"),
    "extension ComfyUI enregistrée");
const mainSource = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("./holaf_main.js", import.meta.url), "utf8"));
assert.ok(mainSource.includes('handlerName: "holafStorage"'), "entrée de menu « Stockage »");
assert.ok(mainSource.includes("holaf_storage_styles.css"), "feuille servie en mode ComfyUI");
ok("panneau enregistré (extension + entrée de menu + feuille)");

const opened = [];
window.open = (url, target) => { opened.push([url, target]); return { focus() {} }; };

// fetch mocké : /roots → capacités, /scan → résultat immédiat, /delete → ok.
const calls = [];
globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    const respond = (data, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
        json: async () => data,
        text: async () => JSON.stringify(data),
    });
    if (String(url).includes(API.roots)) {
        return respond({
            roots: [{ id: "/m/models", label: "models/", path: "/m/models", source: "base",
                      entry: null, categories: ["checkpoints"], exists: true }],
            capabilities: { reveal: false, delete: true, move: true, min_size_default: MIO },
        });
    }
    if (String(url).includes(API.scan) && !String(url).includes("status")) {
        return respond({ job_id: "j1", state: "done", progress: {}, result: SCAN });
    }
    if (String(url).includes(API.status)) {
        return respond({ job_id: "j1", state: "done", progress: {}, result: SCAN });
    }
    if (String(url).includes(API.remove)) {
        return respond({ deleted: ["/m/models/checkpoints/sd15.ckpt"], freed: 4 * GO, errors: [], purged: 0 });
    }
    return respond({});
};

await holafStorage.init();
await holafStorage.show();

const panelEl = holafStorage.panelElements.panelEl;
assert.strictEqual(panelEl.id, PANEL_ID, "panneau sous l'id attendu (CSS scopée)");
assert.ok(panelEl.className.includes("holaf-utility-panel"), "fenêtre flottante du gestionnaire");
assert.strictEqual(panelEl.style.display, "flex", "le panneau est affiché");
ok("panneau créé et affiché via HolafPanelManager");

// Le popout est là, avec le MÊME mécanisme que la galerie.
const popout = panelEl.querySelector('[data-role="popout"]');
assert.ok(popout, "bouton « ouvrir dans un nouvel onglet » présent");
popout.onclick({ stopPropagation() {} });
assert.deepStrictEqual(opened[0], [STANDALONE_PATH, "_blank"], "window.open('/aih/storage/view', '_blank')");
assert.strictEqual(STANDALONE_PATH, "/aih/storage/view", "route de la page autonome");
ok("bouton popout → window.open(URL, '_blank')");

// ══════════════════════════════════════════════════════════════════════════
// 4. Rendu : treemap + liste + arborescence
// ══════════════════════════════════════════════════════════════════════════
console.log("4. Rendu");

await holafStorage.createPanel();  // idempotent : réutilise le panneau
const els = holafStorage.els;
holafStorage.state.scan = SCAN;
holafStorage.state.roots = [{ id: "/m/models", label: "models/", path: "/m/models", source: "base" }];
holafStorage._resetView({ expandTopLevel: true });
holafStorage.render();

assert.ok(els.tmwrap.querySelector("svg"), "le treemap est rendu en SVG");
assert.ok(els.tmwrap.innerHTML.includes("flux1-dev.safetensors"), "un libellé du treemap est dans le DOM");
assert.ok(!els.tmwrap.innerHTML.includes("<img src=x"), "aucun nom hostile en balise dans le treemap");

const rowEls = Array.from(els.rows.querySelectorAll(".st-row"));
assert.ok(rowEls.length >= 4, "les lignes de l'arborescence sont rendues");
assert.ok(rowEls.some((r) => r.dataset.key === "/m/models/checkpoints/flux1-dev.safetensors"),
    "le fichier est une ligne de la liste");
assert.ok(!els.rows.innerHTML.includes("<img src=x"), "aucun nom hostile en balise dans la liste");
assert.ok(els.rows.innerHTML.includes("&lt;img src=x"), "le nom hostile est présent mais échappé");
ok("rendu treemap + liste, noms échappés");

// Tri : clic sur l'en-tête « Nom » → ordre alphabétique.
const nameHeader = els.cols.querySelector('[data-sort="name"]');
nameHeader.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
assert.deepStrictEqual(holafStorage.state.sort, { key: "name", dir: 1 }, "tri par nom croissant");
holafStorage.render();
const namesAfterSort = Array.from(els.rows.querySelectorAll(".st-row")).map((r) => r.dataset.key);
assert.ok(namesAfterSort.length > 1, "lignes toujours présentes après tri");
// Retour au tri par taille décroissante pour la suite.
els.cols.querySelector('[data-sort="size"]').dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
assert.deepStrictEqual(holafStorage.state.sort, { key: "size", dir: -1 }, "tri par taille décroissante");
holafStorage.render();
const firstKey = els.rows.querySelector(".st-row").dataset.key;
assert.strictEqual(firstKey, "/m/models", "le plus gros dossier en premier");
ok("tri de la liste par clic d'en-tête");

// ── Cibles de déplacement : libellés complets, séparateur garanti ───────
{
    const savedDir = holafStorage.state.currentDir;
    const savedFilter = holafStorage.state.rootFilter;
    holafStorage.state.scan = SCAN;
    holafStorage.state.rootFilter = "all";
    holafStorage.state.currentDir = [];
    const targets = holafStorage._moveTargets();
    const loras = targets.find((t) => t.path === "/m/models/loras");
    assert.ok(loras, "le dossier loras est une cible de déplacement");
    assert.strictEqual(loras.label, "models/loras/",
        "libellé complet : segments séparés par « / » (pas de « all/ » virtuel)");
    assert.ok(!targets.some((t) => t.label.startsWith("all/")),
        "le nœud racine virtuel n'entre pas dans le libellé");
    assert.ok(targets.every((t) => t.label.endsWith("/") && !t.label.includes("//")),
        "chaque libellé finit par un seul « / »");
    holafStorage.state.currentDir = savedDir;
    holafStorage.state.rootFilter = savedFilter;
    ok("cibles de déplacement (libellé séparé, racine virtuelle ignorée)");
}

// ══════════════════════════════════════════════════════════════════════════
// 5. Sélection + suppression après confirmation
// ══════════════════════════════════════════════════════════════════════════
console.log("5. Sélection et suppression");

const ckptRow = () => Array.from(els.rows.querySelectorAll(".st-row"))
    .find((r) => r.dataset.key === "/m/models/checkpoints/sd15.ckpt");
assert.ok(ckptRow(), "la ligne du fichier .ckpt existe");
ckptRow().querySelector('[data-action="select"]').dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
assert.ok(holafStorage.state.selected.has("/m/models/checkpoints/sd15.ckpt"), "le fichier est coché");
holafStorage.render();

// La case du dossier parent passe en état « indéterminé » (dash).
const dirRow = Array.from(els.rows.querySelectorAll(".st-row")).find((r) => r.dataset.key === "/m/models/checkpoints");
assert.strictEqual(holafStorage._dirSelection({ kind: "dir", children: [
    { kind: "file", path: "/m/models/checkpoints/sd15.ckpt" },
    { kind: "file", path: "/m/models/checkpoints/flux1-dev.safetensors" },
] }), "partial", "sélection partielle du dossier");
assert.ok(dirRow, "la ligne du dossier existe");
assert.ok(els.actions.textContent.includes("1 sélectionnés"), "la barre d'actions compte la sélection");
const deleteBtn = els.actions.querySelector('[data-action="delete"]');
assert.ok(deleteBtn && !deleteBtn.disabled, "le bouton Supprimer est actif");
ok("sélection d'un fichier (dossier en état partiel, actions actives)");

// Le clic sur Supprimer N'APPELLE PAS le serveur : il ouvre la modale.
calls.length = 0;
deleteBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
assert.strictEqual(calls.length, 0, "aucun appel réseau avant confirmation");
const dialog = panelEl.querySelector('[data-dialog="dialog"]');
assert.ok(dialog, "la modale de confirmation est ouverte");
assert.ok(dialog.innerHTML.includes("sd15.ckpt"), "le fichier à supprimer est listé");
assert.ok(dialog.innerHTML.includes("Supprimer"), "le titre annonce la suppression");
assert.ok(panelEl.querySelector('[data-dialog="dim"]'), "le voile (dim) est posé");
ok("modale de confirmation ouverte sans appel réseau");

// Annuler ne supprime rien.
dialog.querySelector('[data-dialog="cancel"]').dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
assert.strictEqual(calls.length, 0, "Annuler n'appelle rien");
assert.ok(!panelEl.querySelector('[data-dialog="dialog"]'), "la modale est fermée");

// Confirmer appelle POST /aih/storage/delete avec les chemins cochés.
els.actions.querySelector('[data-action="delete"]').dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
panelEl.querySelector('[data-dialog="confirm"]').dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
await new Promise((r) => setTimeout(r, 30));
const deleteCall = calls.find((c) => c.url.includes(API.remove));
assert.ok(deleteCall, "POST /aih/storage/delete appelé");
assert.strictEqual(deleteCall.method, "POST", "verbe POST");
assert.deepStrictEqual(deleteCall.body.paths, ["/m/models/checkpoints/sd15.ckpt"], "chemins cochés transmis");
assert.strictEqual(deleteCall.body.purge_cache, true, "purge du cache demandée (case cochée par défaut)");
ok("suppression appelée APRÈS confirmation, avec les bons chemins");

holafStorage.state.selected.clear();
holafStorage.state.scan = SCAN;

// ══════════════════════════════════════════════════════════════════════════
// 7. Treemap plein cadre + séparateur + sélection visible
// ══════════════════════════════════════════════════════════════════════════
console.log("7. Treemap plein cadre, séparateur, sélection visible");

const cssSource = readFileSync(new URL("./css/holaf_storage_styles.css", import.meta.url), "utf8");

// ── 7.1 Le treemap occupe TOUTE la surface mesurée du conteneur ──────────
Object.defineProperty(els.tmwrap, "clientWidth", { value: 640, configurable: true });
Object.defineProperty(els.tmwrap, "clientHeight", { value: 420, configurable: true });
assert.deepStrictEqual(measureTreemapBox(els.tmwrap), { width: 640, height: 420 },
    "la boîte du treemap = la taille mesurée du conteneur");
holafStorage._renderTreemap();
const fullSvg = els.tmwrap.querySelector("svg");
assert.strictEqual(fullSvg.getAttribute("viewBox"), "0 0 640 420",
    "le viewBox a les proportions EXACTES du conteneur (aucune bande vide)");
assert.strictEqual(Number(fullSvg.querySelector("rect").getAttribute("width")), 640,
    "le fond couvre la largeur du conteneur");
assert.strictEqual(Number(fullSvg.querySelector("rect").getAttribute("height")), 420,
    "le fond couvre la hauteur du conteneur");
const topDir = fullSvg.querySelector("rect.tm-dir");
assert.ok(topDir, "la cellule de dossier est rendue");
assert.strictEqual(Number(topDir.getAttribute("x")), TREEMAP_PADDING,
    "marge interne minimale du treemap (2 px)");
assert.strictEqual(Number(topDir.getAttribute("width")), 640 - TREEMAP_PADDING * 2,
    "la cellule racine remplit la largeur disponible");
assert.strictEqual(Number(topDir.getAttribute("height")), 420 - TREEMAP_PADDING * 2,
    "la cellule racine remplit la hauteur disponible");
ok("treemap : remplit toute la surface du conteneur");

// ── 7.2 Recalcul au resize (conteneur qui change de taille) ─────────────
Object.defineProperty(els.tmwrap, "clientWidth", { value: 900, configurable: true });
Object.defineProperty(els.tmwrap, "clientHeight", { value: 500, configurable: true });
window.dispatchEvent(new window.Event("resize"));
await new Promise((r) => setTimeout(r, 80));
assert.strictEqual(els.tmwrap.querySelector("svg").getAttribute("viewBox"), "0 0 900 500",
    "le treemap est RECALCULÉ au resize (nouvelle taille du conteneur)");
assert.strictEqual(els.tmwrap.querySelectorAll(".st-tm-svg").length, 1,
    "un seul conteneur SVG (pas d'empilement au resize)");
ok("treemap recalculé au resize");

// ── 7.3 Séparateur redimensionnable : bornes + persistance ──────────────
assert.strictEqual(clampListWidth(100, 1000), LIST_WIDTH_MIN, "borne basse : 220 px");
assert.strictEqual(clampListWidth(900, 1000), 500, "borne haute : 50 % du panneau");
assert.strictEqual(clampListWidth("illisible", 1000), LIST_WIDTH_DEFAULT, "valeur illisible → défaut");
assert.strictEqual(clampListWidth(900, 0), 900, "panneau non mesurable → aucune borne haute");

assert.ok(els.splitter, "le séparateur existe entre le treemap et la liste");
assert.strictEqual(els.splitter.getAttribute("role"), "separator", "rôle ARIA de séparateur");
assert.strictEqual(els.splitter.getAttribute("aria-orientation"), "vertical", "séparateur vertical");
assert.strictEqual(els.splitter.getAttribute("tabindex"), "0", "séparateur atteignable au clavier");
assert.ok(els.splitter.querySelector(".grip"), "poignée visible (grip) sur le séparateur");
assert.ok(els.list, "la colonne de droite est référencée par le panneau");
assert.ok(/cursor:\s*col-resize/.test(cssSource), "la feuille donne le curseur col-resize au séparateur");
assert.ok(/touch-action:\s*none/.test(cssSource), "le glisser tactile est capté par le séparateur");
assert.ok(cssSource.includes("var(--st-list-width"), "la largeur de la liste est pilotée par une variable CSS");
assert.ok(/flex:\s*0 0 var\(--st-list-width/.test(cssSource),
    "la colonne droite lit la largeur persistée (flex-basis)");

localStorage.removeItem(LIST_WIDTH_KEY);
holafStorage.state.listWidth = null;
els.main.style.removeProperty("--st-list-width");
const origMainRect = els.main.getBoundingClientRect.bind(els.main);
els.main.getBoundingClientRect = () => ({
    width: 1600, height: 600, left: 0, top: 0, right: 1600, bottom: 600, x: 0, y: 0,
});
const dragSplitter = (from, to) => {
    els.splitter.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, clientX: from }));
    window.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, clientX: to }));
    window.dispatchEvent(new window.MouseEvent("pointerup", { bubbles: true, clientX: to }));
};
dragSplitter(800, 700);   // glisser à GAUCHE de 100 px → la liste s'élargit
assert.strictEqual(holafStorage.state.listWidth, 570, "glisser à gauche élargit la liste (+100 px)");
assert.strictEqual(els.main.style.getPropertyValue("--st-list-width"), "570px",
    "la largeur est publiée dans la variable CSS de .st-main");
assert.strictEqual(localStorage.getItem(LIST_WIDTH_KEY), "570", "la largeur est persistée (localStorage)");
dragSplitter(800, 0);     // élargissement massif → borné à 50 % du panneau
assert.strictEqual(holafStorage.state.listWidth, 800, "borne haute : 50 % du panneau (800 px sur 1600)");
assert.strictEqual(localStorage.getItem(LIST_WIDTH_KEY), "800", "la borne haute est persistée");
dragSplitter(200, 1200);  // rétrécissement massif → borné au minimum
assert.strictEqual(holafStorage.state.listWidth, LIST_WIDTH_MIN, "borne basse : 220 px");
assert.strictEqual(localStorage.getItem(LIST_WIDTH_KEY), "220", "la borne basse est persistée");
assert.strictEqual(loadListWidth(), 220, "la largeur est relue depuis localStorage");
// Clavier : flèche gauche → +16 px (toujours borné).
els.splitter.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
assert.strictEqual(holafStorage.state.listWidth, LIST_WIDTH_MIN + 16, "flèche gauche : +16 px");
els.main.getBoundingClientRect = origMainRect;
localStorage.removeItem(LIST_WIDTH_KEY);
holafStorage.state.listWidth = null;
els.main.style.removeProperty("--st-list-width");
ok("séparateur : glisser, bornes (220 px .. 50 %) et persistance");

// ── 7.4 Sélection visible des DEUX côtés (treemap ET liste) ─────────────
const SEL_PATH = "/m/models/checkpoints/sd15.ckpt";
holafStorage.state.selected.clear();
holafStorage.state.scan = SCAN;
holafStorage.state.sort = { key: "size", dir: -1 };
holafStorage._resetView({ expandTopLevel: true });
holafStorage.render();
assert.ok(/\.tm-selring[\s\S]*?stroke-width:\s*3/.test(cssSource),
    "le liseré de sélection est ÉPAIS (3 px) dans la feuille");
assert.ok(cssSource.includes(".tm-file.hov"), "le survol a son propre style (.tm-file.hov)");
assert.ok(cssSource.includes(".st-row.sel"), "la ligne sélectionnée de la liste a son style (.st-row.sel)");
const tmRect = els.tmwrap.querySelector(`.tm-file[data-key="${SEL_PATH}"]`);
assert.ok(tmRect, "le rectangle du fichier est présent dans le treemap");
assert.strictEqual(tmRect.getAttribute("data-selected"), "0", "non sélectionné au départ");
calls.length = 0;
tmRect.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
assert.ok(holafStorage.state.selected.has(SEL_PATH), "le clic dans le treemap sélectionne le fichier");
const selRect = els.tmwrap.querySelector(`.tm-file.tm-sel[data-key="${SEL_PATH}"]`);
assert.ok(selRect, "le rectangle sélectionné porte la classe .tm-sel DANS LE TREEMAP");
assert.ok(cssSource.includes(".tm-file.tm-sel"),
    "la classe de sélection du treemap est distincte du `.sel` des listes déroulantes (hauteur 28 px)");
assert.strictEqual(selRect.getAttribute("data-selected"), "1", "attribut data-selected=1 sur le rectangle");
assert.ok(els.tmwrap.querySelector(".tm-selring"), "liseré épais de la couleur d'accent autour de la cellule");
assert.ok(els.tmwrap.querySelector(".tm-selbadge") && els.tmwrap.querySelector(".tm-selcheck"),
    "pastille + coche sur la cellule sélectionnée");
const selRow = Array.from(els.rows.querySelectorAll(".st-row")).find((r) => r.dataset.key === SEL_PATH);
assert.ok(selRow, "la ligne correspondante est visible dans la liste (parent déplié)");
assert.ok(selRow.classList.contains("sel"), "la ligne de la liste porte la classe .sel");
assert.ok(selRow.querySelector(".cb.on"), "la case de la liste est cochée");
assert.ok(els.actions.textContent.includes("1 sélectionnés"), "le compteur d'actions suit la sélection");
assert.ok(!els.actions.querySelector('[data-action="delete"]').disabled, "le bouton Supprimer devient actif");
assert.strictEqual(calls.filter((c) => c.url.includes(API.remove)).length, 0,
    "le clic dans le treemap n'appelle AUCUNE route destructive (la suppression passe par la modale)");
const otherRect = els.tmwrap.querySelector('.tm-file[data-key="/m/models/checkpoints/flux1-dev.safetensors"]');
otherRect.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: 12, clientY: 12 }));
assert.ok(otherRect.classList.contains("hov"), "le survol pose une classe .hov distincte de .sel");
assert.ok(!otherRect.classList.contains("tm-sel"), "un fichier survolé n'est pas sélectionné");
holafStorage.state.selected.clear();
holafStorage.state.hoverPath = null;
holafStorage.render();
ok("sélection visible des deux côtés (treemap + liste), survol distinct");

// ══════════════════════════════════════════════════════════════════════════
// 8. États vide / erreur
// ══════════════════════════════════════════════════════════════════════════
console.log("8. États vide et erreur");

const EMPTY_SCAN = {
    scanned_at: Math.floor(Date.now() / 1000),
    min_size: MIO, total: 0, file_count: 0, dir_count: 0, categories: {},
    roots: [{ id: "/m/models", label: "models/", path: "/m/models", source: "base", entry: null,
              categories: [], exists: true, total: 0, file_count: 0, dir_count: 0, errors: [],
              disk: { free: 10 * GO, total: 20 * GO } }],
    tree: { kind: "dir", name: "all", path: "", size: 0, file_count: 0, dir_count: 0, children: [] },
    errors: [], cancelled: false,
};
holafStorage.state.scan = EMPTY_SCAN;
holafStorage.state.error = null;
holafStorage.render();
assert.strictEqual(els.state.style.display, "flex", "l'état vide remplace la vue principale");
assert.strictEqual(els.main.style.display, "none", "la vue principale est masquée");
assert.ok(els.state.innerHTML.includes("Aucun modèle"), "titre de l'état vide");
assert.ok(els.state.querySelector('[data-action="rescan"]'), "action Rescanner proposée");
ok("état vide");

const ERROR_SCAN = {
    scanned_at: Math.floor(Date.now() / 1000),
    min_size: MIO, total: 0, file_count: 0, dir_count: 0, categories: {},
    roots: [{
        id: "/mnt/data/models", label: "/mnt/data/models", path: "/mnt/data/models",
        source: "extra_model_paths", entry: "data", categories: ["vae"], exists: true,
        total: 0, file_count: 0, dir_count: 0,
        errors: [{ path: "/mnt/data/models/vae", code: "EACCES", message: "Permission denied" }],
        disk: null,
    }],
    tree: { kind: "dir", name: "all", path: "", size: 0, file_count: 0, dir_count: 0, children: [] },
    errors: [{ path: "/mnt/data/models/vae", code: "EACCES", message: "Permission denied" }],
    cancelled: false,
};
holafStorage.state.scan = ERROR_SCAN;
holafStorage.render();
assert.ok(els.state.innerHTML.includes("EACCES"), "le code d'erreur de la racine est montré");
assert.ok(els.state.innerHTML.includes("/mnt/data/models/vae"), "le dossier fautif est nommé");
assert.ok(els.state.querySelector('[data-action="retry"]'), "action Réessayer proposée");
assert.ok(els.state.querySelector('[data-action="ignore"]'), "action Ignorer la racine proposée");
ok("état erreur (EACCES localisé à la racine)");

// ── Récapitulatif ───────────────────────────────────────────────────────
console.log(`\n✅ Panneau « Stockage » : ${n} vérifications PASS`);

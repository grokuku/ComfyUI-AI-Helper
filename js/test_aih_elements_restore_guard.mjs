// ─────────────────────────────────────────────────────────────────────────
// Elements Picker — GARDE-FOU DE RESTAURATION de `_elements_json`.
//
// Bug corrigé : au PREMIER clic sur un picker (SFW/NSFW, random, preset, œil,
// cerveau, suppression…), `syncElementsWidget(true)` écrivait
// `{"elements":[]}` PAR-DESSUS la config du workflow avant qu'elle soit
// restaurée (`_aihRestored` ne protégeait que l'appel NON forcé).
//
// Contrat vérifié ici (js/aih_elements_widget.js) :
//   1. config existante + premier clic AVANT restauration ⇒ le JSON n'est PAS
//      écrasé, et la config reste restaurable ;
//   2. node NEUVE + ajout puis suppression du dernier élément ⇒ le JSON passe
//      bien à `{"elements":[]}` (le correctif ne bloque pas ce cas) ;
//   3. config restaurée ⇒ un clic ultérieur ÉCRIT normalement (et conserve les
//      éléments restaurés) ;
//   4. aucun blocage définitif : un état non réglé ne fait pas boucler
//      (réentrance restoreFromWidgets → renderList → handlers verrouillée) ;
//   5. CONTRÔLE NÉGATIF PAR MUTATION : sans le garde-fou, le scénario 1 est
//      ROUGE (preuve que le test n'est pas vacant).
//
// Usage : node js/test_aih_elements_restore_guard.mjs
// Code de sortie : 0 = PASS, 2 = SKIP (jsdom absent), 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { loadJsdomOrSkip } from "./test_helpers/jsdom_loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(HERE, "..");
const WIDGET = "js/aih_elements_widget.js";
const read = (rel) => readFileSync(join(PACKAGE_DIR, rel), "utf8");

let n = 0;
const ok = (m) => { n++; console.log(`  ✓ ${m}`); };

const JSDOM = await loadJsdomOrSkip("test_aih_elements_restore_guard");
const dom = new JSDOM(`<!doctype html><html><head></head><body></body></html>`, {
    pretendToBeVisual: true,
    url: "http://localhost/",
});
const { window } = dom;

/* ══ 0. Boot « comme ComfyUI » sous jsdom ══════════════════════════════ */
const GLOBALS = [
    "window", "document", "HTMLElement", "Element", "Node", "localStorage",
    "getComputedStyle", "Event", "MouseEvent", "CustomEvent", "MutationObserver",
    "requestAnimationFrame", "cancelAnimationFrame", "KeyboardEvent", "DOMParser",
];
for (const key of GLOBALS) {
    if (window[key] !== undefined) globalThis[key] = window[key];
}
globalThis.window = window;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.ResizeObserver = globalThis.ResizeObserver;
window.HTMLCanvasElement.prototype.getContext = () => null;
const noFetch = () => Promise.reject(new Error("réseau interdit en test"));
globalThis.fetch = noFetch;
window.fetch = noFetch;

const registered = [];
const fakeApp = {
    graph: { _nodes: [], extra: {}, getNodeById() { return null; } },
    canvas: { ds: { offset: [0, 0], scale: 1 } },
    registerExtension(ext) { registered.push(ext); },
    extensions: [],
};
window.app = fakeApp;
window.comfyAPI = {
    app: { app: fakeApp },
    api: {
        api: {
            api_base: "",
            apiURL: (p) => p,
            addEventListener() {},
            fetchApi: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
        },
    },
};

localStorage.setItem("aih_locale", "fr");
await import("./aih_i18n.js");
window.AIH.I18n.setLocale("fr");
globalThis.AIH = window.AIH;
await import("./aih_dialog.js");
await import("./aih_strings.js");
const I18n = window.AIH.I18n;

const clearBody = () => { window.document.body.innerHTML = ""; };
/** Laisse passer les macrotâches (minuteurs 0/100 ms du widget). */
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Valeur de workflow réaliste : UN élément + réglages des pickers. */
const workflowConfig = (extra = {}) => JSON.stringify({
    elements: [{ type: "raw", text: "un chat", hint: "", visible: true }],
    random_count: 0,
    random_sfw: true,
    random_nsfw: false,
    preset_id: 0,
    llm_default_count: 10,
    brain_toggles: [false],
    ...extra,
});

/**
 * Monte le widget (vrai module ou MUTANT). Ne restaure RIEN : chaque scénario
 * pilote lui-même onConfigure / la valeur du widget, comme ComfyUI.
 */
let mountSeq = 0;
async function mount(moduleUrl) {
    clearBody();
    await import(moduleUrl);
    const ext = registered.filter((e) => e && e.name === "AIH.Elements").pop();
    assert.ok(ext, "extension AIH.Elements enregistrée");
    const NodeType = function () {};
    await ext.beforeRegisterNodeDef(NodeType, { name: "AIHElementsPicker" });
    const node = {
        id: ++mountSeq,
        type: "AIHElementsPicker",
        size: [420, 400],
        widgets: [{ name: "_elements_json", value: "{}" }],   // défaut Python
        findInputSlot() { return -1; },
        removeInput() {},
        setSize() {},
        onResize: null,
        _aihElements: [],
        addDOMWidget(name, type, el) { this._el = el; window.document.body.appendChild(el); return {}; },
    };
    NodeType.prototype.onNodeCreated.call(node);
    const json = () => node.widgets[0].value;
    const jsonElements = () => {
        try { return JSON.parse(json()).elements; } catch { return "<invalide>"; }
    };
    /** « onConfigure » : ComfyUI transmet widgets_values AVANT le 1er clic. */
    const configure = (cfg) => NodeType.prototype.onConfigure.call(node, { widgets_values: [cfg] });
    /** Clic sur un picker réel du DOM (SFW, NSFW, random, « + texte »…). */
    const click = (selectorOrPredicate) => {
        let el = null;
        if (typeof selectorOrPredicate === "string") el = node._el.querySelector(selectorOrPredicate);
        else el = [...node._el.querySelectorAll("button, input, select")].find(selectorOrPredicate);
        assert.ok(el, "contrôle introuvable dans le DOM du widget");
        if (el.type === "checkbox") el.checked = !el.checked;   // clic réel
        if (typeof el.onclick === "function") el.onclick();
        else if (typeof el.onchange === "function") el.onchange();
        else throw new Error("contrôle sans handler");
    };
    const clickSfw = () => click("#aih-sfw-" + node.id);
    const clickNsfw = () => click("#aih-nsfw-" + node.id);
    const clickAddText = () => click((b) => b.tagName === "BUTTON" && b.textContent === I18n.t("el.addText"));
    const clickDeleteFirstRow = () => {
        const row = node._el.querySelector(".aih-element-row");
        assert.ok(row, "aucune ligne à supprimer");
        const del = [...row.querySelectorAll("button")]
            .find((b) => b.title === I18n.t("el.removeTitle"));
        assert.ok(del, "bouton de suppression introuvable (title el.removeTitle)");
        del.onclick();
    };
    const rows = () => node._el.querySelectorAll(".aih-element-row").length;
    return { node, NodeType, json, jsonElements, configure, clickSfw, clickNsfw, clickAddText, clickDeleteFirstRow, rows };
}

/* ══ 1. Config existante + premier clic AVANT restauration ═════════════ */
// Le cœur du bug : la frontend a posé les widgets_values dans onConfigure mais
// la liste `_aihElements` n'est pas encore peuplée. Un clic sur un picker ne
// doit PAS écrire {"elements":[]}.
console.log("1. config existante + premier clic ⇒ config NON écrasée");
{
    const w = await mount("./aih_elements_widget.js?s1");
    const CFG = workflowConfig();
    w.configure(CFG);
    assert.strictEqual(w.json(), CFG, "onConfigure a bien posé la valeur sérialisée");
    assert.strictEqual(w.node._aihElements.length, 0, "liste pas encore restaurée (état du 1er clic)");

    w.clickSfw();   // ← premier clic, syncElementsWidget(true)
    assert.notStrictEqual(w.json(), '{"elements":[]}', "le JSON a été écrasé par une liste vide");
    assert.strictEqual(w.json(), CFG, "la config sérialisée du workflow est intacte après le clic");

    // …et la config reste restaurable (rien n'a été détruit).
    assert.strictEqual(w.node._aihRestore(), true, "restauration possible après le clic");
    assert.strictEqual(w.node._aihElements.length, 1, "1 élément restauré depuis le workflow");
    assert.strictEqual(w.rows(), 1, "1 ligne rendue");
    ok("le 1er clic sur un picker n'écrase plus la config et la restauration aboutit");
}

/* ══ 2. Node NEUVE : ajout puis suppression du dernier élément ═════════ */
// Le correctif ne doit jamais empêcher d'écrire [] sur une node neuve.
console.log("2. node neuve + suppression du dernier élément ⇒ {\"elements\":[]}");
{
    const w = await mount("./aih_elements_widget.js?s2");
    await tick(20);   // la node neuve est déclarée « rien à protéger » au tick suivant
    w.clickAddText();
    assert.strictEqual(w.node._aihElements.length, 1, "élément ajouté");
    assert.strictEqual(w.jsonElements().length, 1, "le JSON contient l'élément ajouté");

    w.clickDeleteFirstRow();
    assert.strictEqual(w.node._aihElements.length, 0, "élément supprimé");
    assert.deepStrictEqual(w.jsonElements(), [],
        "après suppression du dernier élément le JSON doit valoir elements: []");
    ok("une node neuve écrit bien [] quand l'utilisateur vide sa liste");
}

/* ══ 3. Config restaurée ⇒ écriture normale ════════════════════════════ */
console.log("3. config restaurée ⇒ un clic ultérieur écrit normalement");
{
    const w = await mount("./aih_elements_widget.js?s3");
    w.configure(workflowConfig());
    assert.strictEqual(w.node._aihRestore(), true, "restauration du workflow effectuée");
    w.clickNsfw();   // picker : doit écrire, ET conserver l'élément restauré
    const out = JSON.parse(w.json());
    assert.strictEqual(out.elements.length, 1, "l'élément restauré est conservé à l'écriture");
    assert.strictEqual(out.elements[0].text, "un chat", "contenu de l'élément conservé");
    assert.strictEqual(out.random_nsfw, true, "l'état du picker cliqué est bien sérialisé (NSFW coché)");
    ok("après restauration, les pickers réécrivent le JSON normalement");
}

/* ══ 4. État non réglé : pas de blocage définitif ni de récursion ══════ */
// Plusieurs clics pendant la fenêtre « pas encore restauré » : aucun débordement
// de pile (verrou de réentrance) et la restauration finit par aboutir.
console.log("4. clics répétés avant restauration ⇒ pas de récursion, pas de blocage");
{
    const w = await mount("./aih_elements_widget.js?s4");
    const CFG = workflowConfig();
    // Valeur sérialisée pas encore appliquée par la frontend (widget au défaut).
    for (let i = 0; i < 5; i++) w.clickSfw();
    assert.strictEqual(w.json(), "{}", "aucune écriture tant que la valeur n'est pas arrivée");
    // La valeur arrive : la restauration doit aboutir (minuteur / clic suivant).
    w.node.widgets[0].value = CFG;
    await tick(400);
    assert.strictEqual(w.node._aihElements.length, 1, "restauration différée effectuée");
    w.clickNsfw();
    assert.strictEqual(JSON.parse(w.json()).elements.length, 1,
        "après restauration, écriture normale (élément conservé)");
    ok("aucune récursion (verrou) et la restauration différée débloque les écritures");
}

/* ══ 5. Contrôle négatif PAR MUTATION (preuve d'échec sans correctif) ══ */
console.log("5. mutation : garde-fou neutralisé ⇒ le scénario 1 ÉCHOUE");
{
    for (const f of readdirSync(HERE)) {
        if (/^\.__mut_restore_guard_\d+_elements_widget\.mjs$/.test(f)) rmSync(join(HERE, f), { force: true });
    }
    const src = read(WIDGET);
    // Neutralisation MINIMALE : l'état est annoncé « prêt » dès la création,
    // donc le garde-fou ne bloque plus rien = comportement d'AVANT le correctif.
    const mutated = src.replace(
        "                let _aihElementsReady = false;",
        "                let _aihElementsReady = true; /* MUTANT : garde-fou neutralisé */");
    assert.notStrictEqual(mutated, src, "mutation sans effet (ancre introuvable)");
    const file = join(HERE, ".__mut_restore_guard_1_elements_widget.mjs");
    writeFileSync(file, mutated, "utf8");
    let failure = null;
    try {
        const w = await mount("file://" + file + "?m=1");
        const CFG = workflowConfig();
        w.configure(CFG);
        w.clickSfw();
        assert.strictEqual(w.json(), CFG,
            `SANS correctif, le 1er clic écrit ${w.json()} (config du workflow écrasée)`);
    } catch (e) {
        failure = e;
    } finally {
        rmSync(file, { force: true });
        clearBody();
    }
    assert.ok(failure, "mutation NON détectée : le contrôle négatif serait vacant");
    assert.ok(/écrasé/.test(failure.message),
        `échec inattendu du mutant : ${failure.message}`);
    console.log(`    ↳ échec du mutant (attendu) : ${failure.message.split("\n")[0].slice(0, 110)}`);
    assert.deepStrictEqual(
        readdirSync(HERE).filter((f) => f.startsWith(".__mut_restore_guard_")), [],
        "mutant résiduel");
    assert.ok(/let _aihElementsReady = false;/.test(read(WIDGET)), "source du dépôt intacte après mutation");
    ok("garde-fou neutralisé → scénario 1 ROUGE (le test n'est pas vacant)");
}

console.log(`\n✅ Elements Picker — garde-fou de restauration : TOUS LES TESTS PASSENT (${n} groupes)`);

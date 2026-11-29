// ─────────────────────────────────────────────────────────────────────────
// Connaissance des modèles — outils Blobby (Phase D).
//
// Couverture :
//   1. REGISTRE : 40 outils, les 2 nouveaux en mode 'read' avec
//      `requiresKnowledge` ; aucun outil existant perdu (non-régression des
//      38 outils d'avant) ;
//   2. BARRIÈRE PRODUIT : knowledgeAccess:false ⇒ outils ABSENTS du schéma
//      (1ʳᵉ barrière) et refus `knowledge_disabled` par le dispatcher SANS
//      exécution (2ᵉ barrière) ;
//   3. `get_object_info` : contrat HISTORIQUE inchangé (définition brute), plus
//      les modes `input`/`compact` qui font tenir une combo de 300 modèles
//      sous TOOL_CONTENT_MAX (8000) — cause racine des erreurs de Blobby ;
//   4. `resolve_model_stack` : liste compacte, troncature à 40 lignes + mention
//      des lignes omises, fiche d'un modèle, réponse toujours < 8000 ;
//   5. `validate_model_stack` : issues formatées attendu/constaté, lecture du
//      graphe COURANT (widgets + liens), filtre `include_info` ;
//   6. i18n FR/EN à parité stricte pour les clés ajoutées, AUCUN emoji.
//
// Usage : node js/test_blobby_model_knowledge.mjs
// Code de sortie : 0 = PASS, 2 = SKIP, 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";

import {
    listTools, getToolsForMode, dispatchToolCall, renderToolContent, TOOL_REGISTRY,
} from "./blobby_tools.js";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

const TOOL_CONTENT_MAX = 8000;

/* ══════════════════ 1. Registre et non-régression ══════════════════ */
console.log("1. Registre et non-régression des 38 outils existants");

const EXISTING_TOOLS = [
    "describe_workflow", "list_nodes", "get_node_by_id", "get_node_widgets",
    "get_node_widget", "get_node_connections", "get_object_info",
    "get_queue_status", "get_execution_status", "get_node_position",
    "list_subgraphs", "get_subgraph", "list_groups", "open_subgraph",
    "close_subgraph", "focus_view", "select_node",
    "set_widget_value", "set_node_title", "set_node_color", "move_node",
    "resize_node", "set_node_mode", "change_node_type", "add_node",
    "remove_node", "connect_nodes", "disconnect_nodes", "create_group",
    "edit_group", "create_subgraph", "convert_to_subgraph", "unpack_subgraph",
    "queue_prompt", "interrupt", "run_shell", "read_page", "download_file",
];
const names = listTools().map((tool) => tool.name);
assert.strictEqual(EXISTING_TOOLS.length, 38, "liste de référence des 38 outils historiques");
for (const name of EXISTING_TOOLS) {
    assert.ok(names.includes(name), `outil historique toujours enregistré : ${name}`);
}
assert.strictEqual(names.length, 40, "40 outils au total (38 + 2 de connaissance)");
ok(`registre : ${names.length} outils, les 38 historiques intacts`);

for (const name of ["resolve_model_stack", "validate_model_stack"]) {
    const tool = TOOL_REGISTRY[name];
    assert.ok(tool, `${name} enregistré`);
    assert.strictEqual(tool.mode, "read", `${name} est un outil de LECTURE`);
    assert.strictEqual(tool.requiresKnowledge, true, `${name} exige la connaissance des modèles`);
    assert.strictEqual(tool.undoable, undefined, `${name} n'est pas une mutation (aucun snapshot)`);
}
ok("les 2 outils de connaissance : mode read, requiresKnowledge, non mutants");

/* ══════════════════ 2. Barrière produit (1ʳᵉ et 2ᵉ) ══════════════════ */
console.log("2. Barrière connaissance : filtrage du schéma + refus du dispatcher");

const readOn = getToolsForMode("read").map((x) => x.function.name);
const readOff = getToolsForMode("read", { knowledgeAccess: false }).map((x) => x.function.name);
assert.ok(readOn.includes("resolve_model_stack"), "activé par défaut : outil proposé");
assert.ok(!readOff.includes("resolve_model_stack"), "désactivé : resolve_model_stack ABSENT");
assert.ok(!readOff.includes("validate_model_stack"), "désactivé : validate_model_stack ABSENT");
assert.strictEqual(readOff.length, readOn.length - 2, "désactivé : exactement 2 outils retirés");
// Les autres outils ne sont PAS touchés par la barrière (toutes barrières
// ouvertes : seul l'opt-out de connaissance doit retirer ses deux outils).
const allOn = getToolsForMode("active", { shellAccess: true, webRead: true, webDownload: true })
    .map((x) => x.function.name);
const allOff = getToolsForMode("active", { shellAccess: true, webRead: true, webDownload: true, knowledgeAccess: false })
    .map((x) => x.function.name);
assert.strictEqual(allOff.length, allOn.length - 2, "registre complet moins les 2 outils de connaissance");
for (const name of EXISTING_TOOLS) {
    assert.ok(allOff.includes(name), `désactivé : ${name} reste proposé`);
}
ok("knowledgeAccess:false ⇒ les 2 outils retirés, tous les autres conservés");

let executed = 0;
const result = await dispatchToolCall("resolve_model_stack", {}, {
    mode: "read",
    knowledgeAccess: false,
    fetchImpl: () => { executed++; return Promise.resolve({ ok: true, status: 200, json: async () => ({}) }); },
});
assert.strictEqual(result.ok, false);
assert.strictEqual(result.code, "knowledge_disabled");
assert.strictEqual(executed, 0, "le dispatcher refuse SANS aucune requête réseau (2ᵉ barrière)");
ok("dispatcher : refus knowledge_disabled sans exécution");

/* ══════════════════ 3. get_object_info : contrat + compacité ══════════════════ */
console.log("3. get_object_info : contrat historique et vue compacte");

const MODEL_FILES = Array.from({ length: 300 }, (_, i) => `modele_tres_long_nom_${i}_flux1-dev.safetensors`);
const VAELOADER_INFO = {
    VAELoader: {
        input: {
            required: {
                vae_name: [MODEL_FILES.slice(), { tooltip: "liste des VAE" }],
            },
        },
        output: ["VAE"],
        output_name: ["VAE"],
        name: "VAELoader",
    },
};
const SAMPLER_INFO = {
    KSampler: {
        input: {
            required: {
                model: ["MODEL"],
                seed: ["INT", { default: 0, min: 0, max: 1000 }],
                sampler_name: [["euler", "dpmpp_2m"], {}],
            },
            optional: { denoise: ["FLOAT", { default: 1.0 }] },
        },
        output: ["LATENT"],
    },
};

function fakeFetch(table, store) {
    return (url) => {
        if (store) store.push(url);
        const key = String(url).replace("/object_info/", "");
        const payload = key === "/object_info" || key === "" ? table : { [decodeURIComponent(key)]: table[decodeURIComponent(key)] };
        return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => (key === "/object_info" ? table : payload),
        });
    };
}

// Contrat HISTORIQUE : sans argument nouveau, la définition brute est rendue.
const raw = await dispatchToolCall("get_object_info", { class_type: "VAELoader" },
    { mode: "read", fetchImpl: fakeFetch(VAELOADER_INFO) });
assert.deepStrictEqual(raw.data, VAELOADER_INFO.VAELoader, "contrat historique inchangé (définition brute)");
assert.ok(renderToolContent(raw).length > TOOL_CONTENT_MAX, "la définition brute DÉPASSE 8000 (cause racine démontrée)");
assert.ok(renderToolContent(raw).includes("[tronqué]"), "… et serait tronquée en plein JSON");
ok(`définition brute = ${renderToolContent(raw).length} caractères ⇒ tronquée (cause racine reproduite)`);

// Mode compact : JSON VALIDE et borné.
const compact = await dispatchToolCall("get_object_info", { class_type: "VAELoader", compact: true },
    { mode: "read", fetchImpl: fakeFetch(VAELOADER_INFO) });
const compactContent = renderToolContent(compact);
assert.ok(compactContent.length <= TOOL_CONTENT_MAX, `compact rendu sous ${TOOL_CONTENT_MAX} (${compactContent.length})`);
assert.ok(!compactContent.includes("[tronqué]"), "aucune troncature : le JSON reste VALIDE");
const parsed = JSON.parse(compactContent);
assert.strictEqual(parsed.class, "VAELoader");
assert.strictEqual(parsed.combos.vae_name.total, 300, "le NOMBRE total de modèles est rendu");
assert.strictEqual(parsed.combos.vae_name.omitted, 300 - parsed.combos.vae_name.values.length);
assert.ok(parsed.combos.vae_name.values.length < 300, "les valeurs sont tronquées");
assert.strictEqual(parsed.input_types.vae_name, "COMBO");
assert.deepStrictEqual(parsed.required, ["vae_name"]);
ok(`mode compact : ${compactContent.length} caractères, JSON valide, total=300 annoncé`);

// Filtre `input` : type + valeurs bornées, jamais la définition entière.
const oneInput = await dispatchToolCall("get_object_info",
    { class_type: "VAELoader", input: "vae_name", max_values: 3 },
    { mode: "read", fetchImpl: fakeFetch(VAELOADER_INFO) });
assert.strictEqual(oneInput.data.input, "vae_name");
assert.strictEqual(oneInput.data.type, "COMBO");
assert.strictEqual(oneInput.data.total, 300);
assert.strictEqual(oneInput.data.values.length, 3);
assert.strictEqual(oneInput.data.omitted, 297);
assert.ok(renderToolContent(oneInput).length < 1000, "réponse d'une entrée : très courte");
ok("filtre input : 3 valeurs + total + omitted, réponse courte");

// Entrée inconnue ⇒ erreur nommée, jamais un plantage.
const unknownInput = await dispatchToolCall("get_object_info",
    { class_type: "VAELoader", input: "inexistant" },
    { mode: "read", fetchImpl: fakeFetch(VAELOADER_INFO) });
assert.strictEqual(unknownInput.ok, false);
assert.strictEqual(unknownInput.code, "not_found");
assert.ok(/inexistant/.test(unknownInput.error));
ok("input inconnu : erreur structurée not_found");

// Type à plusieurs entrées mixtes : compact garde les types, pas les valeurs.
const sampler = await dispatchToolCall("get_object_info",
    { class_type: "KSampler", compact: true, max_values: 1 },
    { mode: "read", fetchImpl: fakeFetch(SAMPLER_INFO) });
assert.deepStrictEqual(sampler.data.input_types, {
    model: "MODEL", seed: "INT", sampler_name: "COMBO", denoise: "FLOAT",
});
assert.deepStrictEqual(sampler.data.required, ["model", "seed", "sampler_name"]);
ok("mode compact : types d'entrées + requis, combos seules tronquées");

/* ══════════════════ 4. resolve_model_stack ══════════════════ */
console.log("4. resolve_model_stack : liste compacte et troncature");

function knowledgeFetch(payload, store) {
    return (url, opts) => {
        if (store) store.push({ url: String(url), opts });
        return Promise.resolve({ ok: true, status: 200, json: async () => payload });
    };
}

const ITEMS = Array.from({ length: 60 }, (_, i) => ({
    name: `modele_${i}.safetensors`,
    type: i % 3 === 0 ? "vae" : (i % 3 === 1 ? "checkpoints" : "text_encoders"),
    role: i % 3 === 0 ? "vae" : (i % 3 === 1 ? "checkpoint" : "text_encoder"),
    family: i % 2 === 0 ? "flux" : "sdxl",
    channels: i % 2 === 0 ? 16 : 4,
    meta_source: "safetensors",
    meta_error: null,
    vae_hint: i % 3 === 1 ? "16 canaux (flux)" : null,
    te_hint: i % 3 === 2 ? "t5" : null,
}));

const listState = { urls: [] };
const listing = await dispatchToolCall("resolve_model_stack", {},
    { mode: "read", fetchImpl: knowledgeFetch({ items: ITEMS.slice(0, 40), total: 60, omitted: 20 }, listState.urls) });
assert.ok(listState.urls[0].url.startsWith("/aih/models/knowledge?"), "route pack de la base de connaissance");
assert.ok(listState.urls[0].url.includes("limit=40"), "plafond de lignes dans la requête");
const listContent = renderToolContent(listing);
assert.ok(listContent.length <= TOOL_CONTENT_MAX, `liste compacte sous ${TOOL_CONTENT_MAX} (${listContent.length})`);
const listData = JSON.parse(listContent);
assert.strictEqual(listData.count, 40);
assert.strictEqual(listData.total, 60);
assert.strictEqual(listData.omitted, 20);
assert.ok(/et 20 autres/.test(listData.hint), "mention ACTIONNABLE des lignes omises");
assert.ok(/type='vae'/.test(listData.hint), "invitation à filtrer par type");
assert.ok(listData.items[0].includes("famille=flux"), `ligne compacte : ${listData.items[0]}`);
assert.ok(listData.items[0].includes("canaux=16"), "canaux latents présents (le discriminant)");
assert.ok(listData.items[1].includes("vae=16 canaux (flux)"), "indicateur VAE attendu");
assert.ok(listData.items[2].includes("te=t5"), "indicateur text encoder attendu");
ok(`liste compacte : ${listData.count}/60 lignes, ${listContent.length} caractères, mention des 20 omises`);

// Filtre par type : transmis à la route.
const typed = { urls: [] };
await dispatchToolCall("resolve_model_stack", { type: "vae", limit: 5 },
    { mode: "read", fetchImpl: knowledgeFetch({ items: [], total: 0, omitted: 0 }, typed.urls) });
assert.ok(typed.urls[0].url.includes("type=vae"), "filtre type transmis");
assert.ok(typed.urls[0].url.includes("limit=5"), "limite transmise");
ok("filtres type/limit transmis à la route");

// Limite demandée > 40 : bornée côté outil (coût en tokens plafonné).
const tooMany = { urls: [] };
await dispatchToolCall("resolve_model_stack", { limit: 100000 },
    { mode: "read", fetchImpl: knowledgeFetch({ items: [], total: 0, omitted: 0 }, tooMany.urls) });
assert.ok(tooMany.urls[0].url.includes("limit=40"), "limite plafonnée à 40 lignes");
ok("limite demandée bornée à 40 lignes");

// Fiche d'un modèle précis.
const single = await dispatchToolCall("resolve_model_stack", { model: "XL/ae.safetensors" },
    { mode: "read", fetchImpl: knowledgeFetch({ items: ITEMS.slice(0, 2), total: 2, omitted: 0 }) });
assert.strictEqual(single.data.model.name, "modele_0.safetensors");
assert.ok(renderToolContent(single).length < 1000, "fiche d'un modèle : réponse courte");
ok("fiche d'un modèle : une seule entrée");

// Modèle absent de la base ⇒ erreur nommée actionnable.
const absent = await dispatchToolCall("resolve_model_stack", { model: "absent.safetensors" },
    { mode: "read", fetchImpl: knowledgeFetch({ items: [], total: 0, omitted: 0 }) });
assert.strictEqual(absent.ok, false);
assert.strictEqual(absent.code, "not_found");
assert.ok(/rescan/.test(absent.error), "l'erreur invite au rescan");
ok("modèle absent : erreur nommée avec invitation au rescan");

// Route injoignable ⇒ erreur structurée (jamais une exception).
const unreachable = await dispatchToolCall("resolve_model_stack", {},
    { mode: "read", fetchImpl: () => Promise.reject(new Error("réseau")) });
assert.strictEqual(unreachable.ok, false);
assert.strictEqual(unreachable.code, "fetch_error");
ok("route injoignable : erreur structurée fetch_error");

/* ══════════════════ 5. validate_model_stack ══════════════════ */
console.log("5. validate_model_stack : graphe courant et issues");

function makeGraph() {
    return {
        nodes: [
            {
                id: 1, type: "CheckpointLoaderSimple",
                widgets: [{ name: "ckpt_name", value: "sd_xl_base_1.0.safetensors" }],
                outputs: [{ name: "VAE", links: [1] }],
            },
            {
                id: 2, type: "VAELoader",
                widgets: [{ name: "vae_name", value: "ae.safetensors" }, { name: "bruit", value: 0 }],
                outputs: [{ name: "VAE", links: [2] }],
            },
            { id: 3, type: "KSampler", widgets: [{ name: "seed", value: 1 }] },
        ],
        links: { 1: [1, 0, 3, 0, "VAE"], 2: [2, 0, 3, 0, "VAE"] },
    };
}

const ISSUES = [
    { severity: "error", code: "latent_channels_mismatch", node_id: 2,
      message: "VAE incompatible avec le modèle : 4 canaux latents attendus, 16 fournis.",
      expected: "4 canaux (sdxl)", actual: "16 canaux (ae.safetensors)" },
    { severity: "info", code: "external_vae_overrides", node_id: 2,
      message: "Le checkpoint embarque déjà une VAE : la VAE externe l'écrasera.",
      expected: "VAE embarquée du checkpoint", actual: "VAE externe (ae.safetensors)" },
];

function validateFetch(payload, store) {
    return (url, opts) => {
        if (store) store.push({ url: String(url), opts });
        return Promise.resolve({ ok: true, status: 200, json: async () => payload });
    };
}

const validated = { calls: [] };
const validation = await dispatchToolCall("validate_model_stack", {},
    { mode: "read", app: { graph: makeGraph() }, fetchImpl: validateFetch(
        { ok: false, issues: ISSUES, truncated: 0, unverified: [], checked: 1 }, validated.calls) });
assert.strictEqual(validated.calls.length, 1);
assert.strictEqual(validated.calls[0].url, "/aih/models/validate-stack");
assert.strictEqual(validated.calls[0].opts.method, "POST");
const sentBody = JSON.parse(validated.calls[0].opts.body);
assert.deepStrictEqual(sentBody.nodes.map((x) => x.id), [1, 2], "seuls les nœuds de MODÈLE sont envoyés");
assert.deepStrictEqual(sentBody.nodes[1].widgets, { vae_name: "ae.safetensors" }, "widgets nommés, valeurs réelles");
assert.deepStrictEqual(sentBody.links, [[1, 3], [2, 3]], "liens du graphe transmis (composants connexes)");

assert.strictEqual(validation.data.ok, false);
assert.strictEqual(validation.data.checked, 1);
assert.strictEqual(validation.data.issues.length, 1, "les infos sont masquées par défaut");
const issueLine = validation.data.issues[0];
assert.ok(issueLine.includes("[error]"), `sévérité visible : ${issueLine}`);
assert.ok(issueLine.includes("nœud 2"), "nœud visé");
assert.ok(issueLine.includes("attendu: 4 canaux (sdxl)"), "attendu rendu au LLM");
assert.ok(issueLine.includes("constaté: 16 canaux (ae.safetensors)"), "constaté rendu au LLM");
assert.ok(renderToolContent(validation).length <= TOOL_CONTENT_MAX, "réponse bornée");
ok("validate : issues formatées attendu/constaté, infos masquées par défaut");

const withInfo = await dispatchToolCall("validate_model_stack", { include_info: true },
    { mode: "read", app: { graph: makeGraph() }, fetchImpl: validateFetch(
        { ok: false, issues: ISSUES, truncated: 0, unverified: [], checked: 1 }) });
assert.strictEqual(withInfo.data.issues.length, 2, "include_info:true rend aussi les infos");
ok("include_info:true : les remarques non bloquantes sont incluses");

const noModelNode = await dispatchToolCall("validate_model_stack", {},
    { mode: "read", app: { graph: { nodes: [{ id: 1, type: "KSampler", widgets: [] }] } },
      fetchImpl: () => { throw new Error("aucune requête ne doit partir"); } });
assert.strictEqual(noModelNode.data.checked, 0);
assert.deepStrictEqual(noModelNode.data.issues, []);
assert.ok(noModelNode.data.note, "une note explique l'absence de nœud de modèle");
ok("aucun nœud de modèle : réponse vide expliquée, aucune requête");

const noApp = await dispatchToolCall("validate_model_stack", {}, { mode: "read" });
assert.strictEqual(noApp.ok, false);
assert.strictEqual(noApp.code, "no_app");
ok("sans graphe : erreur no_app (aucune exception)");

// Graphe volumineux : la charge utile reste bornée (500 liens maxi).
const bigGraph = makeGraph();
bigGraph.links = [];
for (let i = 0; i < 900; i++) bigGraph.links.push([i, i + 1]);
const bigSent = [];
await dispatchToolCall("validate_model_stack", {},
    { mode: "read", app: { graph: bigGraph },
      fetchImpl: validateFetch({ ok: true, issues: [], truncated: 0, unverified: [], checked: 0 }, bigSent) });
assert.ok(JSON.parse(bigSent[0].opts.body).links.length <= 500, "liens plafonnés (charge utile bornée)");
ok("liens plafonnés : la charge utile reste bornée");

/* ══════════════════ 6. i18n FR/EN (parité + aucun emoji) ══════════════════ */
console.log("6. i18n FR/EN : parité stricte, aucun emoji");

function parseDicts(source) {
    const iFr = source.indexOf("const FR = {");
    const iEn = source.indexOf("const EN = {");
    assert.ok(iFr > 0 && iEn > iFr, "dictionnaires FR/EN localisés");
    const parse = (block) => {
        const out = {};
        const re = /"([^"]+)":\s*("(?:[^"\\]|\\.)*")/g;
        let m;
        while ((m = re.exec(block))) out[m[1]] = JSON.parse(m[2]);
        return out;
    };
    return { fr: parse(source.slice(iFr, iEn)), en: parse(source.slice(iEn)) };
}

const dicts = parseDicts(readFileSync(new URL("./aih_strings.js", import.meta.url), "utf8"));
const NEW_KEYS = [
    "bl.knowledge.label", "bl.knowledge.tooltip", "bl.knowledge.enabled",
    "bl.knowledge.disabled", "bl.knowledge.omitted", "bl.knowledge.noModelNode",
    "bl.toolErr.knowledgeDisabled", "bl.toolErr.knowledgeUnreachable",
    "bl.toolErr.knowledgeNotFound", "bl.toolErr.inputUnknown",
    "mmu.knowledgeScan", "mmu.knowledgeScanTitle", "mmu.knowledgeScanQueued",
    "mmu.knowledgeScanError", "mmu.knowledgeScanDisabled",
];
const EMOJI = /[\u{2600}-\u{27BF}\u{FE0F}\u{1F300}-\u{1FAFF}]/u;
for (const key of NEW_KEYS) {
    assert.ok(key in dicts.fr, `clé FR manquante : ${key}`);
    assert.ok(key in dicts.en, `clé EN manquante : ${key}`);
    assert.ok(dicts.fr[key].trim().length > 0, `valeur FR vide : ${key}`);
    assert.ok(dicts.en[key].trim().length > 0, `valeur EN vide : ${key}`);
    assert.ok(!EMOJI.test(dicts.fr[key]), `emoji interdit en FR : ${key}`);
    assert.ok(!EMOJI.test(dicts.en[key]), `emoji interdit en EN : ${key}`);
}
// Parité GLOBALE des dictionnaires (aucune clé orpheline d'un côté).
const onlyFr = Object.keys(dicts.fr).filter((k) => !(k in dicts.en));
const onlyEn = Object.keys(dicts.en).filter((k) => !(k in dicts.fr));
assert.deepStrictEqual(onlyFr, [], `clés FR absentes en EN : ${onlyFr.join(", ")}`);
assert.deepStrictEqual(onlyEn, [], `clés EN absentes en FR : ${onlyEn.join(", ")}`);
ok(`i18n : ${NEW_KEYS.length} clés ajoutées FR+EN, 0 vide, 0 emoji, parité globale (${Object.keys(dicts.fr).length} clés)`);

// Le libellé de la case est bien celui du companion (aucun texte en dur).
const companionSource = readFileSync(new URL("./blobby_companion.js", import.meta.url), "utf8");
assert.ok(/t\('bl\.knowledge\.label'\)/.test(companionSource), "libellé de la case via i18n");
assert.ok(/blobby-chat-knowledge-checkbox/.test(companionSource), "case « Connaissance des modèles » présente");
assert.ok(/setModelKnowledge/.test(companionSource) && /getModelKnowledge/.test(companionSource));
assert.ok(/_blobbyPublishSetting\('blobbyModelKnowledge'/.test(companionSource),
    "réglage publié vers le pack (c'est le pack qui fait autorité)");
assert.ok(/knowledgeAccess:\s*self\.getModelKnowledge\(\)/.test(companionSource),
    "le dispatcher reçoit knowledgeAccess (2ᵉ barrière)");
assert.ok(/knowledgeAccess:\s*this\.getModelKnowledge\(\)/.test(companionSource),
    "getToolsForMode reçoit knowledgeAccess (1ʳᵉ barrière)");
ok("câblage du chat : case, persistance, publication, deux barrières");

console.log(`\n✅ Connaissance des modèles (outils Blobby) : ${n} groupes d'assertions PASSENT`);

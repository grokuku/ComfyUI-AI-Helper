// ─────────────────────────────────────────────────────────────────────────
// PONT « CANVAS ACTIF » (js/holaf_canvas_bridge.js) — la page exécute les
// ordres de la passerelle MCP sur le GRAPHE VIVANT (app.graph) et renvoie le
// résultat.
//
// Ce que ce test verrouille (aucun DOM nécessaire : le module n'y touche pas) :
//   1. `graph_json` rend le graphe sérialisé (lecture) ;
//   2. une MUTATION déléguée à Blobby (`move_node`) modifie réellement le
//      nœud du graphe vivant ET renvoie un snapshot d'annulation ;
//   3. une opération hors liste blanche (`run_shell`, `queue_prompt`) est
//      REFUSÉE sans exécution ;
//   4. un scope MCP (« root › Sub A [#0] ») est traduit en identifiant de
//      subgraph exploitable par Blobby ;
//   5. la chaîne complète : un ordre déposé par le serveur est exécuté par la
//      page puis son résultat est posté sur /aih/mcp/canvas/resultat ;
//   6. deux ticks de suite n'envoient PAS deux fois le même graphe
//      (publication seulement quand la signature change).
//
// Usage : node js/test_holaf_canvas_bridge.mjs
// Code de sortie : 0 = PASS, 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";

// ── Faux app ComfyUI (graphe minimal, aucune LiteGraph réelle) ──────────────

function noeud(id, type, titre, pos) {
    return {
        id: id,
        type: type,
        title: titre,
        pos: pos || [0, 0],
        size: [200, 100],
        mode: 0,
        inputs: [],
        outputs: [],
        widgets: [],
    };
}

function fauxGraphe() {
    const n1 = noeud(1, "CheckpointLoaderSimple", "Chargeur", [10, 20]);
    const n2 = noeud(2, "KSampler", "Sampleur", [300, 40]);
    const groupes = [];
    const graphe = {
        nodes: [n1, n2],
        links: { 7: { id: 7, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: "MODEL" } },
        groups: groupes,
        subgraphs: new Map(),
        setDirtyCanvas() {},
        getNodeById(id) {
            return graphe.nodes.find((n) => String(n.id) === String(id)) || null;
        },
        serialize() {
            return {
                version: 0.4,
                nodes: graphe.nodes.map((n) => ({
                    id: n.id, type: n.type, title: n.title,
                    pos: [n.pos[0], n.pos[1]], mode: n.mode,
                })),
                links: [[7, 1, 0, 2, 0, "MODEL"]],
                groups: graphe.groups,
            };
        },
    };
    return graphe;
}

const graphe = fauxGraphe();
const app = { graph: graphe, canvas: null, api: { clientId: "page-de-test" } };

// ⚠️ Import AVANT de poser `window` : le module ne démarre alors aucun
// minuteur (aucun tick parasite pendant le test), et résout `window`
// paresseusement à chaque appel — exactement comme dans la page.
const pont = await import("./holaf_canvas_bridge.js");
globalThis.window = { app: app, comfyAPI: null };

// ── 1. Lecture : graph_json rend le graphe sérialisé ───────────────────────

{
    const res = await pont.executerOperation("graph_json", {});
    assert.strictEqual(res.ok, true, "graph_json doit réussir");
    assert.strictEqual(res.donnees.nodes.length, 2, "deux nœuds sérialisés");
    assert.strictEqual(res.donnees.nodes[0].type, "CheckpointLoaderSimple");
}

// ── 2. Mutation réelle : move_node déplace le nœud VIVANT ─────────────────

{
    const res = await pont.executerOperation("move_node", { id: 1, x: 111, y: 222 });
    assert.strictEqual(res.ok, true, "move_node doit réussir : " + JSON.stringify(res));
    assert.deepStrictEqual(
        [graphe.nodes[0].pos[0], graphe.nodes[0].pos[1]], [111, 222],
        "le graphe vivant a changé de position",
    );
    assert.ok(res.donnees.snapshot_id, "mutation annulable : snapshot_id attendu");
    const apres = await pont.executerOperation("graph_json", {});
    assert.deepStrictEqual(apres.donnees.nodes[0].pos, [111, 222],
        "la mutation est visible dans le graphe sérialisé");
}

// ── 3. Liste blanche : rien de shell / web / file n'est exécutable ────────

for (const interdit of ["run_shell", "queue_prompt", "interrupt", "read_page", "download_file"]) {
    const res = await pont.executerOperation(interdit, { command: "id" });
    assert.strictEqual(res.ok, false, interdit + " doit être refusé par le pont");
    assert.match(String(res.erreur), /inconnue/i);
    assert.ok(pont.OPERATIONS_BLOBBY.indexOf(interdit) < 0);
}

// ── 4. Scope MCP → identifiant de subgraph ────────────────────────────────

{
    const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const grapheSub = fauxGraphe();
    grapheSub.serialize = () => ({
        version: 0.4,
        nodes: [],
        links: [],
        definitions: {
            subgraphs: [
                {
                    id: uuid,
                    name: "Sub A",
                    nodes: [],
                    links: [],
                    definitions: { subgraphs: [] },
                },
            ],
        },
    });
    const appSub = { graph: grapheSub };
    assert.strictEqual(pont.resoudreScope(appSub, "root"), undefined, "root = graphe racine");
    assert.strictEqual(pont.resoudreScope(appSub, uuid), uuid, "UUID passé tel quel");
    assert.strictEqual(pont.resoudreScope(appSub, "Sub A"), "Sub A", "nom passé tel quel");
    assert.strictEqual(
        pont.resoudreScope(appSub, "root \u203a Sub A [#0]"), uuid,
        "label MCP traduit en identifiant de subgraph",
    );
}

// ── 5. Chaîne complète : ordre reçu → exécuté → résultat posté ────────────

{
    const posts = [];
    const reponses = [
        // 1ᵉʳ POST état : le serveur renvoie un ORDRE de mutation.
        {
            ok: true, status: 200,
            donnees: { ok: true, ordres: [{ id: "c1", operation: "move_node", arguments: { id: 2, x: 7, y: 8 } }] },
        },
        // 2ᵉ POST : résultat de l'ordre.
        { ok: true, status: 200, donnees: { ok: true, known: true } },
        // 3ᵉ POST : republication après mutation.
        { ok: true, status: 200, donnees: { ok: true, ordres: [] } },
    ];
    globalThis.fetch = async (url, opts) => {
        posts.push({ url: url, corps: JSON.parse(opts.body) });
        const r = reponses[Math.min(posts.length - 1, reponses.length - 1)];
        return { ok: r.ok, status: r.status, json: async () => r.donnees };
    };

    await pont.tick();

    const etat = posts.filter((p) => p.url === "/aih/mcp/canvas");
    const resultat = posts.filter((p) => p.url === "/aih/mcp/canvas/resultat");
    assert.ok(etat.length >= 1, "un état doit être publié");
    assert.strictEqual(resultat.length, 1, "exactement un résultat d'ordre");
    assert.strictEqual(resultat[0].corps.id, "c1");
    assert.strictEqual(resultat[0].corps.ok, true, "l'ordre a réussi dans la page");
    assert.deepStrictEqual(
        [graphe.nodes[1].pos[0], graphe.nodes[1].pos[1]], [7, 8],
        "le nœud 2 a bien été déplacé par l'ordre",
    );
    assert.ok(resultat[0].corps.donnees.data, "le résultat porte les données de Blobby");
    assert.ok(resultat[0].corps.donnees.snapshot_id, "le résultat porte le snapshot d'annulation");
    assert.ok(etat[0].corps.workflow, "le premier état porte le graphe");
    assert.strictEqual(etat[0].corps.nom_fichier, null,
        "nom inconnu ⇒ null (jamais inventé)");
    assert.strictEqual(etat[0].corps.modifie, null,
        "« modifié » inconnu ⇒ null (jamais inventé)");
}

// ── 6. Anti-spam : un graphe inchangé n'est pas renvoyé ───────────────────

{
    const posts = [];
    globalThis.fetch = async (url, opts) => {
        posts.push({ url: url, corps: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true, ordres: [] }) };
    };
    assert.ok(pont.TICK_MS >= 500, "rythme du tick");
    await pont.tick();
    await pont.tick();
    const avecGraphe = posts.filter((p) => p.url === "/aih/mcp/canvas" && p.corps.workflow);
    assert.ok(avecGraphe.length <= 1, "le même graphe n'est pas publié deux fois");
    assert.ok(posts.some((p) => p.url === "/aih/mcp/canvas" && !p.corps.workflow),
        "le battement continue sans renvoyer le graphe");
}

// ── 7. Métadonnées : champs réellement présents, sinon null ───────────────

{
    globalThis.window.app.workflowManager = {
        activeWorkflow: { path: "workflows/demo.json", isModified: true },
    };
    const m = pont.metadonneesWorkflow(globalThis.window.app);
    assert.strictEqual(m.nom_fichier, "workflows/demo.json");
    assert.strictEqual(m.modifie, true);
    delete globalThis.window.app.workflowManager;
    const m2 = pont.metadonneesWorkflow(globalThis.window.app);
    assert.strictEqual(m2.nom_fichier, null);
    assert.strictEqual(m2.modifie, null);
}

console.log("PASS — pont canvas actif (7 sections)");

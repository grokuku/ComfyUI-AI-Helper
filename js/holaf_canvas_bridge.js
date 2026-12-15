/*
 * Copyright (C) 2026 Holaf
 * AIH — Pont « CANVAS ACTIF » entre la page ComfyUI et la passerelle MCP.
 *
 * Ce que fait ce module (aucun accès au DOM en écriture, aucune fenêtre) :
 *   1. il publie périodiquement l'état du graphe OUVERT dans cette page
 *      (app.graph.serialize(), format UI) sur POST /aih/mcp/canvas — SEULEMENT
 *      quand le graphe a changé (signature FNV-1a du JSON sérialisé) ;
 *   2. dans la même réponse HTTP, le serveur renvoie les ORDRES déposés par la
 *      passerelle MCP (outils visant le canvas actif) ; le pont les exécute
 *      sur le graphe VIVANT en réutilisant les opérations de Blobby
 *      (js/blobby_tools.js via dispatchToolCall : mêmes contrôles, même pile
 *      d'annulation de 10 niveaux) puis renvoie leur RÉSULTAT sur
 *      POST /aih/mcp/canvas/resultat.
 *
 * Côté serveur : aih/mcp_canvas.py (état en mémoire + file d'ordres + les
 * deux routes). L'authentification est celle du pack : route de MÊME ORIGINE,
 * donc couverte par le middleware CSRF existant (__init__.py).
 *
 * Règles tenues :
 *   - aucune écriture DOM de quelque nature que ce soit (pas de balisage
 *     injecté, pas d'attribut de présentation posé) : ce module ne fait que
 *     des fetch() et des appels d'API ;
 *   - aucune opération hors liste blanche : les outils shell / web / queue de
 *     Blobby ne sont JAMAIS exécutés par ce pont (le MCP a ses propres outils
 *     pour ça, avec leurs propres permissions) ;
 *   - une page fermée n'envoie rien : la péremption (60 s) est côté serveur ;
 *   - un tick ne chevauche jamais le précédent, et un moteur ComfyUI absent
 *     n'empêche pas le module de fonctionner (il réessaie au tick suivant).
 *
 * Constantes ci-dessous : ce ne sont PAS des réglages utilisateur (rien dans
 * blobby.json, aucun contrôle dans l'onglet « AIH · MCP »).
 */

import BlobbyTools from "./blobby_tools.js";

/** Route de publication d'état (et de récupération des ordres). */
const ROUTE_ETAT = "/aih/mcp/canvas";
/** Route qui renvoie le résultat d'un ordre exécuté dans la page. */
const ROUTE_RESULTAT = "/aih/mcp/canvas/resultat";

/** Rythme du tick : battement de présence + récupération des ordres. */
const TICK_MS = 1000;
/** Rythme de sérialisation du graphe (la graphe n'est envoyé que s'il a changé). */
const SERIALISATION_MS = 3000;
/** Nombre maximal d'ordres exécutés sur un même tick. */
const MAX_ORDRES_PAR_TICK = 8;
/** Plafond du corps envoyé au serveur (miroir de MAX_CORPS_OCTETS côté Python). */
const MAX_CORPS_OCTETS = 8 * 1024 * 1024;

/**
 * Opérations de Blobby autorisées par le pont. Volontairement EXPLICITE :
 * `run_shell`, `read_page`, `download_file`, `queue_prompt`, `interrupt`…
 * sont absents (le MCP a ses propres outils, avec leurs permissions).
 */
const OPERATIONS_BLOBBY = Object.freeze([
    "describe_workflow",
    "get_node_by_id",
    "get_node_widgets",
    "get_node_connections",
    "list_groups",
    "list_subgraphs",
    "set_widget_value",
    "set_node_title",
    "move_node",
    "set_node_mode",
    "add_node",
    "remove_node",
    "connect_nodes",
    "disconnect_nodes",
    "create_group",
    "edit_group",
]);

// ── Résolution défensive de l'application ComfyUI ────────────────────────────

function appCourant() {
    try {
        if (typeof window === "undefined") return null;
        const viaCompat = window.comfyAPI && window.comfyAPI.app && window.comfyAPI.app.app;
        return viaCompat || window.app || null;
    } catch (e) {
        return null;
    }
}

function grapheCourant(app) {
    const graphe = app && app.graph;
    return graphe && typeof graphe.serialize === "function" ? graphe : null;
}

/**
 * Workflow actif du frontend, ou null si aucun accès n'existe.
 *
 * Deux formes connues :
 *   - frontends anciens : `app.workflowManager.activeWorkflow` ;
 *   - frontends récents (v1.4x) : store Pinia « workflow »
 *     (`useWorkflowStore().activeWorkflow`) — lu via l'instance Pinia de
 *     l'application Vue. Si aucune des deux n'existe, on renvoie null : le nom
 *     et l'indicateur « modifié » sont alors simplement inconnus (jamais
 *     inventés).
 */
function workflowActif(app) {
    try {
        const direct = app && app.workflowManager && app.workflowManager.activeWorkflow;
        if (direct) return direct;
    } catch (e) { /* ignore */ }
    try {
        if (typeof document === "undefined") return null;
        const racine = document.querySelector("#app");
        const vue = racine && racine.__vue_app__;
        const pinia = vue && vue.config && vue.config.globalProperties
            && vue.config.globalProperties.$pinia;
        const magasins = pinia && pinia._s;
        const store = magasins && typeof magasins.get === "function" ? magasins.get("workflow") : null;
        const wf = store && store.activeWorkflow;
        if (wf) return wf;
    } catch (e) { /* ignore */ }
    return null;
}

/** { nom_fichier, modifie } — champs réellement présents, sinon null. */
function metadonneesWorkflow(app) {
    const wf = workflowActif(app);
    if (!wf) return { nom_fichier: null, modifie: null };
    let chemin = null;
    try {
        if (typeof wf.path === "string" && wf.path) chemin = wf.path;
        else if (typeof wf.key === "string" && wf.key) chemin = wf.key;
        else if (typeof wf.filename === "string" && wf.filename) chemin = wf.filename;
    } catch (e) { chemin = null; }
    let modifie = null;
    try {
        if (typeof wf.isModified === "boolean") modifie = wf.isModified;
    } catch (e) { modifie = null; }
    return { nom_fichier: chemin, modifie: modifie };
}

let _clientId = null;

/** Identifiant de CETTE page (battement serveur : « qui publie »). */
function idClient(app) {
    if (_clientId) return _clientId;
    let fourni = null;
    try {
        fourni = app && app.api && typeof app.api.clientId === "string" ? app.api.clientId : null;
    } catch (e) { fourni = null; }
    _clientId = fourni || ("page-" + Math.random().toString(36).slice(2) + Date.now().toString(36));
    return _clientId;
}

// ── Signature du graphe (FNV-1a 32 bits sur le JSON sérialisé) ──────────────

function empreinteGraphe(texte) {
    let h = 0x811c9dc5;
    for (let i = 0; i < texte.length; i++) {
        h ^= texte.charCodeAt(i);
        h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return "fnv1a:" + h.toString(16) + ":" + texte.length;
}

// ── Scope MCP (« root › Sub A [#0] ») → référence de subgraph pour Blobby ───

/** `undefined` = graphe racine ; sinon une référence acceptée par Blobby. */
function resoudreScope(app, scope) {
    if (!scope || typeof scope !== "string") return undefined;
    const texte = scope.trim();
    if (!texte || texte === "root") return undefined;
    // Pas un label MCP (UUID, nom exact, « current ») : Blobby sait le lire.
    if (texte.indexOf("\u203a") < 0) return texte;
    const morceaux = texte.split("\u203a").map((m) => m.trim()).filter(Boolean);
    if (!morceaux.length || morceaux[0] !== "root") return texte;
    let graphe = null;
    try {
        const g = grapheCourant(app);
        graphe = g ? g.serialize() : null;
    } catch (e) { graphe = null; }
    for (let i = 1; i < morceaux.length; i++) {
        const m = /^(.*)\s*\[#(\d+)\]$/.exec(morceaux[i]);
        if (!m || !graphe) return texte;
        const defs = graphe && graphe.definitions && Array.isArray(graphe.definitions.subgraphs)
            ? graphe.definitions.subgraphs
            : null;
        const index = Number(m[2]);
        if (!defs || !defs[index]) return texte;
        graphe = defs[index];
    }
    const id = graphe && typeof graphe.id === "string" && graphe.id ? graphe.id : null;
    return id || texte;
}

// ── Exécution des ordres sur le graphe vivant ───────────────────────────────

function contexteBlobby(app) {
    return {
        app: app,
        // Le pont exécute des mutations : « active » est le mode qui les
        // autorise. Les barrières shell / web / connaissance restent FERMÉES
        // (défaut sûr) en plus de la liste blanche OPERATIONS_BLOBBY.
        mode: "active",
        shellAccess: false,
        webRead: false,
        webDownload: false,
        knowledgeAccess: false,
    };
}

/** Déconnecte par identifiant de lien (résolution puis délégation à Blobby). */
async function deconnecterParLien(app, graphe, charge) {
    const idLien = charge.link_id;
    if (idLien === undefined || idLien === null) {
        return { ok: false, erreur: "link_id manquant" };
    }
    let lien = null;
    try {
        lien = graphe && graphe.links ? graphe.links[idLien] : null;
    } catch (e) { lien = null; }
    if (!lien) {
        return {
            ok: false,
            erreur: "lien " + idLien + " introuvable dans le graphe ouvert (le pont résout les liens du graphe racine)",
        };
    }
    const delegation = {
        from_id: lien.origin_id,
        from_slot: lien.origin_slot,
        to_id: lien.target_id,
    };
    if (charge.subgraph) delegation.subgraph = charge.subgraph;
    const res = await BlobbyTools.dispatchToolCall("disconnect_nodes", delegation, contexteBlobby(app));
    if (!res || res.ok !== true) {
        return { ok: false, erreur: (res && res.error) || "déconnexion refusée" };
    }
    return {
        ok: true,
        donnees: { data: res.data, action: res.action || null, snapshot_id: res.snapshotId || null },
    };
}

/**
 * Exécute une opération sur le graphe vivant.
 * @returns {Promise<{ok: boolean, donnees?: any, erreur?: string}>}
 */
async function executerOperation(operation, args) {
    const app = appCourant();
    const graphe = grapheCourant(app);
    if (!app || !graphe) {
        return { ok: false, erreur: "application ComfyUI indisponible (app.graph introuvable)" };
    }
    if (operation === "graph_json") {
        try {
            return { ok: true, donnees: graphe.serialize() };
        } catch (e) {
            return { ok: false, erreur: "sérialisation du graphe impossible : " + ((e && e.message) || e) };
        }
    }
    if (OPERATIONS_BLOBBY.indexOf(operation) < 0 && operation !== "disconnect_link") {
        return { ok: false, erreur: "opération inconnue pour le pont canvas : " + String(operation) };
    }
    const charge = Object.assign({}, args || {});
    const scope = resoudreScope(app, charge.subgraph);
    delete charge.subgraph;
    if (scope !== undefined) charge.subgraph = scope;
    if (operation === "disconnect_link") {
        return deconnecterParLien(app, graphe, charge);
    }
    let res = null;
    try {
        res = await BlobbyTools.dispatchToolCall(operation, charge, contexteBlobby(app));
    } catch (e) {
        return { ok: false, erreur: "échec de l'opération : " + ((e && e.message) || e) };
    }
    if (!res || res.ok !== true) {
        return { ok: false, erreur: (res && res.error) || "opération refusée par Blobby" };
    }
    return {
        ok: true,
        donnees: { data: res.data, action: res.action || null, snapshot_id: res.snapshotId || null },
    };
}

// ── Transport ───────────────────────────────────────────────────────────────

async function poster(route, corps) {
    const reponse = await fetch(route, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(corps),
    });
    let donnees = null;
    try { donnees = await reponse.json(); } catch (e) { donnees = null; }
    return { status: reponse.status, ok: !!reponse.ok, donnees: donnees };
}

async function traiterOrdre(ordre) {
    const id = ordre && typeof ordre.id === "string" ? ordre.id : null;
    if (!id) return;
    let resultat = null;
    try {
        const res = await executerOperation(String(ordre.operation || ""), ordre.arguments || {});
        resultat = res.ok
            ? { id: id, ok: true, donnees: res.donnees }
            : { id: id, ok: false, erreur: String(res.erreur || "opération refusée") };
    } catch (e) {
        resultat = { id: id, ok: false, erreur: (e && e.message) || String(e) };
    }
    try {
        await poster(ROUTE_RESULTAT, resultat);
    } catch (e) {
        // Le serveur tranchera par timeout : l'appel MCP rendra une erreur
        // lisible plutôt qu'un faux succès.
    }
}

// ── Boucle (un seul tick à la fois) ─────────────────────────────────────────

let enVol = false;
let signatureEnvoyee = null;
let derniereSerialisation = 0;
let tropVolumineux = false;

async function tick() {
    if (enVol) return;
    enVol = true;
    try {
        const app = appCourant();
        const graphe = grapheCourant(app);
        const maintenant = Date.now();
        let charge = null;
        let signature = null;
        if (graphe && !tropVolumineux && maintenant - derniereSerialisation >= SERIALISATION_MS) {
            derniereSerialisation = maintenant;
            try {
                charge = graphe.serialize();
                const texte = JSON.stringify(charge);
                if (charge && texte) {
                    signature = empreinteGraphe(texte);
                    if (signature === signatureEnvoyee) charge = null; // rien n'a changé
                    else if (texte.length > MAX_CORPS_OCTETS) {
                        charge = null;
                        tropVolumineux = true;
                        signature = null;
                    }
                } else {
                    charge = null;
                }
            } catch (e) {
                charge = null;
                signature = null;
            }
        }
        const corps = { client: idClient(app) };
        // Les métadonnées suivent à chaque battement : elles peuvent changer
        // sans que le graphe change (enregistrement ⇒ « modifié » retombe).
        let meta = null;
        try { meta = metadonneesWorkflow(app); } catch (e) { meta = null; }
        if (meta) {
            corps.nom_fichier = meta.nom_fichier;
            corps.modifie = meta.modifie;
        }
        if (charge) {
            corps.signature = signature;
            corps.workflow = charge;
        } else if (signature) {
            corps.signature = signature;
        }
        const reponse = await poster(ROUTE_ETAT, corps);
        if (reponse.status === 413) {
            // Graphe trop volumineux pour le pont : on cesse de le renvoyer (le
            // battement continue, les outils le diront honnêtement).
            tropVolumineux = true;
            signatureEnvoyee = signature || signatureEnvoyee;
        } else if (reponse.ok && signature && charge) {
            signatureEnvoyee = signature;
        }
        const ordres = reponse && reponse.donnees && Array.isArray(reponse.donnees.ordres)
            ? reponse.donnees.ordres
            : [];
        let executes = 0;
        for (const ordre of ordres.slice(0, MAX_ORDRES_PAR_TICK)) {
            await traiterOrdre(ordre);
            executes++;
        }
        if (executes > 0) {
            // Une mutation vient d'avoir lieu : on republie sans attendre.
            signatureEnvoyee = null;
            derniereSerialisation = 0;
        }
    } catch (e) {
        // Réseau absent, serveur en cours de démarrage : on réessaiera.
    } finally {
        enVol = false;
    }
}

// ── Démarrage (jamais dans un contexte sans DOM : tests Node) ───────────────

let minuteur = null;
let minuteurDepart = null;

function demarrer() {
    if (minuteur !== null) return minuteur;
    if (typeof window === "undefined" || typeof fetch !== "function") return null;
    minuteur = setInterval(tick, TICK_MS);
    try {
        if (typeof document !== "undefined" && document.addEventListener) {
            document.addEventListener("visibilitychange", () => {
                // Un onglet réactivé rattrape immédiatement (les navigateurs
                // ralentissent les minuteurs des onglets masqués).
                if (!document.hidden) tick();
            });
        }
    } catch (e) { /* ignore */ }
    // Premier tick décalé : laisse le frontend finir de charger le graphe.
    minuteurDepart = setTimeout(tick, Math.min(TICK_MS, 1500));
    return minuteur;
}

function arreter() {
    if (minuteur !== null) {
        clearInterval(minuteur);
        minuteur = null;
    }
    if (minuteurDepart !== null) {
        clearTimeout(minuteurDepart);
        minuteurDepart = null;
    }
}

if (typeof window !== "undefined") {
    demarrer();
    window.HolafCanvasBridge = {
        demarrer: demarrer,
        arreter: arreter,
        tick: tick,
        // Exposé pour les tests et le diagnostic (aucun état utilisateur ici).
        interne: {
            empreinteGraphe: empreinteGraphe,
            resoudreScope: resoudreScope,
            executerOperation: executerOperation,
            metadonneesWorkflow: metadonneesWorkflow,
            OPERATIONS_BLOBBY: OPERATIONS_BLOBBY,
            TICK_MS: TICK_MS,
            SERIALISATION_MS: SERIALISATION_MS,
        },
    };
}

export {
    demarrer,
    arreter,
    tick,
    empreinteGraphe,
    resoudreScope,
    executerOperation,
    metadonneesWorkflow,
    OPERATIONS_BLOBBY,
    TICK_MS,
    SERIALISATION_MS,
};

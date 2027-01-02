/*
 * Copyright (C) Holaf — ComfyUI-AI-Helper.
 * Holaf Utilities — panneau « Stockage » (équivalent WinDirStat).
 *
 * ── Rôle ────────────────────────────────────────────────────────────────────
 * Panneau OVERLAY (même gestionnaire que le terminal et la galerie :
 * `HolafPanelManager`), posé sur la page ComfyUI, PLUS une page autonome
 * (`GET /aih/storage/view`) ouverte dans un NOUVEL ONGLET — exactement le
 * mécanisme de la galerie :
 *
 *     galerie : js/holaf_image_viewer.js  detachToStandalone() → window.open('/holaf/view', '_blank')
 *     stockage: js/holaf_storage.js       detachToStandalone() → window.open('/aih/storage/view', '_blank')
 *
 * Dans les deux cas la page autonome charge les MÊMES feuilles de style
 * (`holaf_themes.css` + `holaf_shared_panel.css` + la feuille de l'outil) et le
 * MÊME module, puis appelle `initStandalone*()` : le skin (mode clair/sombre,
 * accent, polices, icônes, fond) et les fonctionnalités sont donc identiques.
 *
 * Ce que fait l'outil : treemap squarifié (rectangles proportionnels à la
 * taille, colorés par catégorie), liste arborescente triable avec cases à
 * cocher, fil d'Ariane (drill-down), barre d'actions (supprimer / déplacer /
 * révéler), modale de confirmation, états scan / vide / erreur.
 *
 * ── Sécurité ───────────────────────────────────────────────────────────────
 * TOUT nom venant du disque (fichier, dossier, racine, message d'erreur du
 * serveur) passe par `escapeHtml()` avant toute interpolation `innerHTML`.
 * Les actions destructrices sont confirmées par une modale explicite ; le
 * serveur revalide de son côté (confinement des chemins : aih/storage.py).
 *
 * ── Tests ──────────────────────────────────────────────────────────────────
 * js/test_holaf_storage.mjs (helpers purs + panneau en jsdom).
 */

import "./aih_strings.js";
import { HolafPanelManager } from "./holaf_panel_manager.js";
import { holafExtUrl } from "./holaf_ext_base.js";
import { aihIconSvg } from "./aih_icons.js";
import { HolafFetch, HolafFetchError } from "./vendor/holaf/holaf-fetch.js";
import { applyPersistedTheme, applyThemeState, loadThemeState, saveThemeState } from "./holaf_themes.js";
import { showToast } from "./aih_toast_bridge.js";
import { app } from "./holaf_api_compat.js";

// Helper i18n central : traduit via AIH.I18n (clé brute si absente).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === "function" ? I.t(key, params) : key;
};

// ── Constantes ───────────────────────────────────────────────────────────

export const PANEL_ID = "holaf-storage-panel";

/** Chemin de la page autonome (même rôle que /holaf/view pour la galerie). */
export const STANDALONE_PATH = "/aih/storage/view";

/** Routes du groupe « storage » (aih/storage.py). */
export const API = {
    roots: "/aih/storage/roots",
    scan: "/aih/storage/scan",
    status: "/aih/storage/scan/status",
    cancel: "/aih/storage/scan/cancel",
    remove: "/aih/storage/delete",
    move: "/aih/storage/move",
    reveal: "/aih/storage/reveal",
};

/** Taille en dessous de laquelle un fichier est ignoré (1 Mio, contrat backend). */
export const MIN_SIZE_DEFAULT = 1024 * 1024;

/** Couleurs du treemap (le backend renvoie déjà la catégorie de chaque fichier). */
export const CATEGORY_COLORS = {
    safetensors: "#4CAF50",
    ckpt: "#D8700D",
    gguf: "#8B7BF0",
    "pytorch_model.bin": "#E0B341",
    bin: "#D9583C",
    vae: "#2E9EB5",
    lora: "#4C82D8",
    other: "#7A7A7A",
};

/** Ordre de la légende (identique à `aih/storage.py::CATEGORIES`). */
export const CATEGORY_ORDER = [
    "safetensors",
    "ckpt",
    "gguf",
    "pytorch_model.bin",
    "bin",
    "vae",
    "lora",
    "other",
];

/** Couleur d'un dossier (coloriage « dossier ») : palette cyclique stable. */
const FOLDER_COLORS = [
    "#4C82D8",
    "#4CAF50",
    "#D8700D",
    "#8B7BF0",
    "#2E9EB5",
    "#E0B341",
    "#D9583C",
    "#7A7A7A",
];

/** Profondeur maximale de descente du treemap (lisibilité). */
export const TREEMAP_MAX_DEPTH = 4;

/** Marge interne (px) entre le cadre du treemap et ses cellules : minimale,
 *  le treemap doit occuper TOUT l'espace alloué. */
export const TREEMAP_PADDING = 2;

/** Dimensions de repli quand le conteneur n'est pas mesurable (panneau masqué,
 *  jsdom) — le rendu réel utilise TOUJOURS la taille mesurée du conteneur. */
export const TREEMAP_FALLBACK = { width: 960, height: 800 };

/** Largeur de la colonne de droite (liste arborescente) : défaut + bornes. */
export const LIST_WIDTH_KEY = "holaf_storage_list_width";
export const LIST_WIDTH_DEFAULT = 470;
export const LIST_WIDTH_MIN = 220;
export const LIST_WIDTH_MAX_RATIO = 0.5;

// ── Helpers PURS (testables sans DOM) ────────────────────────────────────

/**
 * Mesure la boîte du treemap : le SVG est construit À LA TAILLE EXACTE du
 * conteneur (aucune lettre morte autour), donc il faut la connaître AVANT le
 * rendu. `clientWidth/clientHeight` d'abord (le plus fiable), puis
 * `getBoundingClientRect`, puis les dimensions de repli.
 *
 * @returns {{width: number, height: number}} tailles entières > 0
 */
export function measureTreemapBox(el) {
    let width = Number(el && el.clientWidth) || 0;
    let height = Number(el && el.clientHeight) || 0;
    if ((width <= 0 || height <= 0) && el && typeof el.getBoundingClientRect === "function") {
        const box = el.getBoundingClientRect() || {};
        width = width > 0 ? width : Number(box.width) || 0;
        height = height > 0 ? height : Number(box.height) || 0;
    }
    return {
        width: width > 0 ? Math.round(width) : TREEMAP_FALLBACK.width,
        height: height > 0 ? Math.round(height) : TREEMAP_FALLBACK.height,
    };
}

/**
 * Borne la largeur de la colonne de droite : `LIST_WIDTH_MIN` au minimum,
 * `LIST_WIDTH_MAX_RATIO` de la largeur du panneau au maximum (le treemap garde
 * donc toujours la moitié de la place). Une largeur `mainWidth` inconnue
 * (0 : panneau masqué, mesure impossible) n'applique AUCUNE borne haute.
 */
export function clampListWidth(width, mainWidth) {
    // Absent/illisible → largeur par défaut ; une valeur numérique (même 0 ou
    // négative après un glisser extrême) est simplement BORNÉE.
    const raw = width === null || width === undefined || width === "" ? NaN : Number(width);
    const value = Number.isFinite(raw) ? raw : LIST_WIDTH_DEFAULT;
    const avail = Number(mainWidth) || 0;
    const max = avail > 0
        ? Math.max(LIST_WIDTH_MIN, Math.floor(avail * LIST_WIDTH_MAX_RATIO))
        : Number.POSITIVE_INFINITY;
    return Math.round(Math.max(LIST_WIDTH_MIN, Math.min(max, value)));
}

/** Largeur de liste persistée (localStorage), ou `null` si absente/illisible. */
export function loadListWidth() {
    try {
        const store = typeof localStorage !== "undefined" ? localStorage : null;
        if (!store) return null;
        const value = Number(store.getItem(LIST_WIDTH_KEY));
        return Number.isFinite(value) && value > 0 ? value : null;
    } catch (e) {
        return null;
    }
}

/** Persiste la largeur de liste (silencieux si localStorage est indisponible). */
export function saveListWidth(width) {
    try {
        const store = typeof localStorage !== "undefined" ? localStorage : null;
        const value = Number(width);
        if (!store || !Number.isFinite(value) || value <= 0) return;
        store.setItem(LIST_WIDTH_KEY, String(Math.round(value)));
    } catch (e) {
        /* navigation privée / quota : la largeur reste simplement éphémère */
    }
}

/** Échappe une valeur pour toute interpolation `innerHTML` (texte ET attribut). */
export function escapeHtml(value) {
    return String(value === undefined || value === null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/** Taille lisible à la française : « 111,4 Go », « 983 Mo », « 0 o ». */
export function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return "0 o";
    if (n < 1024) return `${Math.round(n)} o`;
    const units = ["Ko", "Mo", "Go", "To"];
    let value = n / 1024;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    const unit = units[index];
    const digits = unit === "Go" || unit === "To" ? 1 : 0;
    const text = digits ? value.toFixed(1).replace(".", ",") : String(Math.round(value));
    return `${text} ${unit}`;
}

/** Pourcentage à la française : « 21,4 % ». */
export function formatPct(part, total) {
    const p = Number(part) || 0;
    const tt = Number(total) || 0;
    if (tt <= 0) return "0,0 %";
    return `${((p / tt) * 100).toFixed(1).replace(".", ",")} %`;
}

/** Date courte « 12/03/2025 » (ou « — » pour un dossier / une date absente). */
export function formatDate(node) {
    if (!node || node.kind === "dir") return "—";
    const epoch = Number(node.mtime);
    if (!Number.isFinite(epoch) || epoch <= 0) return "—";
    const date = new Date(epoch * 1000);
    if (Number.isNaN(date.getTime())) return "—";
    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    return `${dd}/${mm}/${date.getFullYear()}`;
}

/** Couleur d'un fichier selon sa catégorie (repli : « autres »). */
export function categoryColor(category) {
    return CATEGORY_COLORS[category] || CATEGORY_COLORS.other;
}

/** Couleur stable d'un dossier (coloriage « dossier »). */
export function folderColor(index) {
    const i = Math.abs(Number(index) || 0) % FOLDER_COLORS.length;
    return FOLDER_COLORS[i];
}

/** Empreinte stable d'une chaîne (coloriage « dossier » déterministe). */
function hashString(value) {
    const text = String(value === undefined || value === null ? "" : value);
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
        hash = (hash * 31 + text.charCodeAt(i)) | 0;
    }
    return Math.abs(hash);
}

/** Dossier parent d'un chemin (``/a/b/c`` → ``/a/b``). */
export function dirnameOf(path) {
    const value = String(path || "");
    const index = value.lastIndexOf("/");
    return index > 0 ? value.slice(0, index) : "";
}

/**
 * Couleur d'un nœud en coloriage « dossier » : fonction du DOSSIER (chemin du
 * dossier lui-même, ou dossier parent pour un fichier) — donc stable d'un
 * rendu à l'autre, y compris dans la légende.
 */
export function folderColorFor(path, isDir = false) {
    const key = isDir ? String(path || "") : dirnameOf(path);
    return folderColor(hashString(key));
}

/**
 * Nom affiché d'un dossier : un seul « / » final, jamais « models// ».
 * Les séparateurs Windows (« \ ») sont acceptés à l'entrée — un libellé
 * calculé depuis un chemin Windows ne doit pas produire « models\/ ».
 */
export function dirLabel(name) {
    return `${String(name === undefined || name === null ? "" : name).replace(/[\\/]+$/, "")}/`;
}

/** Tronque un libellé à `maxChars` caractères (ellipse « … »). */
export function truncate(text, maxChars) {
    const value = String(text === undefined || text === null ? "" : text);
    const max = Math.max(1, Math.floor(Number(maxChars) || 1));
    if (value.length <= max) return value;
    if (max <= 1) return "…";
    return value.slice(0, max - 1) + "…";
}

// ── Treemap : algorithme de squarification (Bruls, Huizing, van Wijk) ────

/** Pire rapport d'aspect d'une rangée de cellules (plus petit = mieux). */
function worstAspect(cells, rowArea, shortSide) {
    if (!(rowArea > 0) || !(shortSide > 0)) return Infinity;
    const short2 = shortSide * shortSide;
    const area2 = rowArea * rowArea;
    let worst = 0;
    for (const cell of cells) {
        if (!(cell.area > 0)) return Infinity;
        const ratio = (cell.area * short2) / area2;
        if (ratio > worst) worst = ratio;
        const inverse = 1 / ratio;
        if (inverse > worst) worst = inverse;
    }
    return worst;
}

/**
 * Dispose `items` (déjà triés par taille décroissante) dans le rectangle
 * `(x, y, w, h)` : chaque cellule a une AIRE proportionnelle à `item.size`.
 *
 * @returns {Array<{item: Object, x: number, y: number, w: number, h: number}>}
 */
export function squarify(items, x, y, w, h) {
    const out = [];
    const list = (items || []).filter((item) => item && Number(item.size) > 0);
    const total = list.reduce((sum, item) => sum + Number(item.size), 0);
    if (!(total > 0) || !(w > 0) || !(h > 0)) return out;
    const scale = (w * h) / total;
    const rest = list.map((item) => ({ item, area: Number(item.size) * scale }));

    let rx = x;
    let ry = y;
    let rw = w;
    let rh = h;
    while (rest.length) {
        const shortSide = Math.min(rw, rh);
        const row = [];
        let rowArea = 0;
        let bestRatio = Infinity;
        while (rest.length) {
            const candidate = rest[0];
            const nextArea = rowArea + candidate.area;
            const ratio = worstAspect(row.concat([candidate]), nextArea, shortSide);
            if (row.length && ratio > bestRatio) break;
            row.push(rest.shift());
            rowArea = nextArea;
            bestRatio = ratio;
        }
        if (!(rowArea > 0)) break;
        if (rw >= rh) {
            const columnWidth = rowArea / rh;
            let cy = ry;
            for (const cell of row) {
                const cellHeight = (cell.area / rowArea) * rh;
                out.push({ item: cell.item, x: rx, y: cy, w: columnWidth, h: cellHeight });
                cy += cellHeight;
            }
            rx += columnWidth;
            rw -= columnWidth;
        } else {
            const rowHeight = rowArea / rw;
            let cx = rx;
            for (const cell of row) {
                const cellWidth = (cell.area / rowArea) * rw;
                out.push({ item: cell.item, x: cx, y: ry, w: cellWidth, h: rowHeight });
                cx += cellWidth;
            }
            ry += rowHeight;
            rh -= rowHeight;
        }
    }
    return out;
}

/** Enfants exploitables d'un nœud (taille > 0), triés par taille décroissante. */
function sizedChildren(node) {
    return ((node && node.children) || [])
        .filter((child) => child && Number(child.size) > 0)
        .slice()
        .sort((a, b) => Number(b.size) - Number(a.size));
}

/**
 * Construit le SVG du treemap (chaîne) pour le nœud `node` (dossier de vue).
 *
 * `options` : `{ width, height, total, colorBy ("category"|"folder"), selected, padding }`.
 * `width`/`height` sont la taille RÉELLE du conteneur (mesurée par
 * `measureTreemapBox`) : le `viewBox` a donc exactement les proportions de la
 * zone allouée et les cellules la remplissent entièrement (aucune marge vide).
 * `selected` (Set|Array de chemins) marque les cellules sélectionnées : classe
 * `tm-sel` (+ `data-selected="1"`) sur le rectangle, liseré d'accent et coche
 * dessinés EN DERNIER (donc toujours au-dessus des cellules voisines).
 * NB : la classe est `tm-sel` et NON `sel` — `#holaf-storage-panel .sel` est le
 * style des listes déroulantes (hauteur fixe 28 px) et écraserait la géométrie
 * du rectangle (les propriétés CSS `height`/`width` priment sur les attributs
 * SVG).
 */
export function buildTreemapSvg(node, options = {}) {
    const width = Math.max(1, Math.round(Number(options.width) || TREEMAP_FALLBACK.width));
    const height = Math.max(1, Math.round(Number(options.height) || TREEMAP_FALLBACK.height));
    const colorBy = options.colorBy === "folder" ? "folder" : "category";
    const total = Number(options.total) || Number(node && node.size) || 0;
    const padRaw = Number(options.padding);
    const padding = Number.isFinite(padRaw) && padRaw >= 0 ? padRaw : TREEMAP_PADDING;
    const selected = options.selected instanceof Set
        ? options.selected
        : new Set(Array.isArray(options.selected) ? options.selected : []);
    const parts = [
        `<rect x="0" y="0" width="${width}" height="${height}" rx="4" fill="#191919" stroke="#3F3F3F" stroke-width="1"/>`,
    ];
    // Liserés + coches des cellules sélectionnées : dessinés APRÈS tout le reste
    // pour rester visibles même si un voisin est rendu plus tard.
    const overlays = [];

    const fillOf = (item) =>
        colorBy === "folder"
            ? folderColorFor(item.path, item.kind === "dir")
            : categoryColor(item.category);

    const renderFile = (item, cell) => {
        const color = fillOf(item);
        const isSelected = selected.has(item.path);
        parts.push(
            `<rect x="${cell.x.toFixed(1)}" y="${cell.y.toFixed(1)}" width="${Math.max(0, cell.w).toFixed(1)}" ` +
                `height="${Math.max(0, cell.h).toFixed(1)}" rx="2" fill="${color}" fill-opacity="0.68" ` +
                `stroke="rgba(0,0,0,.5)" stroke-width="0.8" ` +
                `class="tm-file${isSelected ? " tm-sel" : ""}" data-key="${escapeHtml(item.path)}" ` +
                `data-selected="${isSelected ? "1" : "0"}"/>`
        );
        // Liseré épais (couleur d'accent) + voile de contraste + coche : la
        // sélection doit sauter aux yeux, quelle que soit la couleur de la cellule.
        if (isSelected) {
            overlays.push(
                `<rect x="${(cell.x + 2).toFixed(1)}" y="${(cell.y + 2).toFixed(1)}" ` +
                    `width="${Math.max(0, cell.w - 4).toFixed(1)}" ` +
                    `height="${Math.max(0, cell.h - 4).toFixed(1)}" rx="2" ` +
                    `class="tm-selover" pointer-events="none"/>`,
                `<rect x="${(cell.x + 1).toFixed(1)}" y="${(cell.y + 1).toFixed(1)}" ` +
                    `width="${Math.max(0, cell.w - 2).toFixed(1)}" ` +
                    `height="${Math.max(0, cell.h - 2).toFixed(1)}" rx="2" ` +
                    `class="tm-selring" pointer-events="none"/>`
            );
            if (cell.w > 24 && cell.h > 24) {
                const r = 7;
                const cx = cell.x + cell.w - r - 4;
                const cy = cell.y + r + 4;
                overlays.push(
                    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" class="tm-selbadge" pointer-events="none"/>` +
                        `<path d="M ${(cx - 3.2).toFixed(1)} ${cy.toFixed(1)} l 2.3 2.4 l 4 -4.8" ` +
                        `class="tm-selcheck" pointer-events="none"/>`
                );
            }
        }
        if (cell.w > 62 && cell.h > 16) {
            const chars = Math.max(3, Math.floor((cell.w - 10) / 5.6));
            parts.push(
                `<text x="${(cell.x + 5).toFixed(1)}" y="${(cell.y + 14).toFixed(1)}" class="tm-filelab">` +
                    `${escapeHtml(truncate(item.name, chars))}</text>`
            );
            if (cell.h > 30) {
                parts.push(
                    `<text x="${(cell.x + 5).toFixed(1)}" y="${(cell.y + 28).toFixed(1)}" class="tm-filesz">` +
                        `${escapeHtml(formatBytes(item.size))}</text>`
                );
            }
        }
    };

    const renderDir = (item, cell, depth) => {
        parts.push(
            `<rect x="${cell.x.toFixed(1)}" y="${cell.y.toFixed(1)}" width="${Math.max(0, cell.w).toFixed(1)}" ` +
                `height="${Math.max(0, cell.h).toFixed(1)}" rx="2" fill="#232323" stroke="#4E4E4E" ` +
                `stroke-width="1" class="tm-dir"/>`
        );
        const labelHeight = 16;
        const labelled = cell.w > 44 && cell.h > 34;
        if (labelled) {
            const chars = Math.max(3, Math.floor((cell.w - 14) / 6.4));
            parts.push(
                `<text x="${(cell.x + 5).toFixed(1)}" y="${(cell.y + 13).toFixed(1)}" class="tm-dirlab">` +
                    `${escapeHtml(truncate(item.name, chars))}/ · ${escapeHtml(formatBytes(item.size))}</text>`
            );
        }
        const inner = labelled
            ? {
                  x: cell.x + 3,
                  y: cell.y + labelHeight + 2,
                  w: cell.w - 6,
                  h: cell.h - labelHeight - 4,
              }
            : cell;
        if (inner.w > 10 && inner.h > 10 && depth < TREEMAP_MAX_DEPTH) {
            renderChildren(item, inner, depth + 1);
        }
    };

    const renderChildren = (parent, rect, depth) => {
        const kids = sizedChildren(parent);
        if (!kids.length) return;
        for (const cell of squarify(kids, rect.x, rect.y, rect.w, rect.h)) {
            if (cell.item.kind === "dir") renderDir(cell.item, cell, depth);
            else renderFile(cell.item, cell);
        }
    };

    renderChildren(
        node,
        { x: padding, y: padding, w: width - padding * 2, h: height - padding * 2 },
        1
    );
    return (
        `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" ` +
        `class="tm-svg" data-total="${escapeHtml(total)}">${parts.join("")}${overlays.join("")}</svg>`
    );
}

/** Nœud correspondant à un `data-key` (chemin) dans l'arbre `node` (ou null). */
export function findByPath(node, path) {
    if (!node || path === undefined || path === null) return null;
    const stack = [node];
    while (stack.length) {
        const current = stack.pop();
        if (!current) continue;
        if (current.path === path) return current;
        for (const child of current.children || []) stack.push(child);
    }
    return null;
}

/** Contenu (HTML échappé) de l'infobulle d'un nœud du treemap. */
export function treemapTipHtml(node, ctx = {}) {
    if (!node) return "";
    const total = Number(ctx.total) || 0;
    const rootLabel = ctx.rootLabel || "";
    const lines = [];
    lines.push(`<div class="t1">${escapeHtml(node.kind === "dir" ? node.name + "/" : node.name)}</div>`);
    lines.push(
        `<div class="t2">${escapeHtml(formatBytes(node.size))} · ${escapeHtml(formatPct(node.size, total))} de ${escapeHtml(rootLabel)}</div>`
    );
    if (node.kind === "dir") {
        lines.push(
            `<div class="t3">${escapeHtml(String(node.file_count || 0))} fichiers · ${escapeHtml(String(node.dir_count || 0))} dossiers</div>`
        );
    } else {
        lines.push(
            `<div class="t3">${escapeHtml(ctx.folder || "")}${ctx.folder ? " · " : ""}${escapeHtml(String(node.category || ""))}</div>`
        );
        lines.push(
            `<div class="t3">${escapeHtml(t("st.modified", { date: formatDate(node) }))}</div>`
        );
    }
    return lines.join("");
}

// ── Tri + aplatissement de la liste arborescente ─────────────────────────

/** Trie une liste de nœuds selon `{key: "name"|"size"|"pct"|"date", dir: 1|-1}`. */
export function sortEntries(entries, sort) {
    const key = (sort && sort.key) || "size";
    const dir = sort && Number(sort.dir) === 1 ? 1 : -1;
    const valueOf = (node) => {
        if (key === "name") return String(node.name || "").toLowerCase();
        if (key === "date") {
            if (node.kind === "dir") return Number.NEGATIVE_INFINITY;
            return Number(node.mtime) || 0;
        }
        return Number(node.size) || 0;
    };
    return (entries || []).slice().sort((a, b) => {
        const va = valueOf(a);
        const vb = valueOf(b);
        let cmp;
        if (typeof va === "string" || typeof vb === "string") {
            cmp = String(va).localeCompare(String(vb), "fr");
        } else {
            cmp = va - vb;
        }
        if (cmp === 0) cmp = String(a.name || "").localeCompare(String(b.name || ""), "fr");
        return cmp * dir;
    });
}

/**
 * Aplatit l'arbre en lignes visibles (dossiers déployés selon `expanded`).
 * @returns {Array<{node: Object, depth: number}>}
 */
export function flattenTree(node, expanded, sort, depth = 0, out = []) {
    const kids = sortEntries(sizedChildren(node), sort);
    for (const kid of kids) {
        out.push({ node: kid, depth });
        if (kid.kind === "dir" && expanded && expanded.has(kid.path)) {
            flattenTree(kid, expanded, sort, depth + 1, out);
        }
    }
    return out;
}

/** Tous les fichiers sous un nœud (dossiers inclus). */
export function collectFiles(node, out = []) {
    if (!node) return out;
    if (node.kind === "file") {
        out.push(node);
        return out;
    }
    for (const child of node.children || []) collectFiles(child, out);
    return out;
}

/** Filtre l'arbre par nom/extension : les totaux sont RECALCULÉS. */
export function filterTree(node, query) {
    const needle = String(query || "").trim().toLowerCase();
    if (!needle) return node;
    const walk = (current) => {
        if (!current) return null;
        if (current.kind === "file") {
            return String(current.name || "").toLowerCase().includes(needle) ? current : null;
        }
        const kids = (current.children || []).map(walk).filter(Boolean);
        if (!kids.length) return null;
        return Object.assign({}, current, {
            children: kids,
            size: kids.reduce((sum, kid) => sum + (Number(kid.size) || 0), 0),
            file_count: kids.reduce((sum, kid) => sum + (Number(kid.file_count) || 0), 0),
            dir_count: kids.reduce(
                (sum, kid) => sum + (kid.kind === "dir" ? 1 + (Number(kid.dir_count) || 0) : 0),
                0
            ),
        });
    };
    return walk(node);
}

// ── Le panneau ───────────────────────────────────────────────────────────

export const holafStorage = {
    panelElements: null,
    contentEl: null,
    els: {},
    isInitialized: false,

    state: {
        roots: [],
        capabilities: {},
        scan: null,
        rootFilter: "all",
        includeSmall: false,
        minSize: MIN_SIZE_DEFAULT,
        query: "",
        colorBy: "category",
        sort: { key: "size", dir: -1 },
        currentDir: [],
        expanded: new Set(),
        selected: new Set(),
        hoverPath: null,
        // Largeur de la colonne de droite (px) : `null` = défaut de la feuille
        // de style ; sinon valeur de l'utilisateur (persistée en localStorage).
        listWidth: null,
        scanning: false,
        progress: null,
        jobId: null,
        error: null,
        dialog: null,
    },

    // ── Cycle de vie ────────────────────────────────────────────────────

    async init() {
        if (this.isInitialized) return;
        this.isInitialized = true;
        const standalone = window.location.pathname === STANDALONE_PATH;
        if (standalone && document.body) {
            document.body.classList.add("holaf-standalone-mode");
        }
        // Même thème que le panneau dans ComfyUI : mode clair/sombre + accent
        // persistés (localStorage, même origine) — la page autonome n'a donc
        // PAS de palette figée.
        try {
            applyPersistedTheme(document.body);
        } catch (e) {
            console.warn("[Holaf Storage] applyPersistedTheme:", e);
        }
        const cssId = "holaf-storage-styles";
        if (!document.getElementById(cssId)) {
            const link = document.createElement("link");
            link.id = cssId;
            link.rel = "stylesheet";
            link.type = "text/css";
            link.href = holafExtUrl("css/holaf_storage_styles.css");
            document.head.appendChild(link);
        }
        document.addEventListener("keydown", (event) => this._onKeyDown(event));
    },

    async show() {
        if (!this.panelElements || !this.panelElements.panelEl) {
            await this.createPanel();
            if (!this.panelElements || !this.panelElements.panelEl) return;
        }
        const panelEl = this.panelElements.panelEl;
        const visible = panelEl.style.display === "flex";
        if (visible && window.location.pathname !== STANDALONE_PATH) {
            this.hide();
            return;
        }
        panelEl.style.display = "flex";
        HolafPanelManager.bringToFront(panelEl);
        if (!this.state.roots.length) await this._loadRoots();
        if (!this.state.scan && !this.state.scanning) await this._startScan(false);
        else this.render();
    },

    hide() {
        if (this.panelElements && this.panelElements.panelEl) {
            this.panelElements.panelEl.style.display = "none";
            this._closeDialog();
        }
    },

    closePanel() {
        if (this.panelElements && this.panelElements.panelEl) {
            HolafPanelManager.unregister(this.panelElements.panelEl);
            this.hide();
        }
    },

    /**
     * Ouvre l'outil dans un NOUVEL ONGLET — même mécanisme que la galerie
     * (`window.open('/holaf/view', '_blank')` + fermeture du panneau).
     */
    detachToStandalone() {
        const opened = window.open(STANDALONE_PATH, "_blank");
        this.closePanel();
        return opened;
    },

    // ── Construction du panneau ─────────────────────────────────────────

    async createPanel() {
        if (this.panelElements && this.panelElements.panelEl) return;

        const headerControls = document.createElement("div");
        headerControls.className = "holaf-header-button-group";

        const standalone = window.location.pathname === STANDALONE_PATH;
        if (!standalone) {
            const popOut = document.createElement("button");
            popOut.className = "holaf-header-button";
            popOut.id = "holaf-storage-popout";
            popOut.title = t("st.popOut");
            popOut.dataset.role = "popout";
            popOut.innerHTML = aihIconSvg("external-link", { size: 15 });
            popOut.onclick = (event) => {
                event.stopPropagation();
                this.detachToStandalone();
            };
            headerControls.appendChild(popOut);
        }

        const themeButton = document.createElement("button");
        themeButton.className = "holaf-header-button";
        themeButton.id = "holaf-storage-theme";
        themeButton.title = t("st.theme");
        themeButton.innerHTML = aihIconSvg("sun", { size: 15 });
        themeButton.onclick = (event) => {
            event.stopPropagation();
            this._toggleMode();
        };
        headerControls.appendChild(themeButton);

        const title = document.createDocumentFragment();
        const titleIcon = document.createElement("span");
        titleIcon.className = "st-title-icon";
        titleIcon.innerHTML = aihIconSvg("hard-drive", { size: 17 });
        titleIcon.style.color = "var(--holaf-accent-color)";
        titleIcon.style.marginRight = "6px";
        titleIcon.style.display = "inline-flex";
        titleIcon.style.verticalAlign = "-3px";
        title.appendChild(titleIcon);
        title.appendChild(document.createTextNode(t("st.title")));

        try {
            this.panelElements = HolafPanelManager.createPanel({
                id: PANEL_ID,
                title,
                headerContent: headerControls,
                zoom: { key: PANEL_ID, min: 0.6, max: 1.8, step: 0.1 },
                defaultSize: { width: 1180, height: 720 },
                defaultPosition: { x: null, y: null },
                onClose: () => this.hide(),
            });
        } catch (e) {
            console.error("[Holaf Storage] createPanel:", e);
            return;
        }

        this.contentEl = this.panelElements.contentEl;
        this._buildSkeleton();
        this._bindEvents();
        // Largeur de la liste choisie par l'utilisateur (localStorage) ; sans
        // valeur persistée on laisse le défaut CSS du mode courant (470 panneau
        // / 520 page autonome).
        const savedWidth = loadListWidth();
        if (savedWidth) this._applyListWidth(savedWidth, { persist: false });
        this._observeResize();
        // Mode clair/sombre + accent : appliqués AUSSI au panneau (les alias
        // --holaf-* sont résolus sur :root : l'héritage depuis <body> ne suffit
        // pas). C'est ce qui rend la page autonome identique au panneau.
        this._applyTheme();
        this.render();
    },

    _buildSkeleton() {
        const content = this.contentEl;
        content.innerHTML = `
            <div class="st-content">
                <div class="st-toolbar" data-el="toolbar"></div>
                <div class="st-filterbar" data-el="filterbar"></div>
                <div class="st-progress" data-el="progress" style="display:none"></div>
                <div class="st-main" data-el="main">
                    <div class="st-tm">
                        <div class="st-crumb" data-el="crumb"></div>
                        <div class="st-tm-wrap" data-el="tmwrap"><div class="st-tip" data-el="tip" style="display:none"></div></div>
                        <div class="st-legend" data-el="legend"></div>
                    </div>
                    <div class="st-splitter" data-el="splitter" role="separator" aria-orientation="vertical"
                        aria-label="${escapeHtml(t("st.resizeList"))}" title="${escapeHtml(t("st.resizeList"))}"
                        tabindex="0"><span class="grip"></span></div>
                    <aside class="st-list" data-el="list">
                        <div class="st-list-head">
                            <span class="ic" data-el="listicon"></span>
                            <span data-el="listtitle"></span>
                            <span class="cnt" data-el="listcnt"></span>
                        </div>
                        <div class="st-cols" data-el="cols"></div>
                        <div class="st-rows" data-el="rows"></div>
                        <div class="st-list-actions" data-el="actions"></div>
                    </aside>
                </div>
                <div class="state-view" data-el="state" style="display:none"></div>
                <div class="st-status" data-el="status"></div>
            </div>`;
        const pick = (name) => content.querySelector(`[data-el="${name}"]`);
        this.els = {
            content: content.querySelector(".st-content"),
            toolbar: pick("toolbar"),
            filterbar: pick("filterbar"),
            progress: pick("progress"),
            main: pick("main"),
            crumb: pick("crumb"),
            tmwrap: pick("tmwrap"),
            tip: pick("tip"),
            legend: pick("legend"),
            splitter: pick("splitter"),
            list: pick("list"),
            listIcon: pick("listicon"),
            listTitle: pick("listtitle"),
            listCnt: pick("listcnt"),
            cols: pick("cols"),
            rows: pick("rows"),
            actions: pick("actions"),
            state: pick("state"),
            status: pick("status"),
        };

        // Barre de filtre : construite UNE fois (le champ de recherche garde
        // son focus et sa saisie : elle n'est jamais réécrite par render()).
        this.els.filterbar.innerHTML = `
            <span class="searchbox">
                ${aihIconSvg("search", { size: 13 })}
                <input type="search" data-el="query" placeholder="${escapeHtml(t("st.filterPlaceholder"))}" />
            </span>
            <span class="chk" data-el="includeSmall" role="checkbox" aria-checked="false" tabindex="0">
                <span class="cb" data-el="includeSmallCb"></span>
                <span>${escapeHtml(t("st.includeSmall"))}</span>
            </span>
            <span class="st-spacer"></span>
            <span class="lbl">${aihIconSvg("pie-chart", { size: 13 })}<span>${escapeHtml(t("st.coloring"))}</span></span>
            <span class="sel sm" data-el="colorBy" role="button" tabindex="0"></span>
            <span class="lbl" data-el="counts"></span>`;
        this.els.query = this.els.filterbar.querySelector('[data-el="query"]');
        this.els.includeSmall = this.els.filterbar.querySelector('[data-el="includeSmall"]');
        this.els.includeSmallCb = this.els.filterbar.querySelector('[data-el="includeSmallCb"]');
        this.els.colorBy = this.els.filterbar.querySelector('[data-el="colorBy"]');
        this.els.counts = this.els.filterbar.querySelector('[data-el="counts"]');
        this.els.listIcon.innerHTML = aihIconSvg("list", { size: 13 });
        this.els.listTitle.textContent = t("st.tree");
    },

    _bindEvents() {
        // Recherche : re-rendu débouncé.
        let queryTimer = null;
        this.els.query.addEventListener("input", () => {
            clearTimeout(queryTimer);
            queryTimer = setTimeout(() => {
                this.state.query = this.els.query.value || "";
                this._resetView({ expandTopLevel: true });
                this.render();
            }, 180);
        });

        this.els.includeSmall.addEventListener("click", () => this._toggleIncludeSmall());
        this.els.includeSmall.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                this._toggleIncludeSmall();
            }
        });

        this.els.colorBy.addEventListener("click", (event) => {
            event.stopPropagation();
            this._openMenu(this.els.colorBy, [
                { key: "category", label: t("st.colorCategory") },
                { key: "folder", label: t("st.colorFolder") },
            ], (key) => {
                this.state.colorBy = key;
                this.render();
            });
        });

        // Barre d'outils (délégation : son contenu est réécrit à chaque render).
        this.els.toolbar.addEventListener("click", (event) => {
            const target = event.target.closest("[data-action]");
            if (!target) return;
            const action = target.dataset.action;
            if (action === "rescan") this._startScan(true);
            else if (action === "root") {
                event.stopPropagation();
                this._openRootsMenu(target);
            }
        });

        // Arborescence (délégation).
        this.els.rows.addEventListener("click", (event) => this._onRowClick(event));
        this.els.rows.addEventListener("mouseover", (event) => {
            const row = event.target.closest(".st-row");
            if (row) this._setHover(row.dataset.key || null);
        });
        this.els.rows.addEventListener("mouseleave", () => this._setHover(null));

        // Colonnes : tri.
        this.els.cols.addEventListener("click", (event) => {
            const target = event.target.closest("[data-sort]");
            if (!target) return;
            const key = target.dataset.sort;
            const current = this.state.sort;
            this.state.sort =
                current.key === key
                    ? { key, dir: current.dir === 1 ? -1 : 1 }
                    : { key, dir: key === "name" ? 1 : -1 };
            this.render();
        });

        // Treemap : clic (drill-down / sélection) + survol + infobulle.
        this.els.tmwrap.addEventListener("click", (event) => {
            const target = event.target.closest(".tm-file");
            if (!target) return;
            const path = target.dataset.key;
            const node = findByPath(this._viewNode(), path);
            if (node && node.kind === "dir") {
                this.state.currentDir = this._dirSegmentsFor(node);
                this._resetView({ expandTopLevel: true });
                this.render();
            } else if (path) {
                // Sélection depuis le treemap : même état et même surlignage que la
                // liste (cellule `.tm-sel` + liseré d'accent côté treemap, ligne
                // `.sel` + case cochée côté liste), dossier parent déplié et ligne
                // amenée à l'écran — la sélection est TOUJOURS visible.
                this._toggleSelected(path);
                this._expandAncestors(path);
                this.render();
                this._revealRow(path);
            }
        });
        this.els.tmwrap.addEventListener("mousemove", (event) => this._onTreemapHover(event));
        this.els.tmwrap.addEventListener("mouseleave", () => {
            this.els.tip.style.display = "none";
            this._setHover(null);
        });

        // Fil d'Ariane.
        this.els.crumb.addEventListener("click", (event) => {
            const target = event.target.closest("[data-crumb]");
            if (!target) return;
            const index = Number(target.dataset.crumb);
            if (Number.isFinite(index)) {
                this.state.currentDir = this.state.currentDir.slice(0, index);
                this._resetView({ expandTopLevel: true });
                this.render();
            }
        });

        // Barre d'actions.
        this.els.actions.addEventListener("click", (event) => {
            const target = event.target.closest("[data-action]");
            if (!target || target.disabled) return;
            const action = target.dataset.action;
            if (action === "delete") this._openDeleteDialog();
            else if (action === "move") this._openMoveDialog();
            else if (action === "reveal") this._reveal();
            else if (action === "select-all") this._toggleSelectAll();
        });

        // Séparateur treemap / liste : glisser pour redimensionner.
        this._bindSplitter();

        // États (vide / erreur).
        this.els.state.addEventListener("click", (event) => {
            const target = event.target.closest("[data-action]");
            if (!target) return;
            const action = target.dataset.action;
            if (action === "retry" || action === "rescan") this._startScan(true);
            else if (action === "roots") this._openRootsMenu(this.els.toolbar);
            else if (action === "ignore") {
                if (this.state.rootFilter !== "all") this.state.rootFilter = "all";
                this.state.error = null;
                this._startScan(true);
            }
        });
    },

    // ── Séparateur redimensionnable + adaptation au resize ───────────────

    /** Branche le séparateur treemap / liste (souris + tactile + clavier). */
    _bindSplitter() {
        const handle = this.els.splitter;
        if (!handle) return;
        const move = (event) => this._onSplitterMove(event);
        const end = (event) => this._onSplitterEnd(event, move, end);
        handle.addEventListener("pointerdown", (event) => {
            if (event.button !== undefined && event.button !== 0) return;
            // un glisser déjà en cours (2e doigt, clic perdu) ne remplace pas le geste
            if (this._drag) return;
            event.preventDefault();
            const mainWidth = this._currentMainWidth();
            const listBox = this.els.list && typeof this.els.list.getBoundingClientRect === "function"
                ? this.els.list.getBoundingClientRect()
                : null;
            const measured = Number(listBox && listBox.width) || 0;
            const startWidth = clampListWidth(
                measured > 0 ? measured : this.state.listWidth || LIST_WIDTH_DEFAULT,
                mainWidth
            );
            this._drag = {
                startX: Number(event.clientX) || 0,
                startWidth,
                mainWidth,
            };
            handle.classList.add("dragging");
            if (this.panelElements && this.panelElements.panelEl) {
                this.panelElements.panelEl.classList.add("st-dragging");
            }
            if (event.pointerId !== undefined && typeof handle.setPointerCapture === "function") {
                try {
                    handle.setPointerCapture(event.pointerId);
                } catch (e) {
                    /* capture impossible : les écouteurs window suffisent */
                }
            }
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", end);
            window.addEventListener("pointercancel", end);
        });
        // Clavier (accessibilité) : le séparateur est focusable.
        handle.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const step = event.shiftKey ? 64 : 16;
            this._nudgeListWidth(event.key === "ArrowLeft" ? step : -step);
        });
    },

    /** Largeur courante de la zone principale (0 si non mesurable). */
    _currentMainWidth() {
        const main = this.els.main;
        if (!main || typeof main.getBoundingClientRect !== "function") return 0;
        const box = main.getBoundingClientRect() || {};
        return Number(box.width) || 0;
    },

    /**
     * Applique une largeur de colonne de droite (bornée), en la publiant dans
     * la variable CSS `--st-list-width` de `.st-main` — c'est elle que lit
     * `.st-list { flex: 0 0 var(--st-list-width, …) }`.
     */
    _applyListWidth(width, options = {}) {
        const mainWidth = Number.isFinite(Number(options.mainWidth)) && Number(options.mainWidth) > 0
            ? Number(options.mainWidth)
            : this._currentMainWidth();
        const clamped = clampListWidth(width, mainWidth);
        this.state.listWidth = clamped;
        if (this.els.main) {
            this.els.main.style.setProperty("--st-list-width", `${clamped}px`);
        }
        if (options.persist !== false) saveListWidth(clamped);
        this._scheduleTreemapRender();
        return clamped;
    },

    /** Glisser en cours : la largeur de la liste suit le pointeur. */
    _onSplitterMove(event) {
        const drag = this._drag;
        if (!drag) return;
        const mainWidth = drag.mainWidth > 0 ? drag.mainWidth : this._currentMainWidth();
        const delta = (Number(event.clientX) || 0) - drag.startX;
        // Le séparateur est à GAUCHE de la liste : glisser à gauche l'élargit.
        this._applyListWidth(drag.startWidth - delta, { persist: false, mainWidth });
    },

    /** Fin du glisser : largeur figée et persistée, treemap recalculé. */
    _onSplitterEnd(event, move, end) {
        const drag = this._drag;
        this._drag = null;
        if (this.els.splitter) this.els.splitter.classList.remove("dragging");
        if (this.panelElements && this.panelElements.panelEl) {
            this.panelElements.panelEl.classList.remove("st-dragging");
        }
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        if (drag) {
            if (event && event.pointerId !== undefined && this.els.splitter &&
                typeof this.els.splitter.releasePointerCapture === "function") {
                try {
                    this.els.splitter.releasePointerCapture(event.pointerId);
                } catch (e) {
                    /* déjà relâché */
                }
            }
            const width = this.state.listWidth || drag.startWidth;
            this.state.listWidth = clampListWidth(width, drag.mainWidth);
            if (this.els.main) {
                this.els.main.style.setProperty("--st-list-width", `${this.state.listWidth}px`);
            }
            saveListWidth(this.state.listWidth);
            this._renderTreemap();
        }
    },

    /** Décalage clavier du séparateur (flèches gauche/droite). */
    _nudgeListWidth(delta) {
        const main = this.els.list && typeof this.els.list.getBoundingClientRect === "function"
            ? this.els.list.getBoundingClientRect()
            : null;
        const current = this.state.listWidth ||
            clampListWidth(Number(main && main.width) || LIST_WIDTH_DEFAULT, this._currentMainWidth());
        this._applyListWidth(current + delta);
    },

    /**
     * Observe le conteneur du treemap et la zone principale : au resize (fenêtre,
     * panneau, glisser du séparateur) le layout du treemap est RECALCULÉ.
     */
    _observeResize() {
        if (!this._resizeListener && typeof window !== "undefined") {
            this._resizeListener = () => this._onResize();
            window.addEventListener("resize", this._resizeListener);
        }
        const target = this.els.tmwrap;
        if (typeof ResizeObserver === "function" && target && !this._resizeObserver) {
            try {
                this._resizeObserver = new ResizeObserver(() => this._onResize());
                this._resizeObserver.observe(target);
                if (this.els.main) this._resizeObserver.observe(this.els.main);
            } catch (e) {
                console.warn("[Holaf Storage] ResizeObserver:", e);
                this._resizeObserver = null;
            }
        }
    },

    /** Resize : re-borne la largeur de liste puis recalcule le treemap. */
    _onResize() {
        const mainWidth = this._currentMainWidth();
        if (mainWidth > 0 && this.state.listWidth) {
            const clamped = clampListWidth(this.state.listWidth, mainWidth);
            if (clamped !== this.state.listWidth) {
                this._applyListWidth(clamped, { persist: false, mainWidth });
                return;
            }
        }
        this._scheduleTreemapRender();
    },

    /** Recalcule le treemap au prochain frame (jamais à chaque pixel de drag). */
    _scheduleTreemapRender() {
        if (this._tmScheduled) return;
        this._tmScheduled = true;
        const run = () => {
            this._tmScheduled = false;
            this._renderTreemap();
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
        else setTimeout(run, 0);
    },

    _onKeyDown(event) {
        if (event.key !== "Escape") return;
        if (this.state.dialog) {
            this._closeDialog();
            this.render();
            return;
        }
        if (this.panelElements && this.panelElements.panelEl &&
            this.panelElements.panelEl.style.display === "flex") {
            this.hide();
        }
    },

    _toggleMode() {
        const next = document.body.classList.contains("aih-mode-light") ? "dark" : "light";
        // On garde les autres axes (accent, halo, highlight) intacts.
        const state = loadThemeState();
        const applied = applyThemeState(document.body, Object.assign({}, state, { mode: next }));
        saveThemeState({ mode: applied.mode });
        // Même propagation que les réglages : le panneau porte AUSSI les
        // classes d'axes (les alias --holaf-* sont résolus sur :root, donc
        // l'héritage seul ne suffit pas à basculer la palette du panneau).
        this._applyTheme();
        document.dispatchEvent(new CustomEvent("aih-theme-changed", { detail: applied }));
    },

    /** Applique le thème persisté au document ET au panneau (même convention
     * que le gestionnaire de réglages : « héritage direct »). */
    _applyTheme() {
        try {
            const state = loadThemeState();
            applyThemeState(document.body, state);
            if (this.panelElements && this.panelElements.panelEl) {
                applyThemeState(this.panelElements.panelEl, state);
            }
            return state;
        } catch (e) {
            console.warn("[Holaf Storage] thème:", e);
            return null;
        }
    },

    // ── Chargement des données ──────────────────────────────────────────

    async _loadRoots() {
        try {
            const data = await HolafFetch.get(API.roots);
            this.state.roots = Array.isArray(data && data.roots) ? data.roots : [];
            this.state.capabilities = (data && data.capabilities) || {};
            if (this.state.capabilities.min_size_default) {
                this.state.minSize = this.state.capabilities.min_size_default;
            }
            if (this.state.rootFilter !== "all" &&
                !this.state.roots.some((root) => root.id === this.state.rootFilter)) {
                this.state.rootFilter = "all";
            }
        } catch (e) {
            this.state.roots = [];
            this.state.error = { message: this._errorText(e), kind: "roots" };
        }
    },

    async _startScan(force) {
        if (this.state.scanning) return;
        this.state.scanning = true;
        this.state.error = null;
        this.state.progress = { pct: 0, current: "", files: 0, bytes: 0, elapsed_ms: 0 };
        this.render();
        try {
            const body = {
                min_size: this.state.includeSmall ? 0 : this.state.minSize,
                force: !!force,
            };
            let etat = await HolafFetch.post(API.scan, { body });
            if (etat && etat.state === "running" && !etat.result) {
                this.state.jobId = etat.job_id || null;
                etat = await this._pollScan(etat.job_id);
            }
            if (etat && etat.result) {
                this.state.scan = etat.result;
                this.state.selected.clear();
                this._resetView({ expandTopLevel: true });
            } else if (etat && etat.state === "error") {
                this.state.error = { message: etat.error || t("st.scanErrorTitle"), kind: "scan" };
            }
        } catch (e) {
            this.state.error = { message: this._errorText(e), kind: "scan" };
        } finally {
            this.state.scanning = false;
            this.state.progress = null;
            this.state.jobId = null;
            this.render();
        }
    },

    async _pollScan(jobId) {
        const query = jobId ? `?job=${encodeURIComponent(jobId)}` : "";
        for (let i = 0; i < 600; i += 1) {
            const etat = await HolafFetch.get(API.status + query);
            if (etat && etat.progress) this.state.progress = etat.progress;
            this.render();
            if (!etat || etat.state !== "running") return etat;
            await new Promise((resolve) => setTimeout(resolve, 400));
        }
        return null;
    },

    async _cancelScan() {
        try {
            await HolafFetch.post(API.cancel, { body: {} });
        } catch (e) {
            /* silencieux : le scan se termine de lui-même */
        }
    },

    _errorText(error) {
        if (error instanceof HolafFetchError) {
            const data = error.data || {};
            return data.error || data.message || error.message || String(error.status || "");
        }
        return (error && error.message) || String(error);
    },

    _toggleIncludeSmall() {
        this.state.includeSmall = !this.state.includeSmall;
        this.state.minSize = this.state.capabilities.min_size_default || MIN_SIZE_DEFAULT;
        this._startScan(true);
    },

    // ── Modèle de vue ───────────────────────────────────────────────────

    _rootNode() {
        const scan = this.state.scan;
        if (!scan || !scan.tree) return null;
        if (this.state.rootFilter === "all") return scan.tree;
        const found = (scan.tree.children || []).find((child) => child.root_id === this.state.rootFilter);
        return found || scan.tree;
    },

    _viewNode() {
        let node = this._rootNode();
        if (!node) return null;
        for (const segment of this.state.currentDir) {
            const next = (node.children || []).find(
                (child) => child.kind === "dir" && child.name === segment
            );
            if (!next) return node;
            node = next;
        }
        return node;
    },

    _dirSegmentsFor(node) {
        const root = this._rootNode();
        const base = this.state.currentDir.slice();
        const path = [];
        if (!root || !node) return base;
        const walk = (current, acc) => {
            if (current.path === node.path) {
                path.push(...acc);
                return true;
            }
            for (const child of current.children || []) {
                if (child.kind !== "dir") continue;
                if (walk(child, acc.concat([child.name]))) return true;
            }
            return false;
        };
        walk(root, []);
        return path.length ? path : base;
    },

    _resetView(options = {}) {
        const view = this._viewNode();
        if (!view) {
            this.state.expanded = new Set();
            return;
        }
        const expanded = new Set();
        if (options.expandTopLevel) {
            // Deux premiers niveaux déployés (comme la maquette : les dossiers
            // de catégorie s'ouvrent, le reste attend un clic).
            const walk = (node, depth) => {
                if (depth > 2) return;
                for (const child of node.children || []) {
                    if (child.kind !== "dir" || !(Number(child.size) > 0)) continue;
                    expanded.add(child.path);
                    walk(child, depth + 1);
                }
            };
            walk(view, 1);
        }
        this.state.expanded = expanded;
    },

    // ── Rendu ───────────────────────────────────────────────────────────

    render() {
        if (!this.els || !this.els.content) return;
        this._renderToolbar();
        this._renderFilterbar();
        this._renderProgress();
        this._renderState();
        this._renderCrumb();
        this._renderTreemap();
        this._renderLegend();
        this._renderList();
        this._renderActions();
        this._renderStatus();
    },

    _renderToolbar() {
        const state = this.state;
        const roots = state.roots || [];
        const scan = state.scan;
        const current = roots.find((root) => root.id === state.rootFilter) || null;
        const chips = [];

        for (const root of roots) {
            // Puce « extra_model_paths.yaml » : uniquement pour une racine qui
            // VIENT du yaml (la racine ``models/`` de ComfyUI n'en porte pas).
            if (
                root.source === "extra_model_paths" &&
                (state.rootFilter === "all" || root.id === state.rootFilter)
            ) {
                chips.push(
                    `<span class="chip extra" title="${escapeHtml(root.path)}">` +
                        `${aihIconSvg("file-text", { size: 12 })} ${escapeHtml(t("st.extraRoot"))} : ` +
                        `${escapeHtml(root.path)}</span>`
                );
                break;
            }
        }

        const rootLabel = current
            ? `<b>${escapeHtml(current.label)}</b><span class="em">${escapeHtml(
                  current.source === "extra_model_paths" ? t("st.extraRoot") : t("st.defaultRoot")
              )}</span>`
            : `<b>${escapeHtml(t("st.allRoots", { count: roots.length }))}</b>`;

        const total = scan ? Number(scan.total) || 0 : 0;
        const disk = this._diskInfo();

        this.els.toolbar.innerHTML = `
            <span class="lbl">${aihIconSvg("hard-drive", { size: 13 })} ${escapeHtml(t("st.root"))}</span>
            <span class="sel" data-action="root" role="button" tabindex="0">
                ${aihIconSvg("folder", { size: 14 })}
                <span>${rootLabel}</span>
                <span class="car">${aihIconSvg("chevron-down", { size: 12 })}</span>
            </span>
            ${chips.join("")}
            <span class="st-spacer"></span>
            <span class="total">${escapeHtml(formatBytes(total))} <span class="em">${escapeHtml(t("st.occupied"))}</span></span>
            ${disk ? `<span class="free"><span class="bar"><i style="width:${disk.pct}%"></i></span>${escapeHtml(
                t("st.free", { free: formatBytes(disk.free), total: formatBytes(disk.total) })
            )}</span>` : ""}
            <button class="btn accent" data-action="rescan" ${state.scanning ? "disabled" : ""}>
                ${aihIconSvg("refresh-cw", { size: 13 })} ${escapeHtml(t("st.rescan"))}
            </button>`;
    },

    _diskInfo() {
        const roots = this.state.roots || [];
        const list = this.state.rootFilter === "all"
            ? roots
            : roots.filter((root) => root.id === this.state.rootFilter);
        let free = 0;
        let total = 0;
        let seen = false;
        for (const root of list) {
            const scanRoot = ((this.state.scan && this.state.scan.roots) || []).find(
                (item) => item.id === root.id
            );
            const disk = scanRoot && scanRoot.disk;
            if (!disk || !disk.total) continue;
            seen = true;
            free += Number(disk.free) || 0;
            total += Number(disk.total) || 0;
        }
        if (!seen || !total) return null;
        const pct = Math.max(0, Math.min(100, Math.round((free / total) * 100)));
        return { free, total, pct };
    },

    _renderFilterbar() {
        const view = this._viewNode();
        const files = view ? Number(view.file_count) || 0 : 0;
        const dirs = view ? Number(view.dir_count) || 0 : 0;
        this.els.counts.innerHTML =
            `${aihIconSvg("bar-chart", { size: 12 })} ${escapeHtml(t("st.counts", { files, folders: dirs }))}`;
        const on = !!this.state.includeSmall;
        this.els.includeSmallCb.className = `cb${on ? " on" : ""}`;
        this.els.includeSmallCb.innerHTML = on ? aihIconSvg("check", { size: 11 }) : "";
        this.els.includeSmall.setAttribute("aria-checked", on ? "true" : "false");
        const colorLabel = this.state.colorBy === "folder" ? t("st.colorFolder") : t("st.colorCategory");
        this.els.colorBy.innerHTML =
            `<span>${escapeHtml(colorLabel)}</span><span class="car">${aihIconSvg("chevron-down", { size: 12 })}</span>`;
    },

    _renderProgress() {
        const el = this.els.progress;
        if (!this.state.scanning) {
            el.style.display = "none";
            el.innerHTML = "";
            return;
        }
        const progress = this.state.progress || {};
        const pct = Math.max(0, Math.min(100, Number(progress.pct) || 0));
        el.style.display = "flex";
        el.innerHTML = `
            <span class="lbl" style="color:var(--holaf-accent-color)">${aihIconSvg("refresh-cw", { size: 15 })}</span>
            <span class="lbl">${escapeHtml(t("st.scanningPrefix"))}</span>
            <span class="pth">${escapeHtml(progress.current || "")}</span>
            <span class="pbar"><i style="width:${pct}%"></i></span>
            <span class="pct">${pct} %</span>
            <span class="stat">${escapeHtml(
                t("st.scanStat", {
                    files: Number(progress.files) || 0,
                    size: formatBytes(Number(progress.bytes) || 0),
                    seconds: ((Number(progress.elapsed_ms) || 0) / 1000).toFixed(1).replace(".", ","),
                })
            )}</span>
            <button class="btn sm" data-action="cancel-scan">${aihIconSvg("x-circle", { size: 12 })} ${escapeHtml(t("st.scanCancel"))}</button>`;
        const cancel = el.querySelector('[data-action="cancel-scan"]');
        if (cancel) cancel.onclick = () => this._cancelScan();
    },

    _renderState() {
        const stateEl = this.els.state;
        const main = this.els.main;
        const scan = this.state.scan;
        const view = this._viewNode();
        const rootErrors = ((scan && scan.roots) || []).filter(
            (root) => (root.errors || []).length > 0 && (root.file_count || 0) === 0
        );
        const empty = !this.state.error && scan && (!view || (view.file_count || 0) === 0);

        if (this.state.error) {
            stateEl.className = "state-view warn";
            stateEl.style.display = "flex";
            main.style.display = "none";
            stateEl.innerHTML = `
                <span class="ico">${aihIconSvg("alert-triangle", { size: 26 })}</span>
                <h3>${escapeHtml(t("st.scanErrorTitle"))}</h3>
                <p>${escapeHtml(this.state.error.message || "")}</p>
                <div class="acts">
                    <button class="btn accent" data-action="retry">${aihIconSvg("refresh-cw", { size: 13 })} ${escapeHtml(t("st.retry"))}</button>
                </div>`;
            return;
        }
        if (empty) {
            const blocked = rootErrors[0];
            stateEl.className = blocked ? "state-view warn" : "state-view";
            stateEl.style.display = "flex";
            main.style.display = "none";
            const path = blocked
                ? blocked.path
                : (view && view.path) || (this.state.rootFilter !== "all" ? this.state.rootFilter : "");
            if (blocked) {
                const first = (blocked.errors || [])[0] || {};
                stateEl.innerHTML = `
                    <span class="ico">${aihIconSvg("alert-triangle", { size: 26 })}</span>
                    <h3>${escapeHtml(t("st.errorTitle"))}</h3>
                    <p>${escapeHtml(t("st.errorBody", {
                        path: first.path || blocked.path,
                        message: `${first.code || ""} ${first.message || ""}`.trim(),
                    }))}</p>
                    <div class="acts">
                        <button class="btn accent" data-action="retry">${aihIconSvg("refresh-cw", { size: 13 })} ${escapeHtml(t("st.retry"))}</button>
                        <button class="btn ghost" data-action="ignore">${aihIconSvg("x-circle", { size: 13 })} ${escapeHtml(t("st.ignoreRoot"))}</button>
                    </div>`;
            } else {
                stateEl.innerHTML = `
                    <span class="ico">${aihIconSvg("folder", { size: 26 })}</span>
                    <h3>${escapeHtml(t("st.emptyTitle"))}</h3>
                    <p>${escapeHtml(t("st.emptyBody", { path: path || "" }))}</p>
                    <div class="acts">
                        <button class="btn accent" data-action="roots">${aihIconSvg("folder", { size: 13 })} ${escapeHtml(t("st.chooseOtherRoot"))}</button>
                        <button class="btn" data-action="rescan">${aihIconSvg("refresh-cw", { size: 13 })} ${escapeHtml(t("st.rescan"))}</button>
                    </div>`;
            }
            return;
        }
        stateEl.style.display = "none";
        stateEl.innerHTML = "";
        main.style.display = "flex";
    },

    _renderCrumb() {
        const el = this.els.crumb;
        const scan = this.state.scan;
        if (!scan || !this._viewNode()) {
            el.innerHTML = "";
            return;
        }
        const root = this._rootNode();
        const view = this._viewNode();
        const total = scan.total || 0;
        const parts = [];
        if (this.state.currentDir.length) {
            parts.push(
                `<button class="btn sm ghost" data-crumb="${this.state.currentDir.length - 1}">` +
                    `${aihIconSvg("arrow-left", { size: 13 })} ${escapeHtml(t("st.up"))}</button>`
            );
        }
        const crumbs = [root ? (root.path ? root.name : "") : ""].concat(this.state.currentDir);
        crumbs.forEach((name, index) => {
            if (index) parts.push(`<span class="sep">${aihIconSvg("chevron-right", { size: 13 })}</span>`);
            const isLast = index === crumbs.length - 1;
            const label = escapeHtml(
                name ? dirLabel(name) : t("st.everything")
            );
            parts.push(
                isLast
                    ? `<span class="cur">${label}</span>`
                    : `<span class="link" data-crumb="${index}">${label}</span>`
            );
        });
        parts.push(
            `<span class="st-spacer"></span><span class="lbl">${aihIconSvg("folder", { size: 13 })} ` +
                `${escapeHtml(formatBytes(view.size))} · ${escapeHtml(
                    String(view.file_count || 0)
                )} fichiers · ${escapeHtml(formatPct(view.size, total))} ${escapeHtml(t("st.ofTotal"))}</span>`
        );
        el.innerHTML = parts.join("");
    },

    _renderTreemap() {
        const wrap = this.els.tmwrap;
        if (!wrap) return;
        const tip = this.els.tip;
        const view = this._viewNode();
        const filtered = view ? filterTree(view, this.state.query) : null;
        this._tmScheduled = false;
        if (!filtered || !(Number(filtered.size) > 0)) {
            wrap.querySelectorAll(".st-tm-svg").forEach((svg) => svg.remove());
            wrap.querySelectorAll("svg").forEach((svg) => svg.remove());
            this._tmHolder = null;
            return;
        }
        // Taille RÉELLE du conteneur : le treemap occupe tout l'espace alloué
        // (viewBox = proportions du conteneur, aucune bande vide).
        const box = measureTreemapBox(wrap);
        const svg = buildTreemapSvg(filtered, {
            total: (this.state.scan && this.state.scan.total) || filtered.size,
            colorBy: this.state.colorBy,
            width: box.width,
            height: box.height,
            selected: this.state.selected,
        });
        wrap.querySelectorAll(".st-tm-svg").forEach((old) => old.remove());
        const holder = document.createElement("div");
        holder.className = "st-tm-svg";
        holder.innerHTML = svg;
        wrap.insertBefore(holder, tip);
        this._tmHolder = holder;
        this._tmBox = box;
        // Le rendu recrée les rectangles : on réapplique le survol en cours.
        if (this.state.hoverPath) this._paintHover();
    },

    _renderLegend() {
        const el = this.els.legend;
        const scan = this.state.scan;
        const view = this._viewNode();
        if (!scan || !view) {
            el.innerHTML = "";
            return;
        }
        if (this.state.scanning) {
            const roots = this.state.roots || [];
            const done = roots
                .filter((root) => ((scan.roots || []).find((item) => item.id === root.id) || {}).file_count)
                .map((root) => `${root.label} (${t("st.scanDone")})`);
            const running = roots
                .filter((root) => !((scan.roots || []).find((item) => item.id === root.id) || {}).file_count)
                .map((root) => root.label);
            el.innerHTML = `<span class="ttl">${aihIconSvg("pie-chart", { size: 12 })} ${escapeHtml(
                t("st.scanRoots", { done: done.join(" · ") || "—", running: running.join(" · ") || "—" })
            )}</span>`;
            return;
        }
        const bytes = {};
        const walk = (node) => {
            if (node.kind === "file") {
                const key =
                    this.state.colorBy === "folder"
                        ? dirnameOf(node.path)
                        : node.category || "other";
                bytes[key] = (bytes[key] || 0) + (Number(node.size) || 0);
                return;
            }
            for (const child of node.children || []) walk(child);
        };
        walk(view);
        const entries = Object.entries(bytes).sort((a, b) => b[1] - a[1]);
        const items = entries.map(([key, value]) => {
            const folderMode = this.state.colorBy === "folder";
            const color = folderMode ? folderColorFor(key, true) : categoryColor(key);
            const label = folderMode
                ? key.split("/").slice(-1)[0] || key
                : (CATEGORY_ORDER.includes(key) ? key : t("st.other"));
            return `<span class="lg"><i style="background:${escapeHtml(color)}"></i>${escapeHtml(
                label
            )} <b>${escapeHtml(formatBytes(value))}</b></span>`;
        });
        el.innerHTML = `<span class="ttl">${aihIconSvg("pie-chart", { size: 12 })} ${escapeHtml(
            t("st.legend")
        )}</span>${items.join("")}`;
    },

    _renderList() {
        const view = this._viewNode();
        const total = (view && Number(view.size)) || 0;
        const filtered = view ? filterTree(view, this.state.query) : null;
        const rows = filtered ? flattenTree(filtered, this.state.expanded, this.state.sort) : [];
        this._rowsModel = rows;
        const selectable = rows.filter((row) => row.node.kind === "file").map((row) => row.node.path);
        this._allSelected = selectable.length > 0 && selectable.every((path) => this.state.selected.has(path));
        this.els.cols.innerHTML = this._colsHtml();
        this.els.rows.innerHTML = rows.length
            ? rows.map((row) => this._rowHtml(row.node, row.depth, total)).join("")
            : `<div class="st-void">${escapeHtml(t("st.filterNoResult"))}</div>`;
        this.els.listCnt.textContent = this.state.currentDir.length
            ? t("st.treeFiltered", { name: `${this.state.currentDir[this.state.currentDir.length - 1]}/` })
            : t("st.treeMulti", { files: (view && view.file_count) || 0 });
    },

    _colsHtml() {
        const sort = this.state.sort;
        const icon = (key) => {
            if (sort.key !== key) return "";
            return aihIconSvg(sort.dir === 1 ? "arrow-up" : "arrow-down", { size: 11 });
        };
        const cls = (key) => `s${sort.key === key ? " act" : ""}`;
        return `
            <span><span class="cb off" data-action="select-all" title="${escapeHtml(t("st.selectAll"))}">
                ${this._allSelected ? aihIconSvg("check", { size: 11 }) : ""}</span></span>
            <span class="n" data-sort="name">${escapeHtml(t("st.colName"))} ${icon("name")}</span>
            <span class="${cls("size")}" data-sort="size">${escapeHtml(t("st.colSize"))} ${icon("size")}</span>
            <span class="${cls("pct")}" data-sort="size">${escapeHtml(t("st.colPct"))}</span>
            <span class="${cls("date")}" data-sort="date">${escapeHtml(t("st.colDate"))} ${icon("date")}</span>`;
    },

    _rowHtml(node, depth, total) {
        const isDir = node.kind === "dir";
        const expanded = isDir && this.state.expanded.has(node.path);
        const checked = isDir ? this._dirSelection(node) : (this.state.selected.has(node.path) ? "all" : "none");
        const indent = 10 + depth * 14;
        const cbInner =
            checked === "all"
                ? isDir
                    ? '<i class="cb-dash"></i>'
                    : aihIconSvg("check", { size: 11 })
                : "";
        const checkbox = isDir && !(node.file_count > 0)
            ? '<span class="cb off"></span>'
            : `<span class="cb${checked === "none" ? "" : " on"}" data-action="select">${cbInner}</span>`;
        const chevron = isDir
            ? `<span class="chev" data-action="expand">${aihIconSvg(
                  expanded ? "chevron-down" : "chevron-right",
                  { size: 13 }
              )}</span>`
            : '<span class="chev-ph"></span>';
        const icon = isDir
            ? `<span class="fic">${aihIconSvg(expanded ? "folder-open" : "folder", { size: 14 })}</span>`
            : `<span class="fic">${aihIconSvg("file-text", { size: 14 })}</span>`;
        const label = isDir ? escapeHtml(dirLabel(node.name)) : escapeHtml(node.name);
        const count = isDir
            ? `<span class="cnt">${escapeHtml(t("st.fileCount", { count: node.file_count || 0 }))}</span>`
            : "";
        return (
            `<div class="st-row ${isDir ? "st-dir" : "st-file"}${checked === "none" ? "" : " sel"}" ` +
            `data-key="${escapeHtml(node.path)}" data-kind="${isDir ? "dir" : "file"}">` +
            `${checkbox}` +
            `<span class="st-name" style="padding-left:${indent}px">${chevron}${icon}` +
            `<span class="txt">${label}</span>${count}</span>` +
            `<span class="st-size">${escapeHtml(formatBytes(node.size))}</span>` +
            `<span class="st-pct">${escapeHtml(formatPct(node.size, total))}</span>` +
            `<span class="st-date">${escapeHtml(formatDate(node))}</span>` +
            `</div>`
        );
    },

    _renderActions() {
        const selected = this._selectedNodes();
        const size = selected.reduce((sum, node) => sum + (Number(node.size) || 0), 0);
        const count = selected.length;
        const busy = this.state.scanning;
        const revealOk = !!(this.state.capabilities && this.state.capabilities.reveal);
        const hint = busy ? t("st.actionsDisabled") : t("st.selectHint");
        this.els.actions.innerHTML = `
            <span class="selcount">${
                count
                    ? `${escapeHtml(t("st.selectedCount", { count }))} <em>· ${escapeHtml(formatBytes(size))}</em>`
                    : `0 <em>· ${escapeHtml(hint)}</em>`
            }</span>
            <span class="push"></span>
            <button class="btn danger sm" data-action="delete" ${busy || !count ? "disabled" : ""}>
                ${aihIconSvg("trash", { size: 12 })} ${escapeHtml(t("st.delete"))}</button>
            <button class="btn sm" data-action="move" ${busy || !count ? "disabled" : ""}>
                ${aihIconSvg("folder", { size: 12 })} ${escapeHtml(t("st.move"))}</button>
            <button class="btn ghost sm" data-action="reveal" ${busy ? "disabled" : ""} title="${escapeHtml(
                revealOk ? t("st.reveal") : t("st.revealUnavailable")
            )}">${aihIconSvg("external-link", { size: 12 })} ${escapeHtml(t("st.reveal"))}</button>`;
    },

    _renderStatus() {
        const scan = this.state.scan;
        const el = this.els.status;
        if (!scan) {
            el.innerHTML = `<span class="i">${aihIconSvg("hard-drive", { size: 12 })} ${escapeHtml(
                t("st.noScan")
            )}</span>`;
            return;
        }
        const when = this._lastScanText(scan);
        const roots = this.state.roots || [];
        const errorRoots = (scan.roots || []).filter((root) => (root.errors || []).length > 0);
        const detail = roots.map((root) => (root.source === "extra_model_paths" ? t("st.extraRoot") : "models")).join(" + ");
        const items = [
            `<span class="i">${aihIconSvg("clock", { size: 12 })} ${escapeHtml(t("st.lastScan", { time: when }))}</span>`,
            `<span class="i">${aihIconSvg("hard-drive", { size: 12 })} ${escapeHtml(
                `${formatBytes(scan.total)} · ${scan.file_count} ${t("st.filesShort")}`
            )}</span>`,
            `<span class="i">${aihIconSvg("git-branch", { size: 12 })} ${escapeHtml(
                t("st.rootsCount", { count: roots.length, detail })
            )}</span>`,
        ];
        if (errorRoots.length) {
            items.push(
                `<span class="i" style="color:var(--aih-warning, #FF9800)">${aihIconSvg("alert-triangle", { size: 12 })} ` +
                    `${escapeHtml(t("st.rootErrorStatus", { count: errorRoots.length, total: scan.roots.length }))}</span>`
            );
        }
        items.push(
            `<span class="push i">${aihIconSvg("check-circle", { size: 12 })} ${escapeHtml(t("st.cacheSynced"))}</span>`
        );
        el.innerHTML = items.join("");
    },

    _lastScanText(scan) {
        const epoch = Number(scan.scanned_at) || 0;
        if (!epoch) return "—";
        const date = new Date(epoch * 1000);
        const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
        const minutes = Math.max(0, Math.round((Date.now() - date.getTime()) / 60000));
        const ago = minutes < 1 ? t("st.justNow") : t("st.ago", { minutes });
        return `${time} (${ago})`;
    },

    // ── Sélection ───────────────────────────────────────────────────────

    _dirSelection(node) {
        const files = collectFiles(node);
        if (!files.length) return "none";
        let hit = 0;
        for (const file of files) if (this.state.selected.has(file.path)) hit += 1;
        if (hit === 0) return "none";
        return hit === files.length ? "all" : "partial";
    },

    _toggleSelected(path) {
        if (!path) return;
        if (this.state.selected.has(path)) this.state.selected.delete(path);
        else this.state.selected.add(path);
    },

    _toggleDirSelection(node) {
        const files = collectFiles(node);
        const state = this._dirSelection(node);
        for (const file of files) {
            if (state === "all") this.state.selected.delete(file.path);
            else this.state.selected.add(file.path);
        }
    },

    _toggleSelectAll() {
        const view = this._viewNode();
        if (!view) return;
        const files = collectFiles(view);
        const all = files.length > 0 && files.every((file) => this.state.selected.has(file.path));
        for (const file of files) {
            if (all) this.state.selected.delete(file.path);
            else this.state.selected.add(file.path);
        }
        this.render();
    },

    _selectedNodes() {
        const view = this._viewNode();
        if (!view) return [];
        const wanted = this.state.selected;
        return collectFiles(view).filter((file) => wanted.has(file.path));
    },

    _setHover(path) {
        if (this.state.hoverPath === path) return;
        this.state.hoverPath = path;
        if (!this.els || !this.els.rows) return;
        for (const row of this.els.rows.querySelectorAll(".st-row")) {
            row.classList.toggle("hov", !!path && row.dataset.key === path);
        }
        this._paintHover();
    },

    /** Survool treemap ↔ liste : une seule classe `.hov`, posée des deux côtés. */
    _paintHover() {
        if (!this._tmHolder) return;
        const path = this.state.hoverPath;
        for (const rect of this._tmHolder.querySelectorAll(".tm-file")) {
            rect.classList.toggle("hov", !!path && rect.dataset.key === path);
        }
    },

    /** Déplie les dossiers ancêtres de `path` (la ligne devient visible). */
    _expandAncestors(path) {
        const view = this._viewNode();
        if (!view || !path) return;
        const chain = [];
        const walk = (node, acc) => {
            for (const child of node.children || []) {
                if (child.path === path) {
                    chain.push(...acc);
                    return true;
                }
                if (child.kind === "dir" && walk(child, acc.concat([child]))) return true;
            }
            return false;
        };
        if (walk(view, [])) {
            for (const dir of chain) {
                if (dir.path) this.state.expanded.add(dir.path);
            }
        }
    },

    /** Amène à l'écran la ligne `path` de la liste (si elle est rendue). */
    _revealRow(path) {
        const rows = this.els && this.els.rows;
        if (!rows || !path) return;
        const row = Array.from(rows.querySelectorAll(".st-row"))
            .find((el) => el.dataset.key === path);
        if (!row || typeof row.scrollIntoView !== "function") return;
        try {
            row.scrollIntoView({ block: "nearest" });
        } catch (e) {
            /* jsdom / navigateur sans scrollIntoView : sans effet */
        }
    },

    _onTreemapHover(event) {
        const target = event.target.closest && event.target.closest(".tm-file");
        const tip = this.els.tip;
        if (!target) {
            tip.style.display = "none";
            this._setHover(null);
            return;
        }
        const node = findByPath(this._viewNode(), target.dataset.key);
        if (!node) {
            tip.style.display = "none";
            return;
        }
        this._setHover(node.path);
        const view = this._viewNode();
        tip.innerHTML = treemapTipHtml(node, {
            total: (this.state.scan && this.state.scan.total) || 0,
            rootLabel: ((root) => (root && root.path ? root.name : t("st.everything")))(this._rootNode()),
            folder: this._parentLabel(view, node),
        });
        tip.style.display = "block";
        const box = this.els.tmwrap.getBoundingClientRect();
        const left = Math.min(Math.max(8, event.clientX - box.left + 14), Math.max(8, box.width - 240));
        const top = Math.min(Math.max(8, event.clientY - box.top + 12), Math.max(8, box.height - 96));
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
    },

    /** Dossier (relatif à la vue) d'un nœud, pour la 3e ligne de l'infobulle. */
    _parentLabel(view, node) {
        if (!view || !node || !node.path) return "";
        const dir = dirnameOf(node.path);
        if (!dir) return "";
        const rootPath = view.path || "";
        if (rootPath && dir.startsWith(rootPath)) {
            const rel = dir.slice(rootPath.length).replace(/^\/+/, "");
            return rel ? `${rel}/` : "";
        }
        return `${dir}/`;
    },

    _onRowClick(event) {
        const row = event.target.closest(".st-row");
        if (!row) return;
        const key = row.dataset.key;
        const node = findByPath(this._viewNode(), key);
        if (!node) return;
        const actionEl = event.target.closest("[data-action]");
        const action = actionEl ? actionEl.dataset.action : null;
        if (action === "select") {
            if (node.kind === "dir") this._toggleDirSelection(node);
            else this._toggleSelected(node.path);
            this.render();
            return;
        }
        if (node.kind === "dir") {
            if (this.state.expanded.has(node.path)) this.state.expanded.delete(node.path);
            else this.state.expanded.add(node.path);
            this.render();
        }
    },

    // ── Menus (racines, coloriage) ──────────────────────────────────────

    _openMenu(anchor, items, onPick) {
        this._closeMenu();
        const menu = document.createElement("div");
        menu.className = "st-menu";
        menu.dataset.el = "menu";
        items.forEach((item) => {
            const entry = document.createElement("div");
            entry.className = `it${item.on ? " on" : ""}`;
            entry.innerHTML = `${item.icon ? aihIconSvg(item.icon, { size: 12 }) : ""}<span>${escapeHtml(
                item.label
            )}</span>${item.hint ? `<span class="em">${escapeHtml(item.hint)}</span>` : ""}`;
            entry.onclick = (event) => {
                event.stopPropagation();
                this._closeMenu();
                onPick(item.key);
            };
            menu.appendChild(entry);
        });
        this.els.content.appendChild(menu);
        const box = anchor.getBoundingClientRect();
        const host = this.els.content.getBoundingClientRect();
        menu.style.left = `${Math.max(6, box.left - host.left)}px`;
        menu.style.top = `${Math.max(6, box.bottom - host.top + 4)}px`;
        this._menu = menu;
        setTimeout(() => {
            const closer = (event) => {
                if (!menu.contains(event.target)) this._closeMenu();
            };
            document.addEventListener("click", closer, { once: true });
        }, 0);
    },

    _closeMenu() {
        if (this._menu && this._menu.parentNode) this._menu.parentNode.removeChild(this._menu);
        this._menu = null;
    },

    _openRootsMenu(anchor) {
        const roots = this.state.roots || [];
        const items = [
            {
                key: "all",
                label: t("st.allRoots", { count: roots.length }),
                on: this.state.rootFilter === "all",
                icon: "list",
            },
        ];
        roots.forEach((root) => {
            items.push({
                key: root.id,
                label: root.label,
                hint: root.path,
                on: this.state.rootFilter === root.id,
                icon: root.source === "extra_model_paths" ? "file-text" : "folder",
            });
        });
        this._openMenu(anchor, items, (key) => {
            this.state.rootFilter = key;
            this.state.currentDir = [];
            this._resetView({ expandTopLevel: true });
            this.render();
        });
    },

    // ── Modale de confirmation (suppression) ────────────────────────────

    _openDeleteDialog() {
        const selected = this._selectedNodes();
        if (!selected.length) return;
        const total = selected.reduce((sum, node) => sum + (Number(node.size) || 0), 0);
        const rows = selected
            .map(
                (node) =>
                    `<div class="it">${aihIconSvg("file-text", { size: 14 })}` +
                    `<span class="nm"><span class="txt">${escapeHtml(node.name)}</span>` +
                    `<span class="pth">${escapeHtml(this._folderOf(node.path))}</span></span>` +
                    `<span class="sz">${escapeHtml(formatBytes(node.size))}</span></div>`
            )
            .join("");
        this._openDialog(`
            <div class="dlg-head"><span class="warn">${aihIconSvg("alert-triangle", { size: 16 })}</span>` +
            `${escapeHtml(t("st.deleteTitle", { count: selected.length, size: formatBytes(total) }))}` +
            `<span class="x" data-dialog="close">${aihIconSvg("x", { size: 14 })}</span></div>
            <div class="dlg-body">
                <div class="lead">${escapeHtml(t("st.deleteLead")).replace(
                    escapeHtml(t("st.definitely")),
                    `<b>${escapeHtml(t("st.definitely"))}</b>`
                )}</div>
                <div class="dlg-list">${rows}
                    <div class="tot"><span>${escapeHtml(t("st.totalFree"))}</span><span>${escapeHtml(
                        formatBytes(total)
                    )}</span></div>
                </div>
                <div class="dlg-opt">
                    <span class="cb on" data-dialog="purge">${aihIconSvg("check", { size: 11 })}</span>
                    <span>${escapeHtml(t("st.purgeCache", { count: selected.length }))}</span>
                </div>
            </div>
            <div class="dlg-foot">
                <button class="btn" data-dialog="cancel">${escapeHtml(t("st.cancel"))}</button>
                <button class="btn danger" data-dialog="confirm">${aihIconSvg("trash", { size: 13 })} ${escapeHtml(
                    t("st.deleteConfirm")
                )}</button>
            </div>`);
        const purgeEl = this._dialog.querySelector('[data-dialog="purge"]');
        purgeEl.onclick = () => {
            const on = purgeEl.classList.toggle("on");
            purgeEl.innerHTML = on ? aihIconSvg("check", { size: 11 }) : "";
        };
        this._dialog.querySelector('[data-dialog="cancel"]').onclick = () => this._closeDialog();
        this._dialog.querySelector('[data-dialog="close"]').onclick = () => this._closeDialog();
        this._dialog.querySelector('[data-dialog="confirm"]').onclick = () =>
            this._performDelete(
                selected.map((node) => node.path),
                purgeEl.classList.contains("on")
            );
    },

    _folderOf(path) {
        // Dossier parent, préfixe compris, quel que soit le séparateur (POSIX
        // « / » ou Windows « \ »).
        const value = String(path || "");
        const index = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
        return index >= 0 ? value.slice(0, index + 1) : "";
    },

    async _performDelete(paths, purgeCache) {
        this._closeDialog();
        try {
            const result = await HolafFetch.post(API.remove, {
                body: { paths, purge_cache: !!purgeCache },
            });
            const deleted = (result && result.deleted) || [];
            const errors = (result && result.errors) || [];
            if (errors.length) {
                showToast({
                    message: t("st.deletePartial", { count: deleted.length, errors: errors.length }),
                    type: "warning",
                });
            } else {
                showToast({
                    message: t("st.deleted", {
                        count: deleted.length,
                        size: formatBytes((result && result.freed) || 0),
                    }),
                    type: "success",
                });
            }
        } catch (e) {
            showToast({ message: this._errorText(e), type: "error" });
        }
        await this._startScan(true);
    },

    // ── Modale de déplacement ───────────────────────────────────────────

    _openMoveDialog() {
        const selected = this._selectedNodes();
        if (!selected.length) return;
        const targets = this._moveTargets();
        if (!targets.length) {
            showToast({ message: t("st.noTargetDir"), type: "info" });
            return;
        }
        const options = targets
            .map((dir) => `<option value="${escapeHtml(dir.path)}">${escapeHtml(dir.label)}</option>`)
            .join("");
        this._openDialog(`
            <div class="dlg-head">${aihIconSvg("folder", { size: 16 })} ` +
            `${escapeHtml(t("st.moveTitle", { count: selected.length }))}` +
            `<span class="x" data-dialog="close">${aihIconSvg("x", { size: 14 })}</span></div>
            <div class="dlg-body">
                <div class="lead">${escapeHtml(t("st.moveTarget"))}</div>
                <select data-dialog="dest" style="width:100%;height:28px;background:var(--holaf-input-background);color:var(--holaf-text-primary);border:1px solid var(--holaf-border-color);border-radius:4px">${options}</select>
            </div>
            <div class="dlg-foot">
                <button class="btn" data-dialog="cancel">${escapeHtml(t("st.cancel"))}</button>
                <button class="btn accent" data-dialog="confirm">${aihIconSvg("folder", { size: 13 })} ${escapeHtml(
                    t("st.moveConfirm")
                )}</button>
            </div>`);
        this._dialog.querySelector('[data-dialog="cancel"]').onclick = () => this._closeDialog();
        this._dialog.querySelector('[data-dialog="close"]').onclick = () => this._closeDialog();
        this._dialog.querySelector('[data-dialog="confirm"]').onclick = () => {
            const dest = this._dialog.querySelector('[data-dialog="dest"]').value;
            this._performMove(selected.map((node) => node.path), dest);
        };
    },

    _moveTargets() {
        const view = this._viewNode();
        if (!view) return [];
        const out = [];
        // Un libellé de dossier = suite de segments séparés par « / ». Le
        // pseudo-nœud racine (`all`, sans `path`) n'ajoute AUCUN segment ; les
        // autres sont toujours concaténés AVEC leur séparateur.
        const join = (acc, name) => {
            const part = dirLabel(name);
            if (!acc) return part;
            return /[\\/]$/.test(acc) ? `${acc}${part}` : `${acc}/${part}`;
        };
        const walk = (node, acc) => {
            if (node.kind !== "dir") return;
            const label = join(acc, node.name);
            if (node.path) out.push({ path: node.path, label });
            // Le nœud racine virtuel (path vide) n'apparaît pas dans le label.
            const prefix = node.path ? label : acc;
            for (const child of node.children || []) {
                if (child.kind === "dir") walk(child, prefix);
            }
        };
        walk(view, "");
        return out;
    },

    async _performMove(paths, destDir) {
        this._closeDialog();
        try {
            const result = await HolafFetch.post(API.move, {
                // Purge des fiches `model_knowledge` des sources déplacées :
                // même option que la suppression (`purge_cache`), activée par
                // défaut côté front (les fiches décrivent un chemin disparu).
                body: { paths, dest_dir: destDir, purge_cache: true },
            });
            const moved = (result && result.moved) || [];
            const errors = (result && result.errors) || [];
            if (errors.length) {
                showToast({ message: `${t("st.moveError")} — ${errors[0].message || errors[0].code}`, type: "warning" });
            } else {
                showToast({ message: t("st.moved", { count: moved.length }), type: "success" });
            }
        } catch (e) {
            showToast({ message: this._errorText(e), type: "error" });
        }
        await this._startScan(true);
    },

    // ── Révéler le dossier ──────────────────────────────────────────────

    async _reveal() {
        if (!(this.state.capabilities && this.state.capabilities.reveal)) {
            showToast({ message: t("st.revealUnavailable"), type: "info" });
            return;
        }
        const selected = this._selectedNodes();
        const view = this._viewNode();
        const path = (selected[0] && selected[0].path) || (view && view.path) || "";
        if (!path) return;
        try {
            const result = await HolafFetch.post(API.reveal, { body: { path } });
            if (!result || !result.ok) {
                showToast({ message: (result && result.message) || t("st.revealUnavailable"), type: "info" });
            }
        } catch (e) {
            showToast({ message: this._errorText(e), type: "error" });
        }
    },

    // ── Modale (dim + dialog dans le panneau) ───────────────────────────

    _openDialog(inner) {
        this._closeDialog();
        const dim = document.createElement("div");
        dim.className = "st-dim";
        dim.dataset.dialog = "dim";
        const dialog = document.createElement("div");
        dialog.className = "st-dialog";
        dialog.dataset.dialog = "dialog";
        dialog.innerHTML = inner;
        dim.onclick = () => this._closeDialog();
        const host = (this.panelElements && this.panelElements.panelEl) || this.els.content;
        host.appendChild(dim);
        host.appendChild(dialog);
        this.state.dialog = { dim, dialog };
        this._dialog = dialog;
    },

    _closeDialog() {
        const dialog = this.state.dialog;
        if (!dialog) return;
        if (dialog.dim && dialog.dim.parentNode) dialog.dim.parentNode.removeChild(dialog.dim);
        if (dialog.dialog && dialog.dialog.parentNode) dialog.dialog.parentNode.removeChild(dialog.dialog);
        this.state.dialog = null;
        this._dialog = null;
    },
};

// ── Initialisation en page autonome (onglet séparé) ──────────────────────

/** Entrée de `GET /aih/storage/view` (miroir de `initStandaloneGallery`). */
export function initStandaloneStorage() {
    holafStorage.init().then(() => holafStorage.show());
}

// ── Enregistrement dans ComfyUI (panneau overlay) ─────────────────────────

(function register() {
    if (typeof window === "undefined") return;
    const standalone = window.location && window.location.pathname === STANDALONE_PATH;
    const host = app && typeof app.registerExtension === "function" ? app : null;
    if (standalone || !host) {
        // Page autonome (ou hors ComfyUI) : `initStandaloneStorage()` pilote.
        return;
    }
    host.holafStorage = holafStorage;
    host.registerExtension({
        name: "Holaf.Storage.Panel",
        async setup() {
            await holafStorage.init();
        },
    });
})();

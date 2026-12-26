/*
 * Copyright (C) Holaf — ComfyUI-AI-Helper.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * AIH Image Canvas — UI de la node autonome « AIHImageCanvas ».
 *
 * La node est un « mix » Resolution Preset v2 + Load Image + éditeur miniPaint :
 * elle possède SON image (aucun lien avec la galerie du site web), l'ouvre dans
 * l'éditeur ``/minipaint/`` servi same-origin par le pack, et la restitue.
 *
 * RÔLE DE CE FICHIER : le DOM et le protocole d'ouverture/sauvegarde. Il ne
 * calcule AUCUNE résolution (source unique = le backend, via
 * ``GET /aih/node-image/size``) et n'écrit AUCUN fichier lui-même (la
 * sauvegarde passe par ``POST /aih/node-image``).
 *
 *   - les 9 widgets NATIFS restent dans ``node.widgets`` et portent la
 *     sérialisation du workflow ; ils sont MASQUÉS à l'écran (``widget.hidden``
 *     ET ``widget.options.hidden``, sans toucher au type ni à ``serialize``) ;
 *   - un seul DOM widget ``aih_image_canvas_ui`` (``serialize:false``) affiche
 *     3 lignes compactes + l'aperçu en bas. Il est « growable » : il DÉCLARE
 *     une hauteur minimale/maximale CONSTANTES (getMinHeight/getMaxHeight) et
 *     ne surcharge JAMAIS ``computeSize`` — la hauteur de l'aperçu est la part
 *     d'espace libre que le frontend lui attribue, jamais une valeur relue de
 *     ``node.size`` (sinon boucle : le widget demande la hauteur de la node →
 *     LiteGraph agrandit la node → le widget redemande, indéfiniment) ;
 *   - « Edit image » : résolution cible → image existante (ou canvas blanc
 *     opaque) → ``window.open`` sur ``/minipaint/`` (same-origin), avec repli
 *     en overlay iframe sandboxé si le navigateur bloque la fenêtre ;
 *   - l'API de l'éditeur (miniPaint 5.0.1) est ``win.miniPaint`` — AUCUN
 *     ``postMessage`` en 5.0.1 : ``open(source, {name})``, ``on_save({blob,
 *     name})`` (la valeur rendue est une PROMESSE : rejetée, le document reste
 *     « non enregistré ») ;
 *   - à la sauvegarde : ``image_file`` = nom du fichier stocké, ``revision``
 *     incrémenté (les deux sont les widgets natifs → persistés), aperçu
 *     rafraîchi avec ``rev`` en cache-busting.
 *
 * ⚠️ Le nom du DOM widget NE porte PAS le préfixe ``holaf_`` : ``aih/repair_workflow.py``
 * traite tout widget ``holaf_*`` absent de ``CURRENT_EXTENSION_WIDGETS`` comme un
 * résidu legacy (il est ici listé malgré tout, par ceinture et bretelles).
 */

import "./aih_strings.js";

// Helper i18n central (clé brute si le dictionnaire n'est pas encore chargé).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === "function" ? I.t(key, params) : key;
};

(function () {
    "use strict";

    // Clé d'enregistrement Python (nodes/holaf_image_canvas.py). Une seule, aucun
    // alias : un type absent ne s'attacherait JAMAIS (UI générique).
    const NODE_TYPES = ["AIHImageCanvas"];
    const EXTENSION_NAME = "AIH.ImageCanvas";
    const DOM_WIDGET_NAME = "aih_image_canvas_ui";

    // Widgets de résolution : mêmes noms que la Resolution Preset v2 (dont on
    // reprend les types/bornes/défauts côté Python).
    const RESOLUTION_WIDGETS = [
        "model_type", "use_hd", "megapixels", "multiple_of", "aspect_ratio", "orientation",
    ];
    // Widgets natifs masqués à l'écran mais SÉRIALISÉS (persistance du workflow).
    const HIDDEN_WIDGETS = RESOLUTION_WIDGETS.concat(["resize_mode", "image_file", "revision"]);

    // Fenêtre d'édition : nom RÉUTILISÉ (jamais deux éditions concurrentes).
    const EDITOR_WIN_NAME = "aih_minipaint_editor";
    const EDITOR_WIN_WIDTH = 1280;
    const EDITOR_WIN_HEIGHT = 860;
    // Période de surveillance de la fenêtre (fermeture, rechargement, hook perdu).
    const WATCH_MS = 300;
    // Débounce de l'appel /size au changement des widgets de résolution.
    const SIZE_DEBOUNCE_MS = 150;

    const RESIZE_MODES = ["letterbox", "crop", "scale"];
    const DEFAULT_MULTIPLE = 16;
    const DEFAULT_MEGAPIXELS = 2.5;
    const DEFAULT_ASPECT = "3:4";

    // Nom de BASE d'une image de node (miroir de aih/node_image.py NAME_RE).
    const NAME_RX = /^[A-Za-z0-9_-]{1,64}\.png$/;

    // Hauteur minimale DÉCLARÉE de la zone DOM widget (3 lignes + aperçu
    // minimal). C'est une CONSTANTE : c'est la seule hauteur que le frontend
    // lit pour dimensionner la ligne du widget (getMinHeight).
    const MIN_DOM_HEIGHT = 160;
    // Plafond de la zone (l'aperçu cesse de grandir au-delà, même si
    // l'utilisateur étire la node démesurément).
    const MAX_DOM_HEIGHT = 1024;

    // ── Petits utilitaires ───────────────────────────────────────────────

    function titleBarHeight() {
        return (typeof LiteGraph !== "undefined" && LiteGraph.NODE_TITLE_HEIGHT) || 30;
    }

    function widgetOf(node, name) {
        return (node.widgets || []).find((w) => w && w.name === name) || null;
    }

    function widgetValue(node, name, fallback) {
        const widget = widgetOf(node, name);
        if (!widget) return fallback;
        return widget.value === undefined || widget.value === null ? fallback : widget.value;
    }

    /** État de session de CE node (fenêtre, iframe, hook, aperçu). */
    function session(node) {
        if (!node._aihImageCanvas) {
            node._aihImageCanvas = {
                mode: "",          // "" | "window" | "overlay"
                win: null,
                frame: null,
                overlay: null,
                overlayKeys: null,
                doc: null,
                hook: null,
                hookInstalls: 0,
                pushed: false,
                loading: false,
                saving: false,
                name: "",
                source: null,
                timer: null,
                target: null,      // {width, height} — résolution cible connue
                debounce: null,
            };
        }
        return node._aihImageCanvas;
    }

    /** Éléments du DOM widget (créés une fois par node). */
    function uiOf(node) {
        return node._aihImageCanvasUi || null;
    }

    function setStatus(node, text) {
        const ui = uiOf(node);
        if (!ui) return;
        ui.status.textContent = String(text === undefined || text === null ? "" : text);
    }

    function markDirty(node) {
        const graph = node && node.graph ? node.graph : (window.app && window.app.graph);
        if (graph) {
            if (typeof graph.setDirtyCanvas === "function") graph.setDirtyCanvas(true, true);
            if (typeof graph.change === "function") graph.change();
        }
        return graph;
    }

    /** Masque un widget natif sans le détruire (il reste la sérialisation). */
    function hideWidget(node, name) {
        const widget = widgetOf(node, name);
        if (!widget) return;
        widget.options = widget.options || {};
        widget.hidden = true;
        widget.options.hidden = true;
        widget.computeSize = () => [0, -4];
        if (widget.element) widget.element.style.display = "none";
        if (widget.inputEl) widget.inputEl.style.display = "none";
        if (widget.parentEl) widget.parentEl.style.display = "none";
    }

    /** Langue d'ouverture de miniPaint 5.0.1 (« en » n'a PAS de dictionnaire). */
    function miniPaintLang() {
        const I = window.AIH && window.AIH.I18n;
        const locale = (I && typeof I.getLocale === "function") ? String(I.getLocale()) : "fr";
        return locale === "en" ? "en-gb" : "fr";
    }

    function editorUrl() {
        return "/minipaint/?lang=" + encodeURIComponent(miniPaintLang());
    }

    /** Nom de fichier neuf : ``img_<16 hex>.png`` (forme exigée par le serveur). */
    function newImageName() {
        let token = "";
        try {
            const cryptoApi = window.crypto || (typeof crypto !== "undefined" ? crypto : null);
            const bytes = new Uint8Array(8);
            cryptoApi.getRandomValues(bytes);
            token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        } catch (err) {
            token = (Math.random().toString(36).slice(2, 10) + Date.now().toString(36)).slice(0, 16);
        }
        return "img_" + token.slice(0, 16) + ".png";
    }

    /** Nom retenu pour la sauvegarde : celui de l'éditeur s'il est VALIDE. */
    function validNameOr(candidate, fallback) {
        const name = String(candidate === undefined || candidate === null ? "" : candidate).trim();
        if (NAME_RX.test(name)) return name;
        if (NAME_RX.test(String(fallback || "").trim())) return String(fallback).trim();
        return newImageName();
    }

    // ── Résolution cible (SOURCE UNIQUE = le backend) ────────────────────

    /**
     * Query des 6 réglages de résolution. Le front ne calcule RIEN : il transmet
     * les valeurs des widgets natifs et lit ``{width, height}`` en réponse.
     */
    function resolutionQuery(node) {
        const params = new URLSearchParams();
        params.set("model_type", String(widgetValue(node, "model_type", "SDXL")));
        params.set("use_hd", widgetValue(node, "use_hd", false) ? "true" : "false");
        params.set("megapixels", String(widgetValue(node, "megapixels", DEFAULT_MEGAPIXELS)));
        params.set("multiple_of", String(widgetValue(node, "multiple_of", DEFAULT_MULTIPLE)));
        params.set("aspect_ratio", String(widgetValue(node, "aspect_ratio", DEFAULT_ASPECT)));
        params.set("orientation", widgetValue(node, "orientation", false) ? "true" : "false");
        return params.toString();
    }

    async function fetchTargetSize(node) {
        const response = await fetch("/aih/node-image/size?" + resolutionQuery(node), {
            method: "GET",
            credentials: "same-origin",
        });
        if (!response.ok) {
            let detail = "HTTP " + response.status;
            try {
                const data = await response.json();
                if (data && data.error) detail = String(data.error);
            } catch (err) { /* corps non JSON */ }
            throw new Error(detail);
        }
        const data = await response.json();
        const width = Number(data && data.width);
        const height = Number(data && data.height);
        if (!(width > 0) || !(height > 0)) throw new Error("invalid target size");
        session(node).target = { width, height };
        return { width, height };
    }

    /** Rafraîchit la résolution cible (debounce : jamais un appel par frappe). */
    function scheduleTargetRefresh(node, delay) {
        const s = session(node);
        if (s.debounce) clearTimeout(s.debounce);
        s.debounce = setTimeout(async () => {
            s.debounce = null;
            try {
                const target = await fetchTargetSize(node);
                const name = String(widgetValue(node, "image_file", "")).trim();
                if (!NAME_RX.test(name)) {
                    setStatus(node, t("ic.resizedHint", { width: target.width, height: target.height }));
                } else {
                    refreshPreview(node);
                }
            } catch (err) {
                setStatus(node, t("ic.sizeError", { message: (err && err.message) || err }));
            }
        }, delay === undefined ? SIZE_DEBOUNCE_MS : delay);
    }

    // ── Aperçu ───────────────────────────────────────────────────────────

    function previewSrc(node, name) {
        const s = session(node);
        const params = new URLSearchParams();
        if (s.target) {
            params.set("w", String(s.target.width));
            params.set("h", String(s.target.height));
            params.set("mode", String(widgetValue(node, "resize_mode", "letterbox")));
        }
        params.set("rev", String(parseInt(widgetValue(node, "revision", 0), 10) || 0));
        return "/aih/node-image/" + encodeURIComponent(name) + "?" + params.toString();
    }

    function refreshPreview(node) {
        const ui = uiOf(node);
        if (!ui) return;
        const name = String(widgetValue(node, "image_file", "")).trim();
        if (!NAME_RX.test(name)) {
            ui.img.removeAttribute("src");
            ui.img.style.display = "none";
            ui.placeholder.style.display = "block";
            ui.placeholder.textContent = t("ic.noImage");
            return;
        }
        ui.placeholder.style.display = "none";
        ui.img.style.display = "block";
        ui.img.src = previewSrc(node, name);
    }

    // ── Éditeur miniPaint : ouverture, surveillance, hook ────────────────

    function apiFrom(win) {
        if (!win) return null;
        try {
            const api = win.miniPaint;
            return api && typeof api === "object" ? api : null;
        } catch (err) {
            return null; // cross-origin (ne doit jamais arriver : vendor same-origin)
        }
    }

    function editorWindow(node) {
        const s = session(node);
        if (s.mode === "window") return s.win;
        if (s.mode === "overlay" && s.frame) {
            try { return s.frame.contentWindow || null; } catch (err) { return null; }
        }
        return null;
    }

    function openWindow() {
        if (typeof window.open !== "function") return null;
        const features = "width=" + EDITOR_WIN_WIDTH + ",height=" + EDITOR_WIN_HEIGHT
            + ",menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=yes";
        let win = null;
        try {
            win = window.open(editorUrl(), EDITOR_WIN_NAME, features);
        } catch (err) {
            win = null;
        }
        if (!win) return null;
        try { if (win.closed) return null; } catch (err2) { return null; }
        return win;
    }

    /** Repli quand le navigateur bloque la fenêtre : overlay + iframe sandboxé. */
    function openOverlay(node) {
        const s = session(node);
        closeOverlay(node);

        const overlay = document.createElement("div");
        overlay.setAttribute("data-aih-ic", "overlay");
        Object.assign(overlay.style, {
            position: "fixed", inset: "0", zIndex: "9999",
            display: "flex", flexDirection: "column",
            background: "rgba(0, 0, 0, 0.85)",
        });

        const bar = document.createElement("div");
        Object.assign(bar.style, {
            display: "flex", alignItems: "center", justifyContent: "space-between",
            gap: "8px", padding: "4px 10px", background: "#222", color: "#ddd",
            fontSize: "12px",
        });
        const label = document.createElement("span");
        label.textContent = t("ic.editorTitle");
        const close = document.createElement("button");
        close.setAttribute("data-aih-ic", "overlay-close");
        close.textContent = t("ic.closeEditor");
        Object.assign(close.style, {
            fontSize: "11px", padding: "2px 8px", cursor: "pointer",
            background: "#333", color: "#fff", border: "1px solid #555", borderRadius: "3px",
        });
        close.addEventListener("click", () => stopSession(node));
        bar.appendChild(label);
        bar.appendChild(close);

        const frame = document.createElement("iframe");
        frame.setAttribute("data-aih-ic", "frame");
        // same-origin OBLIGATOIRE : l'API de miniPaint 5.0.1 est `win.miniPaint`
        // (aucun postMessage) — le vendor est servi par CE serveur.
        frame.setAttribute("sandbox", "allow-same-origin allow-scripts allow-downloads allow-modals");
        Object.assign(frame.style, {
            flex: "1 1 auto", width: "100%", border: "0", background: "#111",
        });

        overlay.appendChild(bar);
        overlay.appendChild(frame);
        document.body.appendChild(overlay);

        const onKey = (event) => {
            if (event && event.key === "Escape") stopSession(node);
        };
        document.addEventListener("keydown", onKey);

        s.overlay = overlay;
        s.frame = frame;
        s.overlayKeys = onKey;
        frame.src = editorUrl();
        return overlay;
    }

    function closeOverlay(node) {
        const s = session(node);
        if (s.overlayKeys) {
            try { document.removeEventListener("keydown", s.overlayKeys); } catch (err) { /* ignoré */ }
            s.overlayKeys = null;
        }
        if (s.frame) {
            try {
                const win = s.frame.contentWindow;
                if (win) win.miniPaint = null; // détache l'API morte
            } catch (err) { /* ignoré */ }
            try { s.frame.src = "about:blank"; } catch (err2) { /* ignoré */ }
        }
        if (s.overlay && s.overlay.parentNode) s.overlay.parentNode.removeChild(s.overlay);
        s.overlay = null;
        s.frame = null;
    }

    /** Le hook de retour — RÉFÉRENCE STABLE (la surveillance compare l'identité). */
    function installHook(node, api) {
        const s = session(node);
        if (!s.hook) s.hook = function (file) { return handleSave(node, file); };
        try {
            api.on_save = s.hook;
            s.hookInstalls += 1;
        } catch (err) {
            setStatus(node, t("ic.editorFailed"));
        }
        return s.hook;
    }

    function pushSource(node, api) {
        const s = session(node);
        if (!s.source || typeof api.open !== "function") return Promise.resolve(false);
        let opened;
        try {
            opened = api.open(s.source, { name: s.name });
        } catch (err) {
            setStatus(node, t("ic.editorFailed"));
            return Promise.resolve(false);
        }
        return Promise.resolve(opened).then(() => {
            const target = s.target;
            setStatus(node, t("ic.resizedHint", {
                width: (target && target.width) || 0,
                height: (target && target.height) || 0,
            }));
            return true;
        }, () => {
            setStatus(node, t("ic.editorFailed"));
            return false;
        });
    }

    /** Un tour de surveillance : fermeture, API, hook perdu, document neuf. */
    function watchTick(node) {
        const s = session(node);
        if (!s.mode) return false;
        if (s.mode === "window" && s.win) {
            let closed = false;
            try { closed = !!s.win.closed; } catch (err) { closed = true; }
            if (closed) {
                stopWatch(node);
                s.mode = "";
                s.win = null;
                s.doc = null;
                s.pushed = false;
                return false;
            }
        }
        const win = editorWindow(node);
        if (!win) return false;
        const api = apiFrom(win);
        if (!api || typeof api.open !== "function") return false; // page en cours de chargement
        let doc = null;
        try { doc = win.document || null; } catch (err) { doc = null; }
        // Document NEUF (fenêtre rechargée) : hook ET image perdus → on repousse.
        if (doc && s.doc !== doc) {
            s.doc = doc;
            s.pushed = false;
        }
        if (api.on_save !== s.hook || !s.hook) installHook(node, api);
        if (!s.pushed && s.source) {
            s.pushed = true;
            pushSource(node, api);
        }
        return true;
    }

    function startWatch(node) {
        const s = session(node);
        stopWatch(node);
        if (typeof setInterval !== "function") return false;
        s.timer = setInterval(() => { watchTick(node); }, WATCH_MS);
        if (s.timer && typeof s.timer.unref === "function") s.timer.unref();
        return true;
    }

    function stopWatch(node) {
        const s = session(node);
        if (s.timer) {
            try { clearInterval(s.timer); } catch (err) { /* ignoré */ }
            s.timer = null;
        }
    }

    /** Arrêt complet de la session d'édition (fermeture, retrait de la node). */
    function stopSession(node) {
        const s = session(node);
        stopWatch(node);
        if (s.mode === "overlay") closeOverlay(node);
        const win = s.mode === "window" ? s.win : null;
        if (win) {
            try {
                const api = apiFrom(win);
                if (api) api.on_save = null;
            } catch (err) { /* ignoré */ }
        }
        s.mode = "";
        s.win = null;
        s.doc = null;
        s.pushed = false;
        s.hook = null;
    }

    // ── Sauvegarde (retour de l'éditeur) ─────────────────────────────────

    async function handleSave(node, file) {
        const s = session(node);
        const blob = file && file.blob ? file.blob : null;
        if (!blob || !(blob.size > 0)) {
            const message = t("ic.saveError", { message: t("ic.noImage") });
            setStatus(node, message);
            throw new Error(message);
        }
        s.saving = true;
        setStatus(node, t("ic.saving"));
        try {
            // Résolution cible RELUE au moment d'enregistrer : si les réglages
            // ont changé pendant que la fenêtre d'édition était ouverte, c'est
            // la NOUVELLE résolution qui s'applique (jamais l'ancienne).
            let target = s.target;
            try {
                target = await fetchTargetSize(node);
            } catch (err) {
                if (!target) throw err;
            }
            const mode = String(widgetValue(node, "resize_mode", "letterbox"));
            const name = validNameOr(file && file.name, s.name || newImageName());

            const form = new window.FormData();
            form.append("name", name);
            form.append("data", blob, name);
            // La conversion est faite PAR LE SERVEUR à la résolution cible
            // (filet si les réglages ont changé pendant que la fenêtre était ouverte).
            form.append("w", String(target.width));
            form.append("h", String(target.height));
            form.append("mode", mode);

            const response = await fetch("/aih/node-image", {
                method: "POST",
                body: form,
                credentials: "same-origin",
            });
            if (!response.ok) {
                let detail = "HTTP " + response.status;
                try {
                    const data = await response.json();
                    if (data && data.error) detail = String(data.error);
                } catch (err) { /* corps non JSON */ }
                throw new Error(detail);
            }
            const data = await response.json();
            const stored = (data && data.name && NAME_RX.test(String(data.name)))
                ? String(data.name) : name;

            // Widgets NATIFS = persistance du workflow.
            const fileWidget = widgetOf(node, "image_file");
            if (fileWidget) {
                fileWidget.value = stored;
                if (typeof fileWidget.callback === "function") fileWidget.callback(stored);
            }
            const revisionWidget = widgetOf(node, "revision");
            if (revisionWidget) {
                const next = (parseInt(revisionWidget.value, 10) || 0) + 1;
                revisionWidget.value = next;
                if (typeof revisionWidget.callback === "function") revisionWidget.callback(next);
            }
            s.name = stored;

            markDirty(node);
            refreshPreview(node);
            const width = (data && Number(data.width)) || target.width;
            const height = (data && Number(data.height)) || target.height;
            setStatus(node, t("ic.saved", { width: width, height: height }));
            return { name: stored, width: width, height: height };
        } catch (err) {
            const message = t("ic.saveError", { message: (err && err.message) || err });
            setStatus(node, message);
            throw err instanceof Error ? err : new Error(message);
        } finally {
            s.saving = false;
        }
    }

    // ── Ouverture de l'éditeur (clic « Edit image ») ─────────────────────

    function blankCanvas(width, height) {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        let ctx = null;
        try { ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null; }
        catch (err) { ctx = null; }
        if (ctx) {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, width, height);
        }
        return canvas;
    }

    async function fetchExistingImage(node, name) {
        const target = session(node).target;
        const mode = String(widgetValue(node, "resize_mode", "letterbox"));
        const params = new URLSearchParams();
        if (target) {
            params.set("w", String(target.width));
            params.set("h", String(target.height));
            params.set("mode", mode);
        }
        params.set("rev", String(parseInt(widgetValue(node, "revision", 0), 10) || 0));
        const url = "/aih/node-image/" + encodeURIComponent(name) + "?" + params.toString();
        const response = await fetch(url, { method: "GET", credentials: "same-origin" });
        if (!response.ok) return null; // 404 : l'image n'existe plus → canvas neuf
        const blob = await response.blob();
        try {
            return new window.File([blob], name, { type: blob.type || "image/png" });
        } catch (err) {
            return blob; // repli : un Blob suffit à miniPaint.open
        }
    }

    async function openEditor(node) {
        const s = session(node);
        if (s.loading) return false;
        s.loading = true;
        setStatus(node, t("ic.opening"));
        try {
            const target = await fetchTargetSize(node);
            const existing = String(widgetValue(node, "image_file", "")).trim();
            const hasExisting = NAME_RX.test(existing);
            let source = null;
            if (hasExisting) source = await fetchExistingImage(node, existing);
            if (!source) source = blankCanvas(target.width, target.height);
            s.name = hasExisting ? existing : newImageName();
            s.source = source;
            s.doc = null;
            s.pushed = false;
            s.hook = null;

            const win = openWindow();
            if (win) {
                closeOverlay(node);
                s.mode = "window";
                s.win = win;
            } else {
                // Fenêtre bloquée : jamais d'échec sec → overlay iframe sandboxé.
                s.mode = "overlay";
                s.win = null;
                openOverlay(node);
                setStatus(node, t("ic.editorBlocked"));
            }
            startWatch(node);
            watchTick(node);
            return true;
        } catch (err) {
            setStatus(node, t("ic.sizeError", { message: (err && err.message) || err }));
            return false;
        } finally {
            s.loading = false;
        }
    }

    async function resetImage(node) {
        const name = String(widgetValue(node, "image_file", "")).trim();
        if (!NAME_RX.test(name)) {
            refreshPreview(node);
            return false;
        }
        try {
            const response = await fetch("/aih/node-image/" + encodeURIComponent(name), {
                method: "DELETE",
                credentials: "same-origin",
            });
            if (!response.ok && response.status !== 404) {
                setStatus(node, t("ic.resetError", { message: "HTTP " + response.status }));
                return false;
            }
        } catch (err) {
            setStatus(node, t("ic.resetError", { message: (err && err.message) || err }));
            return false;
        }
        const fileWidget = widgetOf(node, "image_file");
        if (fileWidget) {
            fileWidget.value = "";
            if (typeof fileWidget.callback === "function") fileWidget.callback("");
        }
        const revisionWidget = widgetOf(node, "revision");
        if (revisionWidget) {
            const next = (parseInt(revisionWidget.value, 10) || 0) + 1;
            revisionWidget.value = next;
            if (typeof revisionWidget.callback === "function") revisionWidget.callback(next);
        }
        const s = session(node);
        s.name = "";
        s.source = null;
        markDirty(node);
        refreshPreview(node);
        setStatus(node, t("ic.resetDone"));
        return true;
    }

    // ── Construction du DOM widget ───────────────────────────────────────

    function optionValues(node, name, fallback) {
        const widget = widgetOf(node, name);
        const values = (widget && widget.options && Array.isArray(widget.options.values))
            ? widget.options.values : null;
        return values && values.length ? values.slice() : fallback.slice();
    }

    function buildSelect(options, dataAttr) {
        const select = document.createElement("select");
        select.setAttribute("data-aih-ic", dataAttr);
        for (const value of options) {
            const option = document.createElement("option");
            option.value = String(value);
            option.textContent = String(value);
            select.appendChild(option);
        }
        return select;
    }

    /** Libellés i18n des modes de conversion (valeurs = celles du backend). */
    function resizeModeLabel(mode) {
        if (mode === "crop") return t("ic.convertCrop");
        if (mode === "scale") return t("ic.convertScale");
        if (mode === "letterbox") return t("ic.convertLetterbox");
        return String(mode);
    }

    function applyResizeModeLabels(node) {
        const ui = uiOf(node);
        if (!ui) return;
        for (const option of ui.resizeModeSelect.options) {
            option.textContent = resizeModeLabel(option.value);
        }
    }

    function applyLocale(node) {
        const ui = uiOf(node);
        if (!ui) return;
        ui.editButton.textContent = t("ic.editImage");
        ui.resetButton.textContent = t("ic.reset");
        ui.hdLabelText.textContent = t("ic.hd");
        ui.megapixelsInput.title = t("ic.megapixels");
        ui.megapixelsInput.setAttribute("aria-label", t("ic.megapixels"));
        ui.multipleSelect.title = t("ic.multiple");
        ui.multipleSelect.setAttribute("aria-label", t("ic.multiple"));
        ui.resizeModeSelect.title = t("ic.resizeMode");
        ui.resizeModeSelect.setAttribute("aria-label", t("ic.resizeMode"));
        applyResizeModeLabels(node);
        updateOrientationLabel(node);
        const name = String(widgetValue(node, "image_file", "")).trim();
        if (!NAME_RX.test(name)) ui.placeholder.textContent = t("ic.noImage");
    }

    function updateOrientationLabel(node) {
        const ui = uiOf(node);
        if (!ui) return;
        const landscape = !!widgetValue(node, "orientation", false);
        ui.orientationButton.textContent = landscape ? t("ic.landscape") : t("ic.portrait");
    }

    /** Règles dynamiques : HD (hors mode Megapixels) vs budget + multiple. */
    function updateResolutionUi(node) {
        const ui = uiOf(node);
        if (!ui) return;
        const model = String(widgetValue(node, "model_type", "SDXL"));
        const isMegapixels = model === "Megapixels";
        ui.hdLabel.style.display = isMegapixels ? "none" : "inline-flex";
        ui.megapixelsInput.style.display = isMegapixels ? "inline-block" : "none";
        ui.multipleSelect.style.display = isMegapixels ? "inline-block" : "none";
        ui.hdCheckbox.disabled = isMegapixels;
        updateOrientationLabel(node);
    }

    function syncDomFromWidgets(node) {
        const ui = uiOf(node);
        if (!ui) return;
        ui.modelSelect.value = String(widgetValue(node, "model_type", "SDXL"));
        ui.hdCheckbox.checked = !!widgetValue(node, "use_hd", false);
        const megapixels = parseFloat(widgetValue(node, "megapixels", DEFAULT_MEGAPIXELS));
        ui.megapixelsInput.value = Number.isFinite(megapixels)
            ? String(megapixels) : String(DEFAULT_MEGAPIXELS);
        ui.multipleSelect.value = String(widgetValue(node, "multiple_of", DEFAULT_MULTIPLE));
        ui.aspectSelect.value = String(widgetValue(node, "aspect_ratio", DEFAULT_ASPECT));
        ui.resizeModeSelect.value = String(widgetValue(node, "resize_mode", "letterbox"));
        updateResolutionUi(node);
    }

    /** Écrit dans le widget NATIF (source de la sérialisation) puis rafraîchit. */
    function pushToWidget(node, name, value) {
        const widget = widgetOf(node, name);
        if (!widget) return;
        if (widget.value !== value) {
            widget.value = value;
            if (typeof widget.callback === "function") widget.callback(value);
        }
        markDirty(node);
    }

    function buildDom(node) {
        if (uiOf(node)) return uiOf(node);

        const container = document.createElement("div");
        container.setAttribute("data-aih-ic", "root");
        Object.assign(container.style, {
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            padding: "4px",
            boxSizing: "border-box",
            pointerEvents: "none",
            overflow: "hidden",
        });

        // ── Ligne 1 : model_type + HD + megapixels + multiple ──
        const row1 = document.createElement("div");
        Object.assign(row1.style, { display: "flex", gap: "4px", alignItems: "center", flex: "0 0 auto" });

        const modelSelect = buildSelect(
            optionValues(node, "model_type", ["SDXL"]), "model");
        Object.assign(modelSelect.style, {
            flex: "1 1 auto", minWidth: "0", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto",
        });

        const hdLabel = document.createElement("label");
        Object.assign(hdLabel.style, {
            display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "11px",
            whiteSpace: "nowrap", color: "#ddd", cursor: "pointer", pointerEvents: "auto", userSelect: "none",
        });
        const hdCheckbox = document.createElement("input");
        hdCheckbox.type = "checkbox";
        hdCheckbox.setAttribute("data-aih-ic", "hd");
        const hdLabelText = document.createElement("span");
        hdLabel.appendChild(hdCheckbox);
        hdLabel.appendChild(hdLabelText);

        const megapixelsInput = document.createElement("input");
        megapixelsInput.type = "number";
        megapixelsInput.step = "0.01";
        megapixelsInput.min = "0.25";
        // Plafond ALIGNÉ sur le widget FLOAT du backend (64 MP) : le champ DOM
        // ne doit jamais refuser une valeur que la node accepte.
        megapixelsInput.max = "64";
        megapixelsInput.setAttribute("data-aih-ic", "megapixels");
        Object.assign(megapixelsInput.style, {
            width: "54px", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto", display: "none",
        });

        const multipleSelect = buildSelect(
            optionValues(node, "multiple_of", [8, 16, 32, 64]), "multiple");
        Object.assign(multipleSelect.style, {
            width: "52px", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto", display: "none",
        });

        row1.appendChild(modelSelect);
        row1.appendChild(hdLabel);
        row1.appendChild(megapixelsInput);
        row1.appendChild(multipleSelect);

        // ── Ligne 2 : aspect_ratio + orientation + resize_mode ──
        const row2 = document.createElement("div");
        Object.assign(row2.style, { display: "flex", gap: "4px", alignItems: "center", flex: "0 0 auto" });

        const aspectSelect = buildSelect(
            optionValues(node, "aspect_ratio", ["9:16", "2:3", "3:4", "4:5", "1:1"]), "aspect");
        Object.assign(aspectSelect.style, {
            flex: "1 1 auto", minWidth: "0", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto",
        });

        const orientationButton = document.createElement("button");
        orientationButton.type = "button";
        orientationButton.setAttribute("data-aih-ic", "orientation");
        Object.assign(orientationButton.style, {
            flexShrink: "0", fontSize: "11px", padding: "2px 6px", backgroundColor: "#333",
            color: "#fff", border: "1px solid #555", borderRadius: "3px", cursor: "pointer",
            pointerEvents: "auto",
        });

        const resizeModeSelect = buildSelect(RESIZE_MODES, "resize-mode");
        Object.assign(resizeModeSelect.style, {
            width: "92px", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto",
        });

        row2.appendChild(aspectSelect);
        row2.appendChild(orientationButton);
        row2.appendChild(resizeModeSelect);

        // ── Ligne 3 : bouton « Edit image » + bouton reset + ligne d'état ──
        const row3 = document.createElement("div");
        Object.assign(row3.style, { display: "flex", gap: "4px", alignItems: "center", flex: "0 0 auto" });

        const editButton = document.createElement("button");
        editButton.type = "button";
        editButton.setAttribute("data-aih-ic", "edit");
        Object.assign(editButton.style, {
            flex: "0 0 auto", fontSize: "11px", padding: "2px 8px", backgroundColor: "#333",
            color: "#fff", border: "1px solid #555", borderRadius: "3px", cursor: "pointer",
            pointerEvents: "auto",
        });

        const resetButton = document.createElement("button");
        resetButton.type = "button";
        resetButton.setAttribute("data-aih-ic", "reset");
        Object.assign(resetButton.style, {
            flex: "0 0 auto", fontSize: "11px", padding: "2px 8px", backgroundColor: "#2c2c2c",
            color: "#ccc", border: "1px solid #444", borderRadius: "3px", cursor: "pointer",
            pointerEvents: "auto",
        });

        const status = document.createElement("div");
        status.setAttribute("data-aih-ic", "status");
        Object.assign(status.style, {
            flex: "1 1 auto", minWidth: "0", fontSize: "10px", color: "#888",
            lineHeight: "1.2", whiteSpace: "normal", overflowWrap: "anywhere",
        });

        row3.appendChild(editButton);
        row3.appendChild(resetButton);
        row3.appendChild(status);

        // ── Aperçu : en BAS de la node, dans la part d'espace libre restante
        // (hauteur bornée par getMinHeight / getMaxHeight ; l'image est en
        // object-fit: contain, donc jamais de débordement) ──
        const previewBox = document.createElement("div");
        Object.assign(previewBox.style, {
            position: "relative", width: "100%", flex: "1 1 auto", minHeight: "40px",
            backgroundColor: "rgba(0, 0, 0, 0.2)", borderRadius: "4px",
            display: "flex", alignItems: "center", justifyContent: "center",
            overflow: "hidden", pointerEvents: "none",
        });

        const img = document.createElement("img");
        img.setAttribute("data-aih-ic", "preview");
        img.alt = "";
        Object.assign(img.style, {
            width: "100%", height: "100%", objectFit: "contain", display: "none",
            pointerEvents: "none",
        });

        const placeholder = document.createElement("div");
        placeholder.setAttribute("data-aih-ic", "placeholder");
        Object.assign(placeholder.style, {
            fontSize: "10px", color: "#888", padding: "4px", textAlign: "center",
        });

        previewBox.appendChild(img);
        previewBox.appendChild(placeholder);

        container.appendChild(row1);
        container.appendChild(row2);
        container.appendChild(row3);
        container.appendChild(previewBox);

        const ui = {
            container, row1, row2, row3, previewBox,
            modelSelect, hdLabel, hdCheckbox, hdLabelText,
            megapixelsInput, multipleSelect, aspectSelect, orientationButton,
            resizeModeSelect, editButton, resetButton, status, img, placeholder,
        };
        node._aihImageCanvasUi = ui;
        return ui;
    }

    function aihBoot() {
        // Les extensions du pack ne sont pas chargées dans un ordre garanti :
        // attendre que 04_aih_widget_base.js ait défini window.AIH.waitForApp.
        if (!window.AIH || !window.AIH.waitForApp) { setTimeout(aihBoot, 50); return; }
        window.AIH.waitForApp(function (app) {
            app.registerExtension({
                name: EXTENSION_NAME,

                async beforeRegisterNodeDef(nodeType, nodeData) {
                    if (!NODE_TYPES.includes(nodeData.name)) return;

                    const onNodeCreated = nodeType.prototype.onNodeCreated;
                    nodeType.prototype.onNodeCreated = function () {
                        const result = onNodeCreated ? onNodeCreated.apply(this, arguments) : undefined;
                        const node = this;

                        // Anti-double-init / anti-clone (motif du pack : uid par
                        // instance, pas node.id qui est partagé un instant lors
                        // de la phase configure() d'un clone).
                        node._aihIcBuilt = node._aihIcBuilt || false;
                        if (node._aihIcBuilt || widgetOf(node, DOM_WIDGET_NAME)) return result;
                        if (!widgetOf(node, "image_file") || !widgetOf(node, "revision")) {
                            console.warn("[AIH.ImageCanvas] widgets natifs absents — UI custom désactivée.");
                            return result;
                        }
                        node._aihIcBuilt = true;

                        // 1. Masquage des widgets natifs (sérialisation PRÉSERVÉE).
                        for (const name of HIDDEN_WIDGETS) hideWidget(node, name);

                        // 2. Construction du DOM (3 lignes + aperçu).
                        const ui = buildDom(node);

                        // 3. Un SEUL DOM widget, non sérialisé.
                        const domWidgetIdx = node.addDOMWidget(DOM_WIDGET_NAME, "div", ui.container, {
                            serialize: false,
                            hideOnZoom: false,
                            getMinHeight: () => MIN_DOM_HEIGHT,
                            getMaxHeight: () => MAX_DOM_HEIGHT,
                        });
                        const domWidget = (typeof domWidgetIdx === "number")
                            ? node.widgets[domWidgetIdx]
                            : widgetOf(node, DOM_WIDGET_NAME);
                        if (domWidget) {
                            domWidget.serialize = false;
                            domWidget.options = domWidget.options || {};
                            domWidget.options.serialize = false;
                            // ⚠️ AUCUN ``computeSize`` ici. Un ``computeSize`` dont la
                            // valeur relit ``node.size`` crée une boucle : LiteGraph
                            // (LGraphNode._arrangeWidgets) compare la fin du dernier
                            // widget à la hauteur de la node et appelle setSize dès
                            // qu'elle dépasse → la node grandit de la barre de titre
                            // + des slots à CHAQUE frame. Sans ``computeSize``, le
                            // widget suit le chemin « growable » du frontend :
                            // hauteur = part de l'espace libre, bornée par
                            // getMinHeight / getMaxHeight (constantes).
                        }

                        // Le wrapper créé par addDOMWidget DOIT être en
                        // pointer-events:none, sinon le clic droit n'atteint
                        // jamais le canvas LiteGraph.
                        requestAnimationFrame(() => {
                            const wrapper = ui.container.parentElement;
                            if (wrapper) wrapper.style.pointerEvents = "none";
                        });

                        // 4. Événements DOM → widgets natifs.
                        ui.modelSelect.addEventListener("change", () => {
                            pushToWidget(node, "model_type", ui.modelSelect.value);
                            updateResolutionUi(node);
                            scheduleTargetRefresh(node);
                        });
                        ui.hdCheckbox.addEventListener("change", () => {
                            pushToWidget(node, "use_hd", !!ui.hdCheckbox.checked);
                            scheduleTargetRefresh(node);
                        });
                        const onMegapixels = () => {
                            const value = parseFloat(ui.megapixelsInput.value);
                            if (Number.isFinite(value)) {
                                pushToWidget(node, "megapixels", value);
                                scheduleTargetRefresh(node);
                            }
                        };
                        ui.megapixelsInput.addEventListener("input", onMegapixels);
                        ui.megapixelsInput.addEventListener("change", onMegapixels);
                        ui.multipleSelect.addEventListener("change", () => {
                            pushToWidget(node, "multiple_of", parseInt(ui.multipleSelect.value, 10));
                            scheduleTargetRefresh(node);
                        });
                        ui.aspectSelect.addEventListener("change", () => {
                            pushToWidget(node, "aspect_ratio", ui.aspectSelect.value);
                            scheduleTargetRefresh(node);
                        });
                        ui.orientationButton.addEventListener("click", () => {
                            pushToWidget(node, "orientation", !widgetValue(node, "orientation", false));
                            updateOrientationLabel(node);
                            scheduleTargetRefresh(node);
                        });
                        ui.resizeModeSelect.addEventListener("change", () => {
                            pushToWidget(node, "resize_mode", ui.resizeModeSelect.value);
                            refreshPreview(node);
                        });

                        // 5. Boutons (aucun bouton mort : chaque clic a un effet).
                        ui.editButton.addEventListener("click", () => { openEditor(node); });
                        ui.resetButton.addEventListener("click", () => { resetImage(node); });

                        // 6. Aperçu : une image absente est DITE, jamais muette.
                        ui.img.addEventListener("error", () => {
                            ui.img.style.display = "none";
                            ui.placeholder.style.display = "block";
                            ui.placeholder.textContent = t("ic.missing");
                            setStatus(node, t("ic.missing"));
                        });

                        // 7. Taille : AUCUN pilotage JS de la hauteur. Le conteneur
                        // reste en ``height: 100%`` de la ligne allouée par le
                        // frontend (ComfyUI dimensionne le wrapper du DOM widget à
                        // partir de getMinHeight/getMaxHeight). Écrire ici une
                        // hauteur en px déduite de ``node.size`` rendrait la boucle
                        // de rétroaction possible à nouveau.

                        // 8. Nettoyage au retrait de la node (aucun minuteur orphelin).
                        const originalOnRemoved = node.onRemoved;
                        node.onRemoved = function () {
                            stopSession(node);
                            const res = originalOnRemoved ? originalOnRemoved.apply(this, arguments) : undefined;
                            return res;
                        };

                        // 9. État initial : libellés, valeurs, cible, aperçu.
                        applyLocale(node);
                        syncDomFromWidgets(node);
                        refreshPreview(node);
                        scheduleTargetRefresh(node, 0);

                        // 10. Canal honnête : si le backend envoie un statut à
                        // l'exécution, il s'affiche dans la ligne d'état.
                        const previousExecuted = node.onExecuted;
                        node.onExecuted = function (output) {
                            const res = previousExecuted ? previousExecuted.apply(this, arguments) : undefined;
                            const status = output && output.status;
                            if (Array.isArray(status) && status.length) {
                                setStatus(node, String(status[0] === undefined ? "" : status[0]));
                            }
                            return res;
                        };

                        // 11. Taille minimale compacte (3 lignes + aperçu minimal).
                        const width = Math.max((node.size && node.size[0]) || 0, 260);
                        const minHeight = titleBarHeight() + MIN_DOM_HEIGHT;
                        if (typeof node.setSize === "function") node.setSize([width, minHeight]);
                        else node.size = [width, minHeight];

                        return result;
                    };

                    // Relecture après restauration d'un workflow (onConfigure).
                    const onConfigure = nodeType.prototype.onConfigure;
                    nodeType.prototype.onConfigure = function () {
                        const res = onConfigure ? onConfigure.apply(this, arguments) : undefined;
                        const node = this;
                        setTimeout(() => {
                            if (!uiOf(node)) return;
                            applyLocale(node);
                            syncDomFromWidgets(node);
                            refreshPreview(node);
                            scheduleTargetRefresh(node, 0);
                            const minHeight = titleBarHeight() + MIN_DOM_HEIGHT;
                            if (node.size && node.size[1] < minHeight) {
                                if (typeof node.setSize === "function") node.setSize([node.size[0], minHeight]);
                                else node.size[1] = minHeight;
                            }
                        }, 0);
                        return res;
                    };
                },
            });
        });
    }

    aihBoot();
})();

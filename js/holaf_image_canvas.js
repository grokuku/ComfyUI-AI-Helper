/*
 * Copyright (C) Holaf — ComfyUI-AI-Helper.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * AIH Image Canvas — UI de la node autonome « AIHImageCanvas ».
 *
 * La node est un « mix » Resolution Preset v2 + Load Image + DEUX façons de
 * dessiner l'image (aucun lien avec la galerie du site web) :
 *
 *   1. « Éditer l'image » — l'éditeur miniPaint vendu ``/minipaint/`` servi
 *      same-origin par le pack, ouvert par ``window.open`` (repli en overlay
 *      iframe sandboxé si le navigateur bloque la fenêtre) ;
 *   2. « Dessiner sur le téléphone » — une SESSION ÉPHÉMÈRE de dessin
 *      (``POST /aih/draw-session``) affichée en QR CODE dans la node ;
 *      l'APPLICATION native de dessin ouvre le lien (``POST
 *      /aih/draw/{token}/connect`` ou ``GET /aih/draw/{token}/image`` → la
 *      session passe ``connected``) puis renvoie son PNG
 *      (``POST /aih/draw/{token}``). La session est MULTI-ENVOI : la node
 *      interroge la session toutes les 2 s et applique chaque dessin reçu
 *      (compteur ``uploads``) jusqu'à expiration ou retrait.
 *
 * Les deux panneaux COHABITENT dans le même DOM widget : les 9 widgets NATIFS
 * restent dans ``node.widgets`` et portent la sérialisation du workflow (ils
 * sont MASQUÉS à l'écran sans toucher au type ni à ``serialize``), un seul DOM
 * widget ``aih_image_canvas_ui`` (``serialize:false``) affiche 3 lignes
 * compactes (résolution, conversion, boutons) + le bloc QR (masqué tant
 * qu'aucune session n'est ouverte) + l'aperçu en bas.
 *
 * RÔLE DE CE FICHIER : le DOM et le protocole. Il ne calcule AUCUNE résolution
 * (source unique = le backend, via ``GET /aih/node-image/size``) et n'écrit
 * AUCUN fichier lui-même (miniPaint passe par ``POST /aih/node-image``, le
 * téléphone par ``POST /aih/draw/{token}``).
 *
 * Points verrouillés par les tests :
 *
 *   - le DOM widget est « growable » : il DÉCLARE une hauteur minimale et
 *     maximale CONSTANTES (getMinHeight / getMaxHeight) et ne surcharge JAMAIS
 *     ``computeSize`` — la hauteur de l'aperçu est la part d'espace libre que
 *     le frontend lui attribue, jamais une valeur relue de ``node.size``
 *     (sinon boucle : le widget demande la hauteur de la node → LiteGraph
 *     agrandit la node → le widget redemande, indéfiniment) ;
 *   - « Éditer l'image » : résolution cible → image existante (ou canvas blanc
 *     opaque) → ``window.open`` sur ``/minipaint/`` (same-origin) ; l'API de
 *     l'éditeur (miniPaint 5.0.1) est ``win.miniPaint`` — AUCUN ``postMessage``
 *     en 5.0.1 : ``open(source, {name})``, ``on_save({blob, name})`` (la valeur
 *     rendue est une PROMESSE : rejetée, le document reste « non enregistré ») ;
 *   - « Dessiner sur le téléphone » : ``POST /aih/draw-session`` (name, mode,
 *     settings de résolution) → ``{token, ttl}`` ; QR CODE rendu par la brique
 *     vendorée ``vendor/holaf/holaf-qrcode.js`` (``HolafQrcode.render({text})``
 *     → une ``<svg>`` : aucun service tiers, l'URL ne quitte pas le poste),
 *     CODE COURT du jeton, COMPTE À REBOURS du TTL et bouton « Copier le lien » ;
 *   - l'URL du QR : ``{relay_base}/api/comfy/draw/{jeton}`` QUAND le pack a pu
 *     ENREGISTRER la session auprès du relais AI-Helper (``relay_registered:
 *     true`` + ``relay_base``), sinon l'origine courante ``{origine}/aih/draw/
 *     {jeton}`` — un message sous le QR dit alors POURQUOI le lien pointe sur
 *     le pack, plutôt qu'un QR silencieusement inutilisable ;
 *   - polling ``GET /aih/draw-session/{token}`` toutes les 2 s : ``pending``
 *     (QR + compte à rebours), ``connected`` (app CONNECTÉE : QR retiré, plus
 *     aucune limite de temps), ``uploads`` qui augmente (chaque dessin reçu :
 *     ``image_file`` = le nom imposé par la session, ``revision`` incrémenté,
 *     aperçu rechargé avec le nouveau ``rev``, node marquée modifiée, widgets
 *     de RÉSOLUTION et ``resize_mode`` mis à jour avec les choix de l'app — la
 *     session RESTE vivante : redessiner/renvoyer marche autant de fois que
 *     voulu), ``expired`` / 404 / 410 (message clair, QR retiré, minuteurs
 *     arrêtés) ;
 *   - re-clic → ``DELETE`` de l'ancien jeton puis nouvelle session ; retrait de
 *     la node, reconfiguration du workflow et fermeture de l'onglet
 *     (``keepalive``) → ``DELETE`` des jetons vivants.
 *
 * ⚠️ Le nom du DOM widget NE porte PAS le préfixe ``holaf_`` : ``aih/repair_workflow.py``
 * traite tout widget ``holaf_*`` absent de ``CURRENT_EXTENSION_WIDGETS`` comme un
 * résidu legacy (il est ici listé malgré tout, par ceinture et bretelles).
 */

import "./aih_strings.js";
import { HolafQrcode } from "./vendor/holaf/holaf-qrcode.js";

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

    // Fenêtre d'édition miniPaint : nom RÉUTILISÉ (jamais deux éditions concurrentes).
    const EDITOR_WIN_NAME = "aih_minipaint_editor";
    const EDITOR_WIN_WIDTH = 1280;
    const EDITOR_WIN_HEIGHT = 860;
    // Période de surveillance de la fenêtre (fermeture, rechargement, hook perdu).
    const WATCH_MS = 300;
    // Débounce de l'appel /size au changement des widgets de résolution.
    const SIZE_DEBOUNCE_MS = 150;

    // Session de dessin (téléphone) : polling toutes les 2 s, compte à rebours
    // chaque seconde.
    const POLL_MS = 2000;
    const TICK_MS = 1000;
    // Côté du QR code dans la node (px CSS).
    const QR_SIZE = 132;

    const RESIZE_MODES = ["letterbox", "crop", "scale"];
    const DEFAULT_MULTIPLE = 16;
    const DEFAULT_MEGAPIXELS = 2.5;
    const DEFAULT_ASPECT = "3:4";

    // Nom de BASE d'une image de node (miroir de aih/node_image.py NAME_RE).
    const NAME_RX = /^[A-Za-z0-9_-]{1,64}\.png$/;

    // Base du RELAIS AI-Helper pour le lien de dessin ("" = aucun relais :
    // le lien pointe sur le pack, sur l'origine courante). Résolue à chaque
    // ouverture de session : ``relay_base`` de la réponse de
    // ``POST /aih/draw-session`` (le relais a accepté le jeton), avec repli sur
    // ``GET /aih/draw-config`` (credentials.json, ``server_url``). Le QR pointe
    // alors sur ``{base}/api/comfy/draw/{jeton}`` — joignable de partout, sans
    // compte. Vide = repli sur l'origine (l'URL directe du pack).
    let drawRelayBase = "";

    // Nodes ayant une session de dessin VIVANTE : le jeton est retiré
    // (``DELETE``) quand l'onglet se ferme (la node ne peut plus le faire).
    const activeNodes = new Set();

    // Hauteur minimale DÉCLARÉE de la zone DOM widget (3 lignes de contrôles +
    // l'aperçu minimal). C'est une CONSTANTE : c'est la seule hauteur que le
    // frontend lit pour dimensionner la ligne du widget (getMinHeight).
    const MIN_DOM_HEIGHT = 160;
    // Plafond de la zone (l'aperçu cesse de grandir au-delà, même si
    // l'utilisateur étire la node démesurément).
    const MAX_DOM_HEIGHT = 1024;
    // Hauteur de la node jugée nécessaire quand le bloc QR/session est AFFICHÉ
    // (constante elle aussi). Appliquée UNE SEULE FOIS, à l'ouverture de la
    // session (action de l'utilisateur), jamais depuis un calcul de layout :
    // la boucle de hauteur reste impossible.
    const DRAW_NODE_HEIGHT = 320;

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

    /** État de session de CE node (édition miniPaint ET session de dessin). */
    function session(node) {
        if (!node._aihImageCanvas) {
            node._aihImageCanvas = {
                // ── édition miniPaint ──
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
                timer: null,       // surveillance de la fenêtre d'édition
                // ── dessin sur le téléphone ──
                token: "",         // jeton de la session de dessin en cours
                link: "",          // URL complète encodée dans le QR
                deadline: 0,       // échéance (ms epoch) du jeton
                pollTimer: null,   // intervalle de polling de la session
                ticker: null,      // intervalle du compte à rebours
                drawLoading: false,
                connected: false,  // l'app s'est CONNECTÉE (plus de TTL)
                uploads: 0,        // nombre d'images DÉJÀ appliquées (multi-envoi)
                localNote: "",     // clé i18n du message si le QR pointe sur le pack
                localNoteParams: null, // paramètres ({detail}) de ce message
                // ── commun ──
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

    /** Langue transmise à l'app de dessin (paramètre ``l=`` du lien). */
    function langOf() {
        const I = window.AIH && window.AIH.I18n;
        const locale = (I && typeof I.getLocale === "function") ? String(I.getLocale()) : "fr";
        return locale === "en" ? "en" : "fr";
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

    /** Détail lisible d'une réponse en échec (``{error}`` ou ``HTTP nnn``). */
    async function errorDetail(response) {
        let detail = "HTTP " + (response && response.status);
        try {
            const data = await response.json();
            if (data && data.error) detail = String(data.error);
        } catch (err) { /* corps non JSON */ }
        return detail;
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
        if (!response.ok) throw new Error(await errorDetail(response));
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
            if (!response.ok) throw new Error(await errorDetail(response));
            const data = await response.json();
            const stored = (data && data.name && NAME_RX.test(String(data.name)))
                ? String(data.name) : name;

            // Widgets NATIFS = persistance du workflow. Setters GARDÉS : un
            // callback de widget qui lève ne doit pas empêcher l'incrément de
            // ``revision`` ni le rechargement de l'aperçu.
            setNativeWidget(node, "image_file", stored);
            const revisionWidget = widgetOf(node, "revision");
            if (revisionWidget) {
                setNativeWidget(node, "revision",
                    (parseInt(revisionWidget.value, 10) || 0) + 1);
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

    // ── Ouverture de l'éditeur (clic « Éditer l'image ») ─────────────────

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

    // ── Session de dessin (téléphone) : jeton + QR + polling ─────────────

    /** Base du relais : URL http(s) absolue, sinon "" (repli sur l'origine). */
    function normalizeRelayBase(raw) {
        const value = String(raw === undefined || raw === null ? "" : raw)
            .trim().replace(/\/+$/, "");
        if (!/^https?:\/\//i.test(value)) return "";
        // Contenu mixte : une page https ne peut pas ouvrir un relais http
        // (le navigateur le bloquerait → QR mort).
        const proto = (window.location && window.location.protocol) || "";
        if (proto === "https:" && /^http:\/\//i.test(value)) return "";
        return value;
    }

    /**
     * Message sous le QR quand le lien reste sur l'adresse du pack.
     *
     * Le pack renvoie ``relay_error = {code, status, reason}`` : le motif
     * machine est traduit en une clé i18n (FR/EN) qui dit POURQUOI le relais
     * AI-Helper n'a pas été retenu ET quoi configurer. Sans motif (pack plus
     * ancien), on retombe sur le message générique « enregistrement échoué ».
     */
    function relayNoteFor(relayError) {
        if (!relayError || typeof relayError !== "object") {
            return { key: "pc.localLinkRefused", params: null };
        }
        const code = String(relayError.code || "");
        const status = Number(relayError.status) || 0;
        const reason = String(relayError.reason || "").trim();
        const parts = [];
        if (status) parts.push("HTTP " + status);
        if (reason) parts.push(reason);
        const detail = parts.join(" · ");
        if (code === "no_api_key") return { key: "pc.localLinkNoApiKey", params: null };
        if (code === "no_server") return { key: "pc.localLinkNoServer", params: null };
        if (code === "relay_unreachable") {
            return { key: "pc.localLinkUnreachable", params: null };
        }
        if (code === "relay_not_configured") {
            return { key: "pc.localLinkNotConfigured", params: { detail: detail || "?" } };
        }
        if (code === "relay_unauthorized") {
            return { key: "pc.localLinkUnauthorized", params: { detail: detail || "?" } };
        }
        if (detail) return { key: "pc.localLinkRelayError", params: { detail: detail } };
        return { key: "pc.localLinkRefused", params: null };
    }

    /** Texte du message sous le QR (clé i18n + paramètres de la session). */
    function relayNoteText(s) {
        if (!s.localNote) return "";
        return s.localNoteParams ? t(s.localNote, s.localNoteParams) : t(s.localNote);
    }

    /** Lit la base du relais côté pack ; toute erreur → repli silencieux. */
    async function resolveRelayBase() {
        try {
            const response = await fetch("/aih/draw-config", {
                method: "GET",
                credentials: "same-origin",
            });
            if (!response.ok) return "";
            const data = await response.json();
            return normalizeRelayBase(data && data.base_url);
        } catch (err) {
            return "";
        }
    }

    /** URL de dessin encodée dans le QR code (relais AI-Helper ou pack).
     *
     * Le paramètre ``l=`` porte la LANGUE de l'app de dessin
     * (``DrawLink.languageOf`` côté AI-Helper-Companion) : le pack ne le lit
     * pas lui-même, mais il doit le transmettre tel quel.
     */
    function drawUrl(token) {
        const suffix = "draw/" + encodeURIComponent(token) + "?l=" + langOf();
        if (drawRelayBase) return drawRelayBase + "/api/comfy/" + suffix;
        const origin = (window.location && window.location.origin)
            ? String(window.location.origin) : "";
        return origin + "/aih/" + suffix;
    }

    function formatTime(seconds) {
        const total = Math.max(0, Math.round(Number(seconds) || 0));
        const minutes = Math.floor(total / 60);
        const rest = total % 60;
        return String(minutes) + ":" + (rest < 10 ? "0" : "") + String(rest);
    }

    /** Réglages de résolution courants de la node (envoyés à la session). */
    function currentDrawSettings(node) {
        return {
            model_type: String(widgetValue(node, "model_type", "SDXL")),
            use_hd: !!widgetValue(node, "use_hd", false),
            megapixels: parseFloat(widgetValue(node, "megapixels", DEFAULT_MEGAPIXELS)),
            multiple_of: parseInt(widgetValue(node, "multiple_of", DEFAULT_MULTIPLE), 10),
            aspect_ratio: String(widgetValue(node, "aspect_ratio", DEFAULT_ASPECT)),
            orientation: !!widgetValue(node, "orientation", false),
        };
    }

    /** Réserve la place du bloc QR/session (une seule fois, à l'ouverture). */
    function ensureDrawRoom(node) {
        const needed = titleBarHeight() + DRAW_NODE_HEIGHT;
        const size = node && node.size ? node.size : null;
        if (size && size[1] >= needed) return;
        const width = (size && size[0]) || 320;
        if (typeof node.setSize === "function") node.setSize([width, needed]);
        else if (node.size) node.size = [width, needed];
    }

    function hideQr(node) {
        const ui = uiOf(node);
        if (!ui) return;
        ui.qrBox.style.display = "none";
        ui.qrContainer.innerHTML = "";
        ui.code.textContent = "";
        ui.countdown.textContent = "";
        ui.link.textContent = "";
        if (ui.relayNote) {
            ui.relayNote.textContent = "";
            ui.relayNote.style.display = "none";
        }
    }

    function showQr(node, token, ttl) {
        const ui = uiOf(node);
        if (!ui) return;
        const link = drawUrl(token);
        ui.qrBox.style.display = "flex";
        ui.qrContainer.innerHTML = "";
        let svg = null;
        try {
            // Brique vendorée : rendu LOCAL (aucun service tiers). Le style de
            // la brique n'est pas injecté dans le document ComfyUI (CSP) : les
            // dimensions sont posées ici.
            svg = HolafQrcode.render({
                text: link,
                ecc: "M",
                margin: 3,
                size: QR_SIZE,
                alt: t("pc.qrAlt"),
                injectStyles: false,
            });
        } catch (err) {
            svg = null;
        }
        if (svg) {
            // Le style de la brique n'est pas injecté (CSP de la page hôte) :
            // les dimensions sont posées ici, sans règle CSS globale.
            svg.style.setProperty("display", "block");
            svg.style.setProperty("max-width", "100%");
            svg.style.setProperty("height", "auto");
            ui.qrContainer.appendChild(svg);
        } else {
            ui.qrContainer.textContent = t("pc.qrUnavailable");
        }
        ui.code.textContent = t("pc.shortCode", { code: token.slice(0, 8) });
        ui.countdown.textContent = t("pc.expiresIn", { time: formatTime(ttl) });
        ui.link.textContent = link;
        // Lien direct sur le pack (relais indisponible) : on le DIT sous le QR.
        if (ui.relayNote) {
            const note = relayNoteText(session(node));
            ui.relayNote.textContent = note;
            ui.relayNote.style.display = note ? "block" : "none";
        }
        // Le bloc QR prend de la place : on agrandit la node UNE fois.
        ensureDrawRoom(node);
    }

    function stopDrawTimers(node) {
        const s = session(node);
        if (s.pollTimer) {
            try { clearInterval(s.pollTimer); } catch (err) { /* ignoré */ }
            s.pollTimer = null;
        }
        if (s.ticker) {
            try { clearInterval(s.ticker); } catch (err) { /* ignoré */ }
            s.ticker = null;
        }
    }

    /** Arrêt complet de la session de dessin (minuteurs + QR + jeton oublié). */
    function stopDrawSession(node) {
        const s = session(node);
        stopDrawTimers(node);
        hideQr(node);
        s.token = "";
        s.link = "";
        s.deadline = 0;
        s.uploads = 0;
        s.localNote = "";
        s.localNoteParams = null;
        s.connected = false;
        activeNodes.delete(node);
    }

    /** L'app s'est CONNECTÉE (QR scanné) : le QR disparaît, le polling continue.
     *
     * La session est alors CONNECTÉE : plus aucune limite de temps (elle reste
     * valable jusqu'à son retrait, et accepte autant d'envois que nécessaire) —
     * le compte à rebours de connexion disparaît.
     */
    function applyConnected(node) {
        const s = session(node);
        if (s.connected) return;
        s.connected = true;
        s.deadline = 0;
        // Le BLOC QR entier disparaît (pas seulement son contenu) : le jeton
        // reste vivant pour le polling, mais plus rien de la phase « scanner
        // le QR » ne doit rester affiché dans la node.
        hideQr(node);
        if (s.uploads > 0) return; // un dessin est déjà arrivé : son statut prime
        setStatus(node, t("pc.phoneConnected"));
    }

    function tickCountdown(node) {
        const s = session(node);
        const ui = uiOf(node);
        // Session connectée : plus de compte à rebours (aucune limite de temps).
        if (!ui || !s.token || s.connected) return;
        const remaining = (s.deadline - Date.now()) / 1000;
        if (remaining <= 0) {
            // TTL écoulé : la session est finie. Le QR et le code court
            // DISPARAISSENT (sinon un QR mort resterait affiché dans la node)
            // et plus aucun polling n'est armé.
            finishDrawExpired(node, t("pc.expired"));
            return;
        }
        ui.countdown.textContent = t("pc.expiresIn", { time: formatTime(remaining) });
    }

    function startDrawTimers(node) {
        stopDrawTimers(node);
        const s = session(node);
        if (typeof setInterval !== "function") return;
        s.pollTimer = setInterval(() => { pollDrawTick(node); }, POLL_MS);
        if (s.pollTimer && typeof s.pollTimer.unref === "function") s.pollTimer.unref();
        s.ticker = setInterval(() => { tickCountdown(node); }, TICK_MS);
        if (s.ticker && typeof s.ticker.unref === "function") s.ticker.unref();
    }

    /** Un champ de widget : n'écrit QUE si la valeur diffère (aucun bruit).
     *
     * Le ``callback`` du widget est TOUJOURS enveloppé : un callback qui lève
     * (widget masqué, frontend réactif) ne doit JAMAIS faire avorter la suite
     * de la mise à jour (sinon ``revision`` resterait inchangé et ComfyUI ne
     * ré-exécuterait pas la node).
     */
    function setNativeWidget(node, name, value) {
        const widget = widgetOf(node, name);
        if (!widget) return false;
        if (widget.value === value) return false;
        widget.value = value;
        if (typeof widget.callback === "function") {
            try { widget.callback(value); } catch (err) { /* ignoré */ }
        }
        return true;
    }

    /** Réglages de résolution du TÉLÉPHONE → widgets NATIFS de la node.
     *
     * N'APPELÉ JAMAIS ``scheduleTargetRefresh`` : la cible vient du téléphone,
     * redemander la résolution au serveur serait un aller-retour inutile (et
     * une boucle si le résultat différait).
     *
     * Returns:
     *     bool: vrai si au moins une valeur du node a changé.
     */
    function applyPhoneSettings(node, settings) {
        if (!settings || typeof settings !== "object") return false;
        const wanted = [
            ["model_type", settings.model_type === undefined
                ? undefined : String(settings.model_type)],
            ["use_hd", settings.use_hd === undefined ? undefined : !!settings.use_hd],
            ["megapixels", settings.megapixels === undefined
                ? undefined : parseFloat(settings.megapixels)],
            ["multiple_of", settings.multiple_of === undefined
                ? undefined : parseInt(settings.multiple_of, 10)],
            ["aspect_ratio", settings.aspect_ratio === undefined
                ? undefined : String(settings.aspect_ratio)],
            ["orientation", settings.orientation === undefined
                ? undefined : !!settings.orientation],
        ];
        let changed = false;
        for (const [name, value] of wanted) {
            if (value === undefined) continue;
            if (typeof value === "number" && !Number.isFinite(value)) continue;
            if (setNativeWidget(node, name, value)) changed = true;
        }
        if (changed) markDirty(node);
        return changed;
    }

    /** Mode de conversion du téléphone → widget natif ``resize_mode``. */
    function applyPhoneResizeMode(node, mode) {
        if (!mode) return false;
        const changed = setNativeWidget(node, "resize_mode", String(mode));
        if (changed) markDirty(node);
        return changed;
    }

    /** Cible choisie SUR LE TÉLÉPHONE (taille + mode) → widgets de la node.
     *
     * Appelée UNIQUEMENT quand le dessin arrive (« done ») : la node reçoit
     * tout d'un bloc (image + taille + mode de conversion réellement utilisés).
     * Aucun appel serveur n'est déclenché : la cible vient du téléphone.
     */
    function applyPhoneTarget(node, data) {
        const s = session(node);
        applyPhoneResizeMode(node, data && data.mode);
        const width = Number(data && data.width) || 0;
        const height = Number(data && data.height) || 0;
        if (width > 0 && height > 0) s.target = { width: width, height: height };
    }

    /** Applique les réglages de résolution choisis sur le téléphone. */
    function applySettings(node, settings) {
        if (!settings || typeof settings !== "object") return;
        applyPhoneSettings(node, settings);
        syncDomFromWidgets(node);
        scheduleTargetRefresh(node);
    }

    /** Un dessin est arrivé de l'app : widgets natifs, aperçu, node marqué.
     *
     * MULTI-ENVOI : la session n'est PAS consommée (le téléphone peut
     * redessiner et renvoyer, chaque envoi incrémente ``uploads``) — le polling
     * CONTINUE jusqu'à expiration ou retrait de la node.
     *
     * ORDRE CRITIQUE : ``image_file`` ET ``revision`` sont posés en PREMIER
     * (avec le setter gardé, dont le callback est enveloppé), puis les réglages
     * de l'app (mode + cible + réglages de résolution, chacun sous ``try``), puis
     * l'aperçu est rechargé et le graphe marqué modifié : c'est ``revision`` qui
     * force ComfyUI à ré-exécuter la node et le ``rev`` de l'URL qui casse le
     * cache de l'aperçu — rien ne doit pouvoir les sauter.
     */
    function applyDone(node, data) {
        const s = session(node);
        const name = String((data && data.name) || "").trim();
        if (NAME_RX.test(name)) {
            setNativeWidget(node, "image_file", name);
            s.name = name;
        }
        const revisionWidget = widgetOf(node, "revision");
        if (revisionWidget) {
            const next = (parseInt(revisionWidget.value, 10) || 0) + 1;
            setNativeWidget(node, "revision", next);
        }
        // La cible et le mode de conversion de l'app font foi : appliqués AVANT
        // l'aperçu (qui porte ``mode`` et ``w``/``h`` dans son URL). Chaque
        // étape est isolée : aucune ne peut empêcher les suivantes.
        try { applyPhoneTarget(node, data); } catch (err) { /* ignoré */ }
        try {
            if (data && data.settings) applySettings(node, data.settings);
        } catch (err) { /* ignoré */ }
        // Aperçu : l'URL porte ``rev`` (le widget vient d'être incrémenté) →
        // l'image est TOUJOURS redemandée, jamais servie par le cache.
        refreshPreview(node);
        markDirty(node);
        const width = Number(data && data.width) || (s.target ? s.target.width : 0);
        const height = Number(data && data.height) || (s.target ? s.target.height : 0);
        setStatus(node, t("pc.saved", { width: width, height: height }));
    }

    function finishDrawExpired(node, message) {
        stopDrawSession(node);
        setStatus(node, message || t("pc.expired"));
    }

    /** Un tour de polling : l'état de la session décide de la suite. */
    async function pollDrawTick(node) {
        const s = session(node);
        const token = s.token;
        if (!token) return;
        let response;
        try {
            response = await fetch("/aih/draw-session/" + encodeURIComponent(token), {
                method: "GET",
                credentials: "same-origin",
            });
        } catch (err) {
            setStatus(node, t("pc.pollError", { message: (err && err.message) || err }));
            return;
        }
        if (response.status === 404) {
            finishDrawExpired(node, t("pc.sessionGone"));
            return;
        }
        if (response.status === 410) {
            finishDrawExpired(node, t("pc.expired"));
            return;
        }
        if (!response.ok) {
            setStatus(node, t("pc.pollError", { message: "HTTP " + response.status }));
            return;
        }
        let data = null;
        try {
            data = await response.json();
        } catch (err) {
            setStatus(node, t("pc.pollError", { message: (err && err.message) || err }));
            return;
        }
        if (s.token !== token) return; // session remplacée entre-temps
        const state = String((data && data.state) || "");
        if (state === "expired") {
            finishDrawExpired(node, t("pc.expired"));
            return;
        }
        // MULTI-ENVOI : chaque envoi de l'app incrémente ``uploads``. Un dessin
        // est APPLIQUÉ dès que le compteur dépasse celui déjà appliqué — la
        // session reste vivante et le polling CONTINUE (dessiner → envoyer →
        // redessiner → renvoyer).
        const uploads = Number(data && data.uploads) || 0;
        const received = uploads > s.uploads;
        if (state === "connected") {
            // Session connectée (l'app a appelé ``…/connect`` ou ``…/image``,
            // ou elle vient d'envoyer un dessin) : QR retiré, session SANS
            // limite de temps. Appelé AVANT ``applyDone`` pour que le QR
            // disparaisse même si le premier envoi précède la connexion.
            applyConnected(node);
        }
        if (received) {
            s.uploads = Math.max(s.uploads, uploads);
            applyDone(node, data);
            return;
        }
        if (state === "connected") return;
        if (data && data.remaining !== undefined) {
            s.deadline = Date.now() + (Number(data.remaining) || 0) * 1000;
        }
    }

    /** Jette la session de dessin courante (re-clic, annulation, retrait). */
    async function deleteDrawSession(node) {
        const token = session(node).token;
        stopDrawSession(node);
        if (!token) return false;
        try {
            await fetch("/aih/draw-session/" + encodeURIComponent(token), {
                method: "DELETE",
                credentials: "same-origin",
            });
            return true;
        } catch (err) {
            return false;
        }
    }

    /** Ouvre une session de dessin : jeton, QR, compte à rebours, polling. */
    async function startDrawSession(node) {
        const s = session(node);
        if (s.drawLoading) return false;
        s.drawLoading = true;
        setStatus(node, t("pc.sessionStarting"));
        try {
            // Re-clic : l'ancien jeton est JETÉ avant d'en ouvrir un nouveau.
            if (s.token) await deleteDrawSession(node);
            const response = await fetch("/aih/draw-session", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({
                    name: String(widgetValue(node, "image_file", "")).trim(),
                    mode: String(widgetValue(node, "resize_mode", "letterbox")),
                    settings: currentDrawSettings(node),
                }),
            });
            if (!response.ok) throw new Error(await errorDetail(response));
            const data = await response.json();
            const token = String((data && data.token) || "");
            if (!token) throw new Error("jeton absent");
            const ttl = Number(data && data.ttl) || 0;
            // Base du QR : le RELAIS AI-Helper seulement si le pack a pu
            // ENREGISTRER le jeton auprès de lui (``relay_registered``) ET
            // qu'une base exploitable est connue ; sinon repli sur l'origine
            // courante (URL directe du pack), avec un message explicite.
            const registered = !!data && data.relay_registered === true;
            const announced = normalizeRelayBase(data && data.relay_base);
            const relayBase = registered ? (announced || await resolveRelayBase()) : "";
            // Le pack a-t-il pu OUVRIR le tunnel inverse (long-poll sortant vers
            // AI-Helper) ? S'il a répondu non, le relais n'aura personne à qui
            // confier le dessin : l'app recevrait un 504 incompréhensible
            // (« n'a pas répondu à temps »). On le dit ICI, avec le motif.
            const tunnelState = (data && data.tunnel && typeof data.tunnel === "object")
                ? data.tunnel : null;
            const tunnelDown = !!tunnelState && tunnelState.running === false;
            drawRelayBase = relayBase;
            if (tunnelDown && relayBase) {
                s.localNote = "pc.tunnelNotStarted";
                s.localNoteParams = { reason: String(tunnelState.reason || "?") };
            } else if (relayBase) {
                s.localNote = "";
                s.localNoteParams = null;
            } else if (registered) {
                s.localNote = "pc.localLinkNoRelay";
                s.localNoteParams = null;
            } else {
                const note = relayNoteFor(data && data.relay_error);
                s.localNote = note.key;
                s.localNoteParams = note.params;
            }
            s.token = token;
            s.link = drawUrl(token);
            s.deadline = Date.now() + ttl * 1000;
            s.connected = false;
            s.uploads = 0;
            activeNodes.add(node);
            showQr(node, token, ttl);
            setStatus(node, t("pc.sessionReady", { code: token.slice(0, 8) }));
            startDrawTimers(node);
            return true;
        } catch (err) {
            stopDrawSession(node);
            setStatus(node, t("pc.sessionError", { message: (err && err.message) || err }));
            return false;
        } finally {
            s.drawLoading = false;
        }
    }

    /** Copie le lien de dessin dans le presse-papiers. */
    async function copyDrawLink(node) {
        const s = session(node);
        if (!s.link) return false;
        const nav = (typeof navigator !== "undefined") ? navigator : null;
        try {
            if (!nav || !nav.clipboard || typeof nav.clipboard.writeText !== "function") {
                throw new Error("presse-papiers indisponible");
            }
            await nav.clipboard.writeText(s.link);
            setStatus(node, t("pc.linkCopied"));
            return true;
        } catch (err) {
            setStatus(node, t("pc.copyFailed"));
            return false;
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

    /** Petit bouton du panneau (même apparence pour Éditer / Dessiner / reset). */
    function smallButton(dataAttr, primary) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("data-aih-ic", dataAttr);
        Object.assign(button.style, {
            flex: "0 0 auto", fontSize: "11px", padding: "2px 8px",
            backgroundColor: primary ? "#333" : "#2c2c2c",
            color: primary ? "#fff" : "#ccc",
            border: "1px solid " + (primary ? "#555" : "#444"),
            borderRadius: "3px", cursor: "pointer", pointerEvents: "auto",
        });
        return button;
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
        ui.drawButton.textContent = t("pc.drawOnPhone");
        ui.resetButton.textContent = t("ic.reset");
        ui.copyButton.textContent = t("pc.copyLink");
        ui.cancelButton.textContent = t("pc.cancelSession");
        ui.hdLabelText.textContent = t("ic.hd");
        ui.megapixelsInput.title = t("ic.megapixels");
        ui.megapixelsInput.setAttribute("aria-label", t("ic.megapixels"));
        ui.multipleSelect.title = t("ic.multiple");
        ui.multipleSelect.setAttribute("aria-label", t("ic.multiple"));
        ui.resizeModeSelect.title = t("ic.resizeMode");
        ui.resizeModeSelect.setAttribute("aria-label", t("ic.resizeMode"));
        applyResizeModeLabels(node);
        updateOrientationLabel(node);
        // Message sous le QR (lien direct sur le pack) : retraduit au changement
        // de langue, comme le reste des libellés.
        if (ui.relayNote) {
            const relayText = relayNoteText(session(node));
            ui.relayNote.textContent = relayText;
            ui.relayNote.style.display = relayText ? "block" : "none";
        }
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

        const orientationButton = smallButton("orientation", true);
        orientationButton.textContent = "";
        Object.assign(orientationButton.style, {
            flexShrink: "0", flex: "0 0 auto", fontSize: "11px", padding: "2px 6px",
        });

        const resizeModeSelect = buildSelect(RESIZE_MODES, "resize-mode");
        Object.assign(resizeModeSelect.style, {
            width: "92px", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto",
        });

        row2.appendChild(aspectSelect);
        row2.appendChild(orientationButton);
        row2.appendChild(resizeModeSelect);

        // ── Ligne 3 : les DEUX façons de dessiner + reset + ligne d'état ──
        const row3 = document.createElement("div");
        Object.assign(row3.style, {
            display: "flex", gap: "4px", alignItems: "center", flex: "0 0 auto", flexWrap: "wrap",
        });

        // 1) éditeur miniPaint (fenêtre / overlay) ; 2) dessin sur le téléphone (QR).
        const editButton = smallButton("edit", true);
        const drawButton = smallButton("draw", true);
        const resetButton = smallButton("reset", false);

        const status = document.createElement("div");
        status.setAttribute("data-aih-ic", "status");
        Object.assign(status.style, {
            flex: "1 1 60px", minWidth: "0", fontSize: "10px", color: "#888",
            lineHeight: "1.2", whiteSpace: "normal", overflowWrap: "anywhere",
        });

        row3.appendChild(editButton);
        row3.appendChild(drawButton);
        row3.appendChild(resetButton);
        row3.appendChild(status);

        // ── Bloc session de dessin : QR code + code court + compte à rebours
        // + lien (MASQUÉ tant qu'aucune session n'est ouverte). ──
        const qrBox = document.createElement("div");
        qrBox.setAttribute("data-aih-ic", "qr-box");
        Object.assign(qrBox.style, {
            display: "none", flex: "0 0 auto", alignItems: "center", gap: "6px",
            flexWrap: "wrap",
            backgroundColor: "rgba(255, 255, 255, 0.06)", borderRadius: "4px",
            padding: "4px", boxSizing: "border-box", pointerEvents: "none",
        });

        const qrContainer = document.createElement("div");
        qrContainer.setAttribute("data-aih-ic", "qr");
        Object.assign(qrContainer.style, {
            flex: "0 0 auto", lineHeight: "0", pointerEvents: "none",
        });

        const qrInfo = document.createElement("div");
        Object.assign(qrInfo.style, {
            flex: "1 1 auto", minWidth: "0", display: "flex", flexDirection: "column", gap: "2px",
        });

        const code = document.createElement("div");
        code.setAttribute("data-aih-ic", "code");
        Object.assign(code.style, { fontSize: "11px", color: "#ddd", fontWeight: "600" });

        const countdown = document.createElement("div");
        countdown.setAttribute("data-aih-ic", "countdown");
        Object.assign(countdown.style, { fontSize: "10px", color: "#9cf" });

        const link = document.createElement("div");
        link.setAttribute("data-aih-ic", "link");
        Object.assign(link.style, {
            fontSize: "9px", color: "#888", whiteSpace: "nowrap",
            overflow: "hidden", textOverflow: "ellipsis",
        });

        // Message SOUS le QR : dit pourquoi le lien pointe sur le pack quand
        // le relais AI-Helper ne peut pas servir la page (aucun message
        // silencieux : un QR inutilisable serait sinon indétectable).
        const relayNote = document.createElement("div");
        relayNote.setAttribute("data-aih-ic", "relay-note");
        Object.assign(relayNote.style, {
            flex: "1 1 100%", fontSize: "10px", color: "#ffbe6b", lineHeight: "1.3",
            whiteSpace: "normal", overflowWrap: "anywhere", display: "none",
        });

        const qrButtons = document.createElement("div");
        Object.assign(qrButtons.style, { display: "flex", gap: "4px", flexWrap: "wrap" });
        const copyButton = smallButton("copy", false);
        const cancelButton = smallButton("cancel", false);
        qrButtons.appendChild(copyButton);
        qrButtons.appendChild(cancelButton);

        qrInfo.appendChild(code);
        qrInfo.appendChild(countdown);
        qrInfo.appendChild(link);
        qrInfo.appendChild(qrButtons);

        qrBox.appendChild(qrContainer);
        qrBox.appendChild(qrInfo);
        qrBox.appendChild(relayNote);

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
        container.appendChild(qrBox);
        container.appendChild(previewBox);

        const ui = {
            container, row1, row2, row3, previewBox,
            modelSelect, hdLabel, hdCheckbox, hdLabelText,
            megapixelsInput, multipleSelect, aspectSelect, orientationButton,
            resizeModeSelect, editButton, drawButton, resetButton, status,
            qrBox, qrContainer, code, countdown, link, relayNote, copyButton, cancelButton,
            img, placeholder,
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

                        // 2. Construction du DOM (3 lignes + bloc QR + aperçu).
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
                        ui.drawButton.addEventListener("click", () => { startDrawSession(node); });
                        ui.resetButton.addEventListener("click", () => { resetImage(node); });
                        ui.copyButton.addEventListener("click", () => { copyDrawLink(node); });
                        ui.cancelButton.addEventListener("click", async () => {
                            await deleteDrawSession(node);
                            setStatus(node, t("pc.sessionCancelled"));
                        });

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

                        // 8. Nettoyage au retrait de la node (aucun minuteur
                        // orphelin) + les jetons de dessin sont RETIRÉS côté pack
                        // (la session ne survit pas à la fermeture de la node).
                        const originalOnRemoved = node.onRemoved;
                        node.onRemoved = function () {
                            stopSession(node);
                            deleteDrawSession(node);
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
                            // Workflow changé / node reconfigurée : la session de
                            // dessin précédente n'a plus de raison de vivre → DELETE.
                            if (session(node).token) deleteDrawSession(node);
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

    // Fermeture de l'onglet / du panneau ComfyUI : les jetons de dessin
    // vivants sont RETIRÉS (``keepalive``), sinon ils resteraient en mémoire
    // du pack.
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("beforeunload", () => {
            for (const node of Array.from(activeNodes)) {
                const token = session(node).token;
                if (!token) continue;
                try {
                    fetch("/aih/draw-session/" + encodeURIComponent(token), {
                        method: "DELETE",
                        credentials: "same-origin",
                        keepalive: true,
                    });
                } catch (err) { /* ignoré : fermeture en cours */ }
            }
        });
    }
})();

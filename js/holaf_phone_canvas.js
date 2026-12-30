/*
 * Copyright (C) Holaf — ComfyUI-AI-Helper.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * AIH Phone Canvas — UI de la node « AIHPhoneCanvas ».
 *
 * Clone de ``js/holaf_image_canvas.js`` : mêmes widgets de résolution, même
 * aperçu en bas, même DOM widget « growable » — mais l'édition n'est plus
 * miniPaint, elle se fait SUR LE TÉLÉPHONE :
 *
 *   - « Dessiner sur le téléphone » → ``POST /aih/draw-session`` (name, mode,
 *     settings de résolution) → ``{token, ttl}`` ;
 *   - la node affiche alors un QR CODE (brique vendorée
 *     ``vendor/holaf/holaf-qrcode.js`` : ``HolafQrcode.render({text})`` → une
 *     ``<svg>`` — aucun service tiers, l'URL ne quitte pas le poste), le CODE
 *     COURT du jeton, le COMPTE À REBOURS du TTL et un bouton « Copier le
 *     lien » ;
 *   - l'URL du QR : ``{relay_base}/api/comfy/draw/{jeton}`` QUAND le pack a pu
 *     ENREGISTRER la session auprès du relais AI-Helper (config PAR UTILISATEUR :
 *     ``POST /aih/draw-session`` → ``relay_registered: true`` + ``relay_base``) ;
 *     sinon l'origine courante ``{origine}/aih/draw/{jeton}`` (page servie par
 *     le pack lui-même) — un message sous le QR dit alors POURQUOI le lien
 *     pointe sur le pack, plutôt qu'un QR silencieusement inutilisable ;
 *   - la node INTERROGE ``GET /aih/draw-session/{token}`` toutes les 2 s
 *     jusqu'à ``done`` ou ``expired`` ;
 *   - ``done`` → ``image_file`` = le nom imposé par la session, ``revision``
 *     incrémenté, aperçu rechargé par ``GET /aih/node-image/{name}``, QR retiré,
 *     et les widgets de RÉSOLUTION sont mis à jour avec les réglages choisis
 *     sur le téléphone (le dessin et la node restent cohérents) ;
 *   - re-clic → ``DELETE`` de l'ancien jeton puis nouvelle session.
 *
 * Ce fichier ne calcule AUCUNE résolution (source unique = le backend via
 * ``GET /aih/node-image/size``) et n'écrit AUCUN fichier lui-même (l'écriture
 * est l'envoi du téléphone, ``POST /aih/draw/{token}``).
 *
 * ⚠️ Le nom du DOM widget NE porte PAS le préfixe ``holaf_`` (même règle que
 * ``aih_image_canvas_ui``) et il est listé dans ``CURRENT_EXTENSION_WIDGETS``
 * (``aih/repair_workflow.py``).
 *
 * ⚠️ AUCUN ``computeSize`` sur le DOM widget : un ``computeSize`` qui relit
 * ``node.size`` fait grandir la node indéfiniment (LGraphNode._arrangeWidgets).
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

    // Clé d'enregistrement Python (nodes/holaf_phone_canvas.py). Une seule,
    // aucun alias : un type absent ne s'attacherait JAMAIS (UI générique).
    const NODE_TYPES = ["AIHPhoneCanvas"];
    const EXTENSION_NAME = "AIH.PhoneCanvas";
    const DOM_WIDGET_NAME = "aih_phone_canvas_ui";

    // Widgets de résolution : mêmes noms que la Resolution Preset v2 (dont on
    // reprend les types/bornes/défauts côté Python).
    const RESOLUTION_WIDGETS = [
        "model_type", "use_hd", "megapixels", "multiple_of", "aspect_ratio", "orientation",
    ];
    // Widgets natifs masqués à l'écran mais SÉRIALISÉS (persistance du workflow).
    const HIDDEN_WIDGETS = RESOLUTION_WIDGETS.concat(["resize_mode", "image_file", "revision"]);

    // Session de dessin : polling toutes les 2 s, compte à rebours chaque seconde.
    const POLL_MS = 2000;
    const TICK_MS = 1000;
    // Côté du QR code dans la node (px CSS).
    const QR_SIZE = 132;
    // Débounce de l'appel /size au changement des widgets de résolution.
    const SIZE_DEBOUNCE_MS = 150;

    const RESIZE_MODES = ["letterbox", "crop", "scale"];
    const DEFAULT_MULTIPLE = 16;
    const DEFAULT_MEGAPIXELS = 2.5;
    const DEFAULT_ASPECT = "3:4";

    // Nom de BASE d'une image de node (miroir de aih/node_image.py NAME_RE).
    const NAME_RX = /^[A-Za-z0-9_-]{1,64}\.png$/;

    // Base du RELAIS AI-Helper pour la page de dessin ("" = aucun relais :
    // la page est servie par le pack, sur l'origine courante). Résolue à chaque
    // ouverture de session : ``relay_base`` de la réponse de
    // ``POST /aih/draw-session`` (le relais a accepté le jeton), avec repli sur
    // ``GET /aih/draw-config`` (credentials.json, ``server_url``). Le QR pointe
    // alors sur ``{base}/api/comfy/draw/{jeton}`` — joignable de partout, sans
    // compte. Vide = repli sur l'origine (l'URL directe du pack).
    let drawRelayBase = "";

    // Hauteur minimale DÉCLARÉE de la zone DOM widget (3 lignes de contrôles +
    // le bloc QR/session + l'aperçu minimal). Constantes : ce sont les seules
    // hauteurs que le frontend lit pour dimensionner la ligne du widget.
    const MIN_DOM_HEIGHT = 300;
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

    /** État de session de CE node (jeton, minuteurs, cible, aperçu). */
    function session(node) {
        if (!node._aihPhoneCanvas) {
            node._aihPhoneCanvas = {
                token: "",         // jeton de la session de dessin en cours
                link: "",          // URL complète encodée dans le QR
                deadline: 0,       // échéance (ms epoch) du jeton
                timer: null,       // intervalle de polling
                ticker: null,      // intervalle du compte à rebours
                loading: false,
                name: "",
                target: null,      // {width, height} — résolution cible connue
                debounce: null,
                localNote: "",     // clé i18n du message si le QR pointe sur le pack
            };
        }
        return node._aihPhoneCanvas;
    }

    /** Éléments du DOM widget (créés une fois par node). */
    function uiOf(node) {
        return node._aihPhoneCanvasUi || null;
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

    /** Langue de la page de dessin (« fr » ou « en »). */
    function langOf() {
        const I = window.AIH && window.AIH.I18n;
        const locale = (I && typeof I.getLocale === "function") ? String(I.getLocale()) : "fr";
        return locale === "en" ? "en" : "fr";
    }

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

    /** URL de la page de dessin (encodée dans le QR code). */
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

    // ── Session de dessin (jeton + QR + polling) ─────────────────────────

    /** Réglages de résolution courants de la node (envoyés à la session). */
    function currentSettings(node) {
        return {
            model_type: String(widgetValue(node, "model_type", "SDXL")),
            use_hd: !!widgetValue(node, "use_hd", false),
            megapixels: parseFloat(widgetValue(node, "megapixels", DEFAULT_MEGAPIXELS)),
            multiple_of: parseInt(widgetValue(node, "multiple_of", DEFAULT_MULTIPLE), 10),
            aspect_ratio: String(widgetValue(node, "aspect_ratio", DEFAULT_ASPECT)),
            orientation: !!widgetValue(node, "orientation", false),
        };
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
            // Briques vendorée : rendu LOCAL (aucun service tiers). Le style de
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
            const note = session(node).localNote;
            ui.relayNote.textContent = note ? t(note) : "";
            ui.relayNote.style.display = note ? "block" : "none";
        }
    }

    function stopTimers(node) {
        const s = session(node);
        if (s.timer) {
            try { clearInterval(s.timer); } catch (err) { /* ignoré */ }
            s.timer = null;
        }
        if (s.ticker) {
            try { clearInterval(s.ticker); } catch (err) { /* ignoré */ }
            s.ticker = null;
        }
    }

    /** Arrêt complet de la session (minuteurs + QR + jeton oublié). */
    function stopSession(node) {
        const s = session(node);
        stopTimers(node);
        hideQr(node);
        s.token = "";
        s.link = "";
        s.deadline = 0;
        s.localNote = "";
    }

    function tickCountdown(node) {
        const s = session(node);
        const ui = uiOf(node);
        if (!ui || !s.token) return;
        const remaining = (s.deadline - Date.now()) / 1000;
        ui.countdown.textContent = remaining > 0
            ? t("pc.expiresIn", { time: formatTime(remaining) })
            : t("pc.expiredShort");
    }

    function startTimers(node) {
        stopTimers(node);
        const s = session(node);
        if (typeof setInterval !== "function") return;
        s.timer = setInterval(() => { pollTick(node); }, POLL_MS);
        if (s.timer && typeof s.timer.unref === "function") s.timer.unref();
        s.ticker = setInterval(() => { tickCountdown(node); }, TICK_MS);
        if (s.ticker && typeof s.ticker.unref === "function") s.ticker.unref();
    }

    /** Applique les réglages de résolution choisis sur le téléphone. */
    function applySettings(node, settings) {
        if (!settings || typeof settings !== "object") return;
        if (settings.model_type !== undefined) {
            pushToWidget(node, "model_type", String(settings.model_type));
        }
        if (settings.use_hd !== undefined) {
            pushToWidget(node, "use_hd", !!settings.use_hd);
        }
        if (settings.megapixels !== undefined) {
            const megapixels = parseFloat(settings.megapixels);
            if (Number.isFinite(megapixels)) pushToWidget(node, "megapixels", megapixels);
        }
        if (settings.multiple_of !== undefined) {
            const multiple = parseInt(settings.multiple_of, 10);
            if (Number.isFinite(multiple)) pushToWidget(node, "multiple_of", multiple);
        }
        if (settings.aspect_ratio !== undefined) {
            pushToWidget(node, "aspect_ratio", String(settings.aspect_ratio));
        }
        if (settings.orientation !== undefined) {
            pushToWidget(node, "orientation", !!settings.orientation);
        }
        syncDomFromWidgets(node);
        scheduleTargetRefresh(node);
    }

    /** Le dessin est arrivé : widgets natifs, aperçu, QR retiré. */
    function applyDone(node, data) {
        const s = session(node);
        const name = String((data && data.name) || "").trim();
        stopSession(node);
        if (NAME_RX.test(name)) {
            const fileWidget = widgetOf(node, "image_file");
            if (fileWidget) {
                fileWidget.value = name;
                if (typeof fileWidget.callback === "function") fileWidget.callback(name);
            }
            s.name = name;
        }
        const revisionWidget = widgetOf(node, "revision");
        if (revisionWidget) {
            const next = (parseInt(revisionWidget.value, 10) || 0) + 1;
            revisionWidget.value = next;
            if (typeof revisionWidget.callback === "function") revisionWidget.callback(next);
        }
        if (data && data.settings) applySettings(node, data.settings);
        markDirty(node);
        refreshPreview(node);
        const width = Number(data && data.width) || (s.target ? s.target.width : 0);
        const height = Number(data && data.height) || (s.target ? s.target.height : 0);
        setStatus(node, t("pc.saved", { width: width, height: height }));
    }

    function finishExpired(node, message) {
        stopSession(node);
        setStatus(node, message || t("pc.expired"));
    }

    /** Un tour de polling : l'état de la session décide de la suite. */
    async function pollTick(node) {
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
            finishExpired(node, t("pc.sessionGone"));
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
        if (state === "done") {
            applyDone(node, data);
            return;
        }
        if (state === "expired") {
            finishExpired(node, t("pc.expired"));
            return;
        }
        if (data && data.remaining !== undefined) {
            s.deadline = Date.now() + (Number(data.remaining) || 0) * 1000;
        }
    }

    /** Jette la session courante (re-clic, bouton Annuler, retrait de la node). */
    async function deleteSession(node) {
        const token = session(node).token;
        stopSession(node);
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
    async function startSession(node) {
        const s = session(node);
        if (s.loading) return false;
        s.loading = true;
        setStatus(node, t("pc.sessionStarting"));
        try {
            // Re-clic : l'ancien jeton est JETÉ avant d'en ouvrir un nouveau.
            if (s.token) await deleteSession(node);
            const response = await fetch("/aih/draw-session", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({
                    name: String(widgetValue(node, "image_file", "")).trim(),
                    mode: String(widgetValue(node, "resize_mode", "letterbox")),
                    settings: currentSettings(node),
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
            drawRelayBase = relayBase;
            s.localNote = relayBase ? ""
                : (registered ? "pc.localLinkNoRelay" : "pc.localLinkRefused");
            s.token = token;
            s.link = drawUrl(token);
            s.deadline = Date.now() + ttl * 1000;
            showQr(node, token, ttl);
            setStatus(node, t("pc.sessionReady", { code: token.slice(0, 8) }));
            startTimers(node);
            return true;
        } catch (err) {
            stopSession(node);
            setStatus(node, t("pc.sessionError", { message: (err && err.message) || err }));
            return false;
        } finally {
            s.loading = false;
        }
    }

    /** Copie le lien de dessin dans le presse-papiers. */
    async function copyLink(node) {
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
        session(node).name = "";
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
        select.setAttribute("data-aih-pc", dataAttr);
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
        ui.drawButton.textContent = t("pc.drawOnPhone");
        ui.resetButton.textContent = t("ic.reset");
        ui.hdLabelText.textContent = t("ic.hd");
        ui.megapixelsInput.title = t("ic.megapixels");
        ui.megapixelsInput.setAttribute("aria-label", t("ic.megapixels"));
        ui.multipleSelect.title = t("ic.multiple");
        ui.multipleSelect.setAttribute("aria-label", t("ic.multiple"));
        ui.resizeModeSelect.title = t("ic.resizeMode");
        ui.resizeModeSelect.setAttribute("aria-label", t("ic.resizeMode"));
        ui.copyButton.textContent = t("pc.copyLink");
        ui.cancelButton.textContent = t("pc.cancelSession");
        applyResizeModeLabels(node);
        updateOrientationLabel(node);
        // Message sous le QR (lien direct sur le pack) : retraduit au changement
        // de langue, comme le reste des libellés.
        if (ui.relayNote) {
            const note = session(node).localNote;
            ui.relayNote.textContent = note ? t(note) : "";
            ui.relayNote.style.display = note ? "block" : "none";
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

    function smallButton(dataAttr, label, primary) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("data-aih-pc", dataAttr);
        button.textContent = label;
        Object.assign(button.style, {
            flex: "0 0 auto", fontSize: "11px", padding: "2px 8px",
            backgroundColor: primary ? "#333" : "#2c2c2c",
            color: primary ? "#fff" : "#ccc",
            border: "1px solid " + (primary ? "#555" : "#444"),
            borderRadius: "3px", cursor: "pointer", pointerEvents: "auto",
        });
        return button;
    }

    function buildDom(node) {
        if (uiOf(node)) return uiOf(node);

        const container = document.createElement("div");
        container.setAttribute("data-aih-pc", "root");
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

        const modelSelect = buildSelect(optionValues(node, "model_type", ["SDXL"]), "model");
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
        hdCheckbox.setAttribute("data-aih-pc", "hd");
        const hdLabelText = document.createElement("span");
        hdLabel.appendChild(hdCheckbox);
        hdLabel.appendChild(hdLabelText);

        const megapixelsInput = document.createElement("input");
        megapixelsInput.type = "number";
        megapixelsInput.step = "0.01";
        megapixelsInput.min = "0.25";
        // Plafond ALIGNÉ sur le widget FLOAT du backend (64 MP).
        megapixelsInput.max = "64";
        megapixelsInput.setAttribute("data-aih-pc", "megapixels");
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

        const orientationButton = smallButton("orientation", "");
        Object.assign(orientationButton.style, {
            flexShrink: "0", flex: "0 0 auto", fontSize: "11px", padding: "2px 6px",
            backgroundColor: "#333", color: "#fff", border: "1px solid #555",
            borderRadius: "3px", cursor: "pointer", pointerEvents: "auto",
        });

        const resizeModeSelect = buildSelect(RESIZE_MODES, "resize-mode");
        Object.assign(resizeModeSelect.style, {
            width: "92px", fontSize: "11px", padding: "1px 2px", pointerEvents: "auto",
        });

        row2.appendChild(aspectSelect);
        row2.appendChild(orientationButton);
        row2.appendChild(resizeModeSelect);

        // ── Ligne 3 : « Dessiner sur le téléphone » + reset + état ──
        const row3 = document.createElement("div");
        Object.assign(row3.style, { display: "flex", gap: "4px", alignItems: "center", flex: "0 0 auto" });

        const drawButton = smallButton("draw", "", true);
        const resetButton = smallButton("reset", "", false);

        const status = document.createElement("div");
        status.setAttribute("data-aih-pc", "status");
        Object.assign(status.style, {
            flex: "1 1 auto", minWidth: "0", fontSize: "10px", color: "#888",
            lineHeight: "1.2", whiteSpace: "normal", overflowWrap: "anywhere",
        });

        row3.appendChild(drawButton);
        row3.appendChild(resetButton);
        row3.appendChild(status);

        // ── Bloc session : QR code + code court + compte à rebours + lien ──
        // (MASQUÉ tant qu'aucune session n'est ouverte.)
        const qrBox = document.createElement("div");
        qrBox.setAttribute("data-aih-pc", "qr-box");
        Object.assign(qrBox.style, {
            display: "none", flex: "0 0 auto", alignItems: "center", gap: "6px",
            flexWrap: "wrap",
            backgroundColor: "rgba(255, 255, 255, 0.06)", borderRadius: "4px",
            padding: "4px", boxSizing: "border-box", pointerEvents: "none",
        });

        const qrContainer = document.createElement("div");
        qrContainer.setAttribute("data-aih-pc", "qr");
        Object.assign(qrContainer.style, {
            flex: "0 0 auto", lineHeight: "0", pointerEvents: "none",
        });

        const qrInfo = document.createElement("div");
        Object.assign(qrInfo.style, {
            flex: "1 1 auto", minWidth: "0", display: "flex", flexDirection: "column", gap: "2px",
        });

        const code = document.createElement("div");
        code.setAttribute("data-aih-pc", "code");
        Object.assign(code.style, { fontSize: "11px", color: "#ddd", fontWeight: "600" });

        const countdown = document.createElement("div");
        countdown.setAttribute("data-aih-pc", "countdown");
        Object.assign(countdown.style, { fontSize: "10px", color: "#9cf" });

        const link = document.createElement("div");
        link.setAttribute("data-aih-pc", "link");
        Object.assign(link.style, {
            fontSize: "9px", color: "#888", whiteSpace: "nowrap",
            overflow: "hidden", textOverflow: "ellipsis",
        });

        // Message SOUS le QR : dit pourquoi le lien pointe sur le pack quand
        // le relais AI-Helper ne peut pas servir la page (aucun message
        // silencieux : un QR inutilisable serait sinon indétectable).
        const relayNote = document.createElement("div");
        relayNote.setAttribute("data-aih-pc", "relay-note");
        Object.assign(relayNote.style, {
            flex: "1 1 100%", fontSize: "10px", color: "#ffbe6b", lineHeight: "1.3",
            whiteSpace: "normal", overflowWrap: "anywhere", display: "none",
        });

        const qrButtons = document.createElement("div");
        Object.assign(qrButtons.style, { display: "flex", gap: "4px", flexWrap: "wrap" });
        const copyButton = smallButton("copy", "", false);
        const cancelButton = smallButton("cancel", "", false);
        qrButtons.appendChild(copyButton);
        qrButtons.appendChild(cancelButton);

        qrInfo.appendChild(code);
        qrInfo.appendChild(countdown);
        qrInfo.appendChild(link);
        qrInfo.appendChild(qrButtons);

        qrBox.appendChild(qrContainer);
        qrBox.appendChild(qrInfo);
        qrBox.appendChild(relayNote);

        // ── Aperçu : en BAS de la node, dans la part d'espace libre restante ──
        const previewBox = document.createElement("div");
        Object.assign(previewBox.style, {
            position: "relative", width: "100%", flex: "1 1 auto", minHeight: "40px",
            backgroundColor: "rgba(0, 0, 0, 0.2)", borderRadius: "4px",
            display: "flex", alignItems: "center", justifyContent: "center",
            overflow: "hidden", pointerEvents: "none",
        });

        const img = document.createElement("img");
        img.setAttribute("data-aih-pc", "preview");
        img.alt = "";
        Object.assign(img.style, {
            width: "100%", height: "100%", objectFit: "contain", display: "none",
            pointerEvents: "none",
        });

        const placeholder = document.createElement("div");
        placeholder.setAttribute("data-aih-pc", "placeholder");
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
            resizeModeSelect, drawButton, resetButton, status,
            qrBox, qrContainer, code, countdown, link, relayNote, copyButton, cancelButton,
            img, placeholder,
        };
        node._aihPhoneCanvasUi = ui;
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
                        node._aihPcBuilt = node._aihPcBuilt || false;
                        if (node._aihPcBuilt || widgetOf(node, DOM_WIDGET_NAME)) return result;
                        if (!widgetOf(node, "image_file") || !widgetOf(node, "revision")) {
                            console.warn("[AIH.PhoneCanvas] widgets natifs absents — UI custom désactivée.");
                            return result;
                        }
                        node._aihPcBuilt = true;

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
                            // ⚠️ AUCUN ``computeSize`` ici (même piège que la node
                            // canvas : un computeSize qui relit node.size fait
                            // grandir la node à chaque frame).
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
                        ui.drawButton.addEventListener("click", () => { startSession(node); });
                        ui.resetButton.addEventListener("click", () => { resetImage(node); });
                        ui.copyButton.addEventListener("click", () => { copyLink(node); });
                        ui.cancelButton.addEventListener("click", async () => {
                            await deleteSession(node);
                            setStatus(node, t("pc.sessionCancelled"));
                        });

                        // 6. Aperçu : une image absente est DITE, jamais muette.
                        ui.img.addEventListener("error", () => {
                            ui.img.style.display = "none";
                            ui.placeholder.style.display = "block";
                            ui.placeholder.textContent = t("ic.missing");
                            setStatus(node, t("ic.missing"));
                        });

                        // 7. Taille : AUCUN pilotage JS de la hauteur (cf. canvas).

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

                        // 11. Taille minimale compacte (3 lignes + bloc QR + aperçu).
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

# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""phone_draw_page.py — la PAGE DE DESSIN du téléphone (AIHImageCanvas).

Servie par ``GET /aih/draw/{token}`` (same-origin, aucun fichier statique du
pack : le HTML est construit ICI, jeton par jeton). Elle n'a AUCUNE
dépendance : pas de framework, pas de CDN, pas de requête sortante
(``connect-src 'self'``).

Contenu de la page :

  * ``<canvas>`` tactile à la résolution CIBLE (pointer events +
    ``setPointerCapture``), pinceau ;
  * **résolution** : les MÊMES réglages que la node (``model_type``,
    ``use_hd``, ``megapixels``, ``multiple_of``, ``aspect_ratio`` 5 ratios,
    ``orientation``). Les listes d'options sont INJECTÉES par le serveur depuis
    ``node_image.resolution_input_specs()`` / ``ratio_options()`` (source
    unique — aucune valeur recopiée) ; un changement de réglage redemande la
    cible à ``GET /aih/node-image/size`` (ou, derrière le relais AI-Helper,
    ``GET /api/comfy/draw/<jeton>/node-image/size`` : le jeton reste dans le
    chemin) puis redimensionne le canvas ;
  * **import d'une image** du téléphone, dessinée dans le canvas (adaptée) ;
  * **gomme**, **couleur du trait** (+ palette), **épaisseur du trait**,
    **couleur du fond** (ou fond TRANSPARENT, défaut) ;
  * annuler / rétablir / effacer tout, envoi (multipart), états et TTL écoulé.

Fond par défaut : TRANSPARENT — l'alpha du PNG envoyé devient le ``MASK`` de
la node (``1 - alpha``). Choisir une couleur de fond la peint.

Sécurité : ``Cache-Control: no-store``, ``X-Robots-Tag: noindex``,
``Referrer-Policy: no-referrer``, ``X-Content-Type-Options: nosniff`` et CSP
stricte (:data:`PAGE_CSP`, inspirée de ``minipaint_routes.MINIPAINT_CSP``).
Aucune authentification applicative (contrat ``tests/test_no_password.py``) :
le jeton à usage unique EST la seule clé, et l'accès réseau reste borné par le
reverse-proxy devant ComfyUI.
"""

import html
import json

from aih import node_image

#: En-tête ``Content-Security-Policy`` de la page de dessin (et de ses pages
#: d'erreur — jamais de réponse HTML hors CSP).
#:
#: ``default-src 'none'`` : RIEN n'est autorisé par défaut. Sont ouvertes
#: uniquement les quatre portes réellement utilisées par la page : les images
#: importées (``data:``/``blob:``), la feuille de style et le script INLINE
#: (imposés par une page autonome), et le réseau SAME-ORIGIN (``connect-src
#: 'self'`` : ``/aih/node-image/size`` et l'envoi du PNG). ``base-uri`` et
#: ``form-action`` sont verrouillés en plus (ils ne retombent pas sur
#: ``default-src``).
PAGE_CSP = (
    "default-src 'none'; "
    "img-src data: blob:; "
    "style-src 'unsafe-inline'; "
    "script-src 'unsafe-inline'; "
    "connect-src 'self'; "
    "base-uri 'none'; "
    "form-action 'none'"
)

#: Langues servies par la page (``?l=fr`` / ``?l=en``, défaut FR).
LANGS = ("fr", "en")

#: Textes de la page, à parité STRICTE FR/EN (aucun emoji) — verrouillé par
#: ``tests/test_phone_draw.py``. Les clés sont STABLES : la page les résout
#: par ``t(clé, {paramètres})``.
STRINGS = {
    "fr": {
        "page.title": "Dessin AIH",
        "page.heading": "Dessinez, puis envoyez",
        "page.hint": "Dessinez avec le doigt sur la zone blanche.",
        "page.hintPan": "Pincez pour zoomer, glissez pour déplacer le dessin.",
        "page.canvasLabel": "Zone de dessin",
        "page.modeLabel": "Mode : {mode}",
        "page.modeDraw": "Dessin",
        "page.modePan": "Déplacer/Zoom",
        "page.zoomLabel": "Zoom ×{zoom}",
        "page.fit": "Recentrer",
        "page.resizeMode": "Mode de conversion",
        "page.resolution": "Résolution",
        "page.model": "Modèle",
        "page.hd": "Version HD",
        "page.megapixels": "Budget en mégapixels",
        "page.multiple": "Multiple d'arrondi",
        "page.aspect": "Ratio",
        "page.landscape": "Paysage",
        "page.size": "Cible : {width}×{height}",
        "page.resized": "Résolution changée : {width}×{height}. Le dessin a été ajusté et l'historique vidé.",
        "page.sizeError": "Résolution indisponible : {message}",
        "page.tools": "Outils",
        "page.pen": "Pinceau",
        "page.eraser": "Gomme",
        "page.strokeColor": "Couleur du trait",
        "page.palette": "Palette de couleurs",
        "page.strokeWidth": "Épaisseur du trait",
        "page.background": "Couleur du fond",
        "page.backgroundTransparent": "Fond transparent",
        "page.undo": "Annuler",
        "page.redo": "Rétablir",
        "page.clear": "Effacer tout",
        "page.import": "Importer une image",
        "page.imported": "Image importée dans le canvas.",
        "page.importError": "Import impossible : {message}",
        "page.send": "Envoyer",
        "page.sending": "Envoi en cours…",
        "page.sent": "Dessin envoyé ({width}×{height}). Vous pouvez fermer cette page.",
        "page.sendError": "Envoi impossible : {message}",
        "page.retry": "Réessayer",
        "page.expired": "Délai écoulé : le téléphone ne s'est pas connecté à temps. Relancez le QR code dans ComfyUI.",
        "page.used": "Ce lien a déjà été utilisé. Relancez le QR code dans ComfyUI.",
        "page.countdown": "Connexion possible encore {time}",
        "page.expiredShort": "Connexion impossible",
        "page.invalidTitle": "Lien invalide",
        "page.invalid": "Ce lien de dessin n'existe pas (ou plus). Relancez « Dessiner sur le téléphone » dans ComfyUI.",
        "page.expiredTitle": "Lien expiré",
        "page.expiredBody": "Ce lien de dessin a expiré. Relancez « Dessiner sur le téléphone » dans ComfyUI.",
        "page.usedTitle": "Lien déjà utilisé",
        "page.usedBody": "Ce lien de dessin a déjà servi. Relancez « Dessiner sur le téléphone » dans ComfyUI.",
    },
    "en": {
        "page.title": "AIH drawing",
        "page.heading": "Draw, then send",
        "page.hint": "Draw with your finger on the white area.",
        "page.hintPan": "Pinch to zoom, drag to pan the drawing.",
        "page.canvasLabel": "Drawing area",
        "page.modeLabel": "Mode: {mode}",
        "page.modeDraw": "Draw",
        "page.modePan": "Pan/Zoom",
        "page.zoomLabel": "Zoom ×{zoom}",
        "page.fit": "Recenter",
        "page.resizeMode": "Conversion mode",
        "page.resolution": "Resolution",
        "page.model": "Model",
        "page.hd": "HD version",
        "page.megapixels": "Megapixel budget",
        "page.multiple": "Rounding multiple",
        "page.aspect": "Ratio",
        "page.landscape": "Landscape",
        "page.size": "Target: {width}×{height}",
        "page.resized": "Resolution changed: {width}×{height}. The drawing was adjusted and the history cleared.",
        "page.sizeError": "Resolution unavailable: {message}",
        "page.tools": "Tools",
        "page.pen": "Brush",
        "page.eraser": "Eraser",
        "page.strokeColor": "Stroke colour",
        "page.palette": "Colour palette",
        "page.strokeWidth": "Stroke width",
        "page.background": "Background colour",
        "page.backgroundTransparent": "Transparent background",
        "page.undo": "Undo",
        "page.redo": "Redo",
        "page.clear": "Clear all",
        "page.import": "Import an image",
        "page.imported": "Image imported into the canvas.",
        "page.importError": "Import failed: {message}",
        "page.send": "Send",
        "page.sending": "Sending…",
        "page.sent": "Drawing sent ({width}×{height}). You can close this page.",
        "page.sendError": "Send failed: {message}",
        "page.retry": "Retry",
        "page.expired": "Time is up: the phone did not connect in time. Scan the QR code again in ComfyUI.",
        "page.used": "This link was already used. Scan the QR code again in ComfyUI.",
        "page.countdown": "Connection possible for {time}",
        "page.expiredShort": "Connection closed",
        "page.invalidTitle": "Invalid link",
        "page.invalid": "This drawing link does not exist (any more). Click \"Draw on phone\" again in ComfyUI.",
        "page.expiredTitle": "Link expired",
        "page.expiredBody": "This drawing link expired. Click \"Draw on phone\" again in ComfyUI.",
        "page.usedTitle": "Link already used",
        "page.usedBody": "This drawing link was already used. Click \"Draw on phone\" again in ComfyUI.",
    },
}

#: Libellés AFFICHÉS des modes de conversion (mêmes mots que la node :
#: ``ic.convertLetterbox`` / ``ic.convertCrop`` / ``ic.convertScale``, sans
#: parenthèses). La VALEUR transmise reste celle du widget ``resize_mode``.
RESIZE_MODE_LABELS = {
    "letterbox": "Letterbox",
    "crop": "Crop",
    "scale": "Scale",
}

#: Palette de couleurs proposée (couleurs FIXES, sans dépendance au thème).
PALETTE = (
    "#111111", "#ffffff", "#e53935", "#fb8c00", "#fdd835",
    "#43a047", "#00acc1", "#1e88e5", "#8e24aa", "#6d4c41",
)

#: Bornes de l'épaisseur du trait (slider, en pixels CSS).
STROKE_MIN = 1
STROKE_MAX = 64
STROKE_DEFAULT = 8


# ── Langue & en-têtes ──────────────────────────────────────────────────

def normalize_lang(raw):
    """Langue de la page : ``"en"`` seulement si demandé, sinon ``"fr"``."""
    text = str(raw or "").strip().lower()
    if text.startswith("en"):
        return "en"
    return "fr"


def page_headers():
    """En-têtes de TOUTE réponse HTML du groupe (page ET pages d'erreur)."""
    return {
        "Content-Security-Policy": PAGE_CSP,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
    }


def strings(lang):
    """Dictionnaire de libellés de ``lang`` (copie superficielle)."""
    return dict(STRINGS[normalize_lang(lang)])


# ── Formulaire de résolution (SOURCE UNIQUE = node_image) ──────────────

def resolution_form(session):
    """Valeurs + listes d'options des 6 réglages de résolution.

    Les listes d'options viennent de ``node_image.resolution_input_specs()`` et
    ``node_image.ratio_options()`` — AUCUNE valeur recopiée ici (un test le
    vérifie en comparant aux listes de la node). Les valeurs courantes sont
    celles de la session, normalisées par ``node_image.parse_resolution_params``
    (mêmes coercitions et mêmes défauts que la node).

    Returns:
        dict: ``{nom: {...}}`` — ``options`` (listes de chaînes) et ``value``.
    """
    specs = node_image.resolution_input_specs()
    values = node_image.parse_resolution_params(session.get("settings") or {})

    def _options(name):
        raw = specs[name][0]
        if isinstance(raw, (list, tuple)):
            return [str(item) for item in raw]
        return []

    def _meta(name):
        return dict(specs[name][1])

    megapixels_meta = _meta("megapixels")
    return {
        "model_type": {"options": _options("model_type"), "value": values["model_type"]},
        "use_hd": {"options": [], "value": bool(values["use_hd"])},
        "megapixels": {
            "options": [],
            "value": float(values["megapixels"]),
            "min": megapixels_meta.get("min", 0.25),
            "max": megapixels_meta.get("max", 64.0),
            "step": megapixels_meta.get("step", 0.01),
        },
        "multiple_of": {
            "options": _options("multiple_of"),
            "value": int(values["multiple_of"]),
        },
        "aspect_ratio": {
            "options": [str(item) for item in node_image.ratio_options()],
            "value": values["aspect_ratio"],
        },
        "orientation": {"options": [], "value": bool(values["orientation"])},
        # Mode de CONVERSION de la node (widget ``resize_mode``) : valeurs et
        # défaut viennent de ``node_image.RESIZE_MODES`` (source unique).
        "resize_mode": {
            "options": [str(item) for item in node_image.RESIZE_MODES],
            "value": node_image.parse_resize_mode(session.get("mode")),
        },
    }


# ── Rendu HTML ─────────────────────────────────────────────────────────

_STYLE = """
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#111;color:#eee;
font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
body{padding:8px 8px 24px;max-width:900px;margin:0 auto}
h1{font-size:16px;margin:4px 0 8px}
p.hint{font-size:12px;color:#aaa;margin:0 0 8px}
fieldset{border:1px solid #333;border-radius:6px;margin:0 0 8px;padding:6px 8px}
fieldset.collapsed{display:none}
legend{font-size:11px;color:#9cf;padding:0 4px}
.row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.row+.row{margin-top:6px}
label{font-size:12px;color:#ccc;display:inline-flex;align-items:center;gap:4px}
select,input[type=number]{font-size:13px;padding:3px 4px;background:#1d1d1d;color:#eee;
border:1px solid #444;border-radius:4px}
input[type=number]{width:74px}
button{font-size:13px;padding:6px 10px;background:#262626;color:#eee;border:1px solid #444;
border-radius:6px;cursor:pointer}
button:disabled{opacity:.45;cursor:default}
button.active{background:#1e88e5;border-color:#64b5f6;color:#fff}
input[type=color]{width:38px;height:28px;padding:0;border:1px solid #444;border-radius:4px;
background:#1d1d1d}
input[type=range]{width:120px}
.palette{display:flex;flex-wrap:wrap;gap:4px}
.swatch{width:24px;height:24px;border-radius:4px;border:1px solid #555;padding:0;cursor:pointer}
/* Zone de dessin : la SURFACE AFFICHÉE est toujours une feuille CLAIRE, pour
que la zone de dessin existe visiblement à l'écran. Seul le calque exporté
reste transparent (l'alpha du PNG = le MASK de la node) : la couleur de fond
CSS n'entre jamais dans l'image envoyée. */
.canvas-wrap{margin:0 0 8px;background:#ffffff;border:1px solid #444;
border-radius:6px;padding:4px;overflow:hidden}
canvas{display:block;width:100%;height:auto;background:#ffffff;
touch-action:none;cursor:crosshair}
#status{font-size:12px;margin:0 0 8px;min-height:16px;color:#bbb}
#status.ok{color:#8bc34a}
#status.error{color:#ff8a65}
#countdown{font-size:12px;color:#9cf;margin-bottom:8px}
.toolbar{gap:6px;margin:0 0 8px}
.toolbar button.active{background:#1e88e5;border-color:#64b5f6;color:#fff}
#zoom-label{font-size:12px;color:#9cf;margin-left:auto}
#import{display:none}
.button-import{font-size:13px;padding:6px 10px;background:#262626;color:#eee;border:1px solid #444;
border-radius:6px;cursor:pointer}
"""

_SCRIPT = r"""
(function () {
    "use strict";
    var D = window.AIH_DRAW || {};
    var I18N = D.strings || {};
    var TOKEN = String(D.token || "");
    var LANG = String(D.lang || "fr");

    // Préfixe du groupe de routes qui sert CETTE page (tout est relatif à
    // l'origine qui l'a servie) :
    //   * le pack la sert lui-même         → /aih/draw/<jeton>        → « /aih/ »
    //   * le relais AI-Helper la relaie    → /api/comfy/draw/<jeton>  → « /api/comfy/ »
    // L'envoi du PNG vise le CHEMIN DE LA PAGE (même route, méthode POST) :
    // la même page fonctionne donc à l'identique dans les deux cas.
    var PAGE_PATH = String((window.location && window.location.pathname) || "");
    var SERVED_BY_ROUTE = /draw\/[^\/]*$/.test(PAGE_PATH);
    var ROUTE_BASE = SERVED_BY_ROUTE ? PAGE_PATH.replace(/draw\/[^\/]*$/, "") : "/aih/";
    var UPLOAD_URL = SERVED_BY_ROUTE ? PAGE_PATH : "/aih/draw/" + encodeURIComponent(TOKEN);
    // Résolution cible : MÊME groupe de routes que la page. Derrière le relais
    // AI-Helper la sous-route PORTE LE JETON
    // (``/api/comfy/draw/<jeton>/node-image/size``) ; servie par le pack, elle
    // reste ``/aih/node-image/size``. Le jeton reste donc dans le chemin.
    var RELAY_ROUTE_BASE = /\/api\/comfy\/$/;
    var SIZE_URL = (SERVED_BY_ROUTE && RELAY_ROUTE_BASE.test(ROUTE_BASE))
        ? PAGE_PATH + "/node-image/size?"
        : ROUTE_BASE + "node-image/size?";

    function t(key, params) {
        var text = (I18N[key] === undefined || I18N[key] === null) ? String(key) : String(I18N[key]);
        if (params) {
            Object.keys(params).forEach(function (name) {
                text = text.split("{" + name + "}").join(String(params[name]));
            });
        }
        return text;
    }
    function byId(id) { return document.getElementById(id); }
    function num(value, fallback) {
        var n = Number(value);
        return isFinite(n) ? n : fallback;
    }

    var statusEl = byId("status");
    function setStatus(text, kind) {
        statusEl.textContent = String(text === undefined || text === null ? "" : text);
        statusEl.className = kind || "";
    }

    var HISTORY_MAX = 8;
    var view = byId("canvas");
    var layer = document.createElement("canvas");
    var ctx = layer.getContext("2d");
    var viewCtx = view.getContext("2d");

    var W = 0;
    var H = 0;
    var tool = "pen";
    var strokeColor = D.strokeColor || "#111111";
    var brushSize = num(D.brushSize, 8);
    var transparentBg = D.transparentBg !== false;
    var bgColor = D.bgColor || "#ffffff";
    var history = [];
    var future = [];
    var drawing = false;
    var lastPoint = null;
    var pixelScale = 1;
    var sending = false;
    var sent = false;
    var expired = false;
    var CONNECTED = String(D.state || "pending") !== "pending";
    var deadline = Date.now() + num(D.remaining, 0) * 1000;
    var resizeSeq = 0;
    var resizeTimer = null;

    // ── Vue : mode d'entrée (dessin / déplacement-zoom) ──────────────────
    // Le canvas reste À LA RÉSOLUTION CIBLE ; seul son AFFICHAGE est zoomé
    // (transform CSS). Le mode « Déplacer/Zoom » sert à pincer pour zoomer et
    // glisser pour se déplacer afin de dessiner plus finement une fois zoomé.
    var ZOOM_MIN = 1;
    var ZOOM_MAX = 8;
    var viewMode = "draw";
    var zoom = 1;
    var panX = 0;
    var panY = 0;
    var pointers = {};
    var pinch = null;
    var panning = null;

    // ── Rendu : le calque de dessin par-dessus le fond choisi ────────────
    function paint() {
        viewCtx.clearRect(0, 0, W, H);
        if (!transparentBg) {
            viewCtx.fillStyle = bgColor;
            viewCtx.fillRect(0, 0, W, H);
        }
        viewCtx.drawImage(layer, 0, 0);
    }

    function setTarget(width, height) {
        if (!(width > 0) || !(height > 0)) return;
        if (width === W && height === H) return;
        var previous = W > 0 ? layer : null;
        var next = document.createElement("canvas");
        next.width = width;
        next.height = height;
        var nextCtx = next.getContext("2d");
        if (previous) {
            var scale = Math.min(width / previous.width, height / previous.height);
            var dw = Math.max(1, Math.round(previous.width * scale));
            var dh = Math.max(1, Math.round(previous.height * scale));
            nextCtx.drawImage(
                previous,
                Math.round((width - dw) / 2),
                Math.round((height - dh) / 2),
                dw, dh
            );
        }
        var resized = W > 0 && (width !== W || height !== H);
        layer = next;
        ctx = nextCtx;
        W = width;
        H = height;
        view.width = width;
        view.height = height;
        viewCtx = view.getContext("2d");
        history = [];
        future = [];
        updateHistoryButtons();
        paint();
        var label = byId("size");
        if (label) label.textContent = t("page.size", { width: W, height: H });
        // Nouvelle cible = nouveau canvas : on repart d'une vue non zoomée.
        resetView();
        if (resized) setStatus(t("page.resized", { width: W, height: H }));
    }

    // ── Historique (annuler / rétablir) ─────────────────────────────────
    function snapshot() {
        var copy = document.createElement("canvas");
        copy.width = layer.width;
        copy.height = layer.height;
        copy.getContext("2d").drawImage(layer, 0, 0);
        return copy;
    }
    function pushHistory() {
        history.push(snapshot());
        if (history.length > HISTORY_MAX) history.shift();
        future = [];
        updateHistoryButtons();
    }
    function restore(snap) {
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(snap, 0, 0);
        paint();
    }
    function updateHistoryButtons() {
        byId("undo").disabled = history.length === 0;
        byId("redo").disabled = future.length === 0;
    }
    function undo() {
        if (!history.length) return;
        future.push(snapshot());
        restore(history.pop());
        updateHistoryButtons();
    }
    function redo() {
        if (!future.length) return;
        history.push(snapshot());
        restore(future.pop());
        updateHistoryButtons();
    }
    function clearAll() {
        if (expired || sent || sending) return;
        pushHistory();
        ctx.clearRect(0, 0, W, H);
        paint();
    }

    // ── Pinceau / gomme ─────────────────────────────────────────────────
    function applyStyle() {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(1, brushSize * pixelScale);
        if (tool === "eraser") {
            ctx.globalCompositeOperation = "destination-out";
            ctx.strokeStyle = "rgba(0,0,0,1)";
            ctx.fillStyle = "rgba(0,0,0,1)";
        } else {
            ctx.globalCompositeOperation = "source-over";
            ctx.strokeStyle = strokeColor;
            ctx.fillStyle = strokeColor;
        }
    }
    function pointOf(event) {
        var rect = view.getBoundingClientRect();
        var sx = rect.width > 0 ? view.width / rect.width : 1;
        var sy = rect.height > 0 ? view.height / rect.height : 1;
        pixelScale = sx;
        return {
            x: (event.clientX - rect.left) * sx,
            y: (event.clientY - rect.top) * sy
        };
    }
    function strokeTo(from, to) {
        applyStyle();
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
        paint();
    }
    function dotAt(point) {
        applyStyle();
        ctx.beginPath();
        ctx.arc(point.x, point.y, Math.max(0.5, brushSize * pixelScale / 2), 0, Math.PI * 2);
        ctx.fill();
        paint();
    }
    function canDraw() { return !expired && !sent && !sending; }

    function clampZoom(value) {
        return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
    }
    function clampPan() {
        var w = view.clientWidth || view.width || 1;
        var h = view.clientHeight || view.height || 1;
        panX = Math.min(0, Math.max(-(zoom - 1) * w, panX));
        panY = Math.min(0, Math.max(-(zoom - 1) * h, panY));
    }
    function applyView() {
        clampPan();
        view.style.transformOrigin = "0 0";
        view.style.transform = "translate(" + panX + "px," + panY + "px) scale(" + zoom + ")";
        var label = byId("zoom-label");
        if (label) label.textContent = t("page.zoomLabel", { zoom: zoom.toFixed(1) });
    }
    function resetView() {
        zoom = 1;
        panX = 0;
        panY = 0;
        applyView();
    }
    function setViewMode(next) {
        viewMode = next === "pan" ? "pan" : "draw";
        var button = byId("mode-toggle");
        button.setAttribute("aria-pressed", viewMode === "pan" ? "true" : "false");
        button.classList.toggle("active", viewMode === "pan");
        button.textContent = t("page.modeLabel", {
            mode: t(viewMode === "pan" ? "page.modePan" : "page.modeDraw")
        });
        byId("hint").textContent = t(viewMode === "pan" ? "page.hintPan" : "page.hint");
        drawing = false;
        lastPoint = null;
        pointers = {};
        pinch = null;
        panning = null;
    }
    function pointerCount() {
        return Object.keys(pointers).length;
    }
    function twoPointers() {
        var ids = Object.keys(pointers);
        if (ids.length < 2) return null;
        var a = pointers[ids[0]];
        var b = pointers[ids[1]];
        var dx = a.x - b.x;
        var dy = a.y - b.y;
        return {
            distance: Math.sqrt(dx * dx + dy * dy) || 1,
            midX: (a.x + b.x) / 2,
            midY: (a.y + b.y) / 2
        };
    }
    function applyPinch(pair) {
        if (!pinch) return;
        var next = clampZoom(pinch.zoom * (pair.distance / pinch.distance));
        var ratio = next / zoom;
        var rect = view.getBoundingClientRect();
        panX -= (pair.midX - rect.left) * (ratio - 1);
        panY -= (pair.midY - rect.top) * (ratio - 1);
        zoom = next;
        applyView();
    }

    view.addEventListener("pointerdown", function (event) {
        if (!canDraw()) return;
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.preventDefault();
        try { view.setPointerCapture(event.pointerId); } catch (err) { /* ignoré */ }
        pointers[event.pointerId] = { x: event.clientX, y: event.clientY };
        if (viewMode === "pan") {
            var pair = twoPointers();
            if (pair) {
                pinch = {
                    distance: pair.distance,
                    zoom: zoom
                };
                panning = null;
            } else {
                panning = { x: event.clientX, y: event.clientY, panX: panX, panY: panY };
                pinch = null;
            }
            return;
        }
        // Mode dessin : UN doigt (un second doigt est ignoré).
        if (pointerCount() > 1) return;
        drawing = true;
        pushHistory();
        lastPoint = pointOf(event);
        dotAt(lastPoint);
    });
    view.addEventListener("pointermove", function (event) {
        if (!pointers[event.pointerId]) return;
        pointers[event.pointerId] = { x: event.clientX, y: event.clientY };
        if (viewMode === "pan") {
            event.preventDefault();
            var pair = twoPointers();
            if (pair && pinch) {
                applyPinch(pair);
                return;
            }
            if (panning) {
                panX = panning.panX + (event.clientX - panning.x);
                panY = panning.panY + (event.clientY - panning.y);
                applyView();
            }
            return;
        }
        if (!drawing) return;
        event.preventDefault();
        var point = pointOf(event);
        strokeTo(lastPoint, point);
        lastPoint = point;
    });
    function endPointer(event) {
        var tracked = !!pointers[event.pointerId];
        delete pointers[event.pointerId];
        try { view.releasePointerCapture(event.pointerId); } catch (err) { /* ignoré */ }
        if (!tracked) return;
        if (viewMode === "pan") {
            if (pointerCount() < 2) pinch = null;
            if (pointerCount() === 0) panning = null;
            return;
        }
        if (!drawing) return;
        drawing = false;
        lastPoint = null;
    }
    view.addEventListener("pointerup", endPointer);
    view.addEventListener("pointercancel", endPointer);

    // ── Import d'une image du téléphone ─────────────────────────────────
    byId("import").addEventListener("change", function () {
        var input = byId("import");
        var file = input.files && input.files[0];
        if (!file) return;
        if (!canDraw()) { input.value = ""; return; }
        var url = URL.createObjectURL(file);
        var image = new Image();
        image.onload = function () {
            URL.revokeObjectURL(url);
            pushHistory();
            var scale = Math.min(W / image.width, H / image.height);
            var dw = Math.max(1, Math.round(image.width * scale));
            var dh = Math.max(1, Math.round(image.height * scale));
            ctx.globalCompositeOperation = "source-over";
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(
                image,
                Math.round((W - dw) / 2),
                Math.round((H - dh) / 2),
                dw, dh
            );
            paint();
            setStatus(t("page.imported"), "ok");
            input.value = "";
        };
        image.onerror = function () {
            URL.revokeObjectURL(url);
            input.value = "";
            setStatus(t("page.importError", { message: file.name }), "error");
        };
        image.src = url;
    });

    // ── Outils ──────────────────────────────────────────────────────────
    function selectTool(next) {
        tool = next === "eraser" ? "eraser" : "pen";
        byId("tool-pen").classList.toggle("active", tool === "pen");
        byId("tool-eraser").classList.toggle("active", tool === "eraser");
    }
    byId("tool-pen").addEventListener("click", function () { selectTool("pen"); });
    byId("tool-eraser").addEventListener("click", function () { selectTool("eraser"); });
    byId("undo").addEventListener("click", undo);
    byId("redo").addEventListener("click", redo);
    byId("clear").addEventListener("click", clearAll);

    var colorInput = byId("stroke-color");
    colorInput.value = strokeColor;
    colorInput.addEventListener("input", function () {
        strokeColor = colorInput.value;
        selectTool("pen");
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-palette]"), function (button) {
        button.style.backgroundColor = button.getAttribute("data-palette");
        button.addEventListener("click", function () {
            strokeColor = button.getAttribute("data-palette");
            colorInput.value = strokeColor;
            selectTool("pen");
        });
    });

    var brushInput = byId("stroke-width");
    brushInput.value = String(brushSize);
    byId("stroke-width-value").textContent = String(brushSize);
    brushInput.addEventListener("input", function () {
        brushSize = num(brushInput.value, brushSize);
        byId("stroke-width-value").textContent = String(brushSize);
    });

    var bgToggle = byId("bg-transparent");
    bgToggle.checked = transparentBg;
    bgToggle.addEventListener("change", function () {
        transparentBg = !!bgToggle.checked;
        byId("bg-color").disabled = transparentBg;
        paint();
    });
    var bgInput = byId("bg-color");
    bgInput.value = bgColor;
    bgInput.disabled = transparentBg;
    bgInput.addEventListener("input", function () {
        bgColor = bgInput.value;
        if (transparentBg) {
            transparentBg = false;
            bgToggle.checked = false;
        }
        paint();
    });

    // ── Panneaux pliables + mode d'entrée ──────────────────────────────
    function toggleSection(sectionId, button) {
        var section = byId(sectionId);
        if (!section) return;
        var collapsed = !section.classList.contains("collapsed");
        section.classList.toggle("collapsed", collapsed);
        button.setAttribute("aria-expanded", collapsed ? "false" : "true");
        button.classList.toggle("active", !collapsed);
    }
    function bindToggle(buttonId, sectionId) {
        var button = byId(buttonId);
        if (!button) return;
        button.setAttribute("aria-expanded", "true");
        button.addEventListener("click", function () {
            toggleSection(sectionId, button);
        });
    }
    bindToggle("toggle-resolution", "section-resolution");
    bindToggle("toggle-tools", "section-tools");
    byId("mode-toggle").addEventListener("click", function () {
        setViewMode(viewMode === "pan" ? "draw" : "pan");
    });
    byId("fit-view").addEventListener("click", function () {
        resetView();
    });

    // ── Résolution (source unique = le serveur) ─────────────────────────
    function control(id) { return byId(id); }
    function currentSettings() {
        return {
            model_type: control("model_type").value,
            use_hd: control("use_hd").checked ? "true" : "false",
            megapixels: String(control("megapixels").value),
            multiple_of: String(control("multiple_of").value),
            aspect_ratio: control("aspect_ratio").value,
            orientation: control("orientation").checked ? "true" : "false",
            resize_mode: control("resize_mode").value
        };
    }
    function updateResolutionUi() {
        var megapixelsMode = control("model_type").value === "Megapixels";
        byId("use-hd-label").style.display = megapixelsMode ? "none" : "inline-flex";
        byId("megapixels-label").style.display = megapixelsMode ? "inline-flex" : "none";
        byId("multiple-label").style.display = megapixelsMode ? "inline-flex" : "none";
        control("use_hd").disabled = megapixelsMode;
    }
    function applyResolution() {
        var seq = ++resizeSeq;
        var params = new URLSearchParams(currentSettings());
        return fetch(SIZE_URL + params.toString(), {
            method: "GET",
            credentials: "same-origin"
        }).then(function (response) {
            if (!response.ok) {
                return response.json().then(function (data) {
                    throw new Error((data && data.error) || ("HTTP " + response.status));
                }, function () {
                    throw new Error("HTTP " + response.status);
                });
            }
            return response.json();
        }).then(function (data) {
            if (seq !== resizeSeq) return;
            var width = num(data && data.width, 0);
            var height = num(data && data.height, 0);
            if (!(width > 0) || !(height > 0)) throw new Error("invalid target size");
            setTarget(width, height);
        }).catch(function (err) {
            if (seq !== resizeSeq) return;
            setStatus(t("page.sizeError", { message: (err && err.message) || err }), "error");
        });
    }
    function scheduleResolution() {
        updateResolutionUi();
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () {
            resizeTimer = null;
            applyResolution();
        }, 150);
    }
    ["model_type", "multiple_of", "aspect_ratio", "resize_mode"].forEach(function (id) {
        control(id).addEventListener("change", scheduleResolution);
    });
    ["use_hd", "orientation"].forEach(function (id) {
        control(id).addEventListener("change", scheduleResolution);
    });
    control("megapixels").addEventListener("input", scheduleResolution);
    control("megapixels").addEventListener("change", scheduleResolution);
    updateResolutionUi();

    // ── Compte à rebours (TTL de la session) ────────────────────────────
    function formatTime(seconds) {
        var total = Math.max(0, Math.round(seconds));
        var minutes = Math.floor(total / 60);
        var rest = total % 60;
        return String(minutes) + ":" + (rest < 10 ? "0" : "") + String(rest);
    }
    function setExpired(message) {
        if (expired) return;
        expired = true;
        drawing = false;
        byId("send").disabled = true;
        byId("retry").hidden = true;
        byId("countdown").textContent = t("page.expiredShort");
        setStatus(message || t("page.expired"), "error");
    }
    function tickCountdown() {
        // Session CONNECTÉE (page ouverte) : plus aucune limite de temps,
        // donc aucun compte à rebours.
        if (expired || CONNECTED) return;
        var remaining = (deadline - Date.now()) / 1000;
        if (remaining <= 0) {
            setExpired(t("page.expired"));
            return;
        }
        byId("countdown").textContent = t("page.countdown", { time: formatTime(remaining) });
    }
    if (CONNECTED) {
        // La ligne « Connexion possible encore … » n'a de sens que pendant la
        // fenêtre de connexion : une fois connecté, elle DISPARAÎT.
        byId("countdown").hidden = true;
        byId("countdown").textContent = "";
    } else {
        setInterval(tickCountdown, 1000);
        tickCountdown();
    }

    // ── Envoi du PNG ────────────────────────────────────────────────────
    function composeExport() {
        var out = document.createElement("canvas");
        out.width = W;
        out.height = H;
        var outCtx = out.getContext("2d");
        if (!transparentBg) {
            outCtx.fillStyle = bgColor;
            outCtx.fillRect(0, 0, W, H);
        }
        outCtx.drawImage(layer, 0, 0);
        return out;
    }
    function send() {
        if (expired) { setStatus(t("page.expired"), "error"); return; }
        if (sending || sent) return;
        sending = true;
        byId("send").disabled = true;
        byId("retry").hidden = true;
        setStatus(t("page.sending"));
        var finish = function (message, kind) {
            sending = false;
            setStatus(message, kind);
        };
        var exportCanvas = composeExport();
        exportCanvas.toBlob(function (blob) {
            if (!blob) {
                finish(t("page.sendError", { message: "image vide" }), "error");
                byId("retry").hidden = false;
                return;
            }
            var form = new FormData();
            form.append("data", blob, "drawing.png");
            var settings = currentSettings();
            Object.keys(settings).forEach(function (name) {
                form.append(name, settings[name]);
            });
            fetch(UPLOAD_URL, {
                method: "POST",
                body: form,
                credentials: "same-origin"
            }).then(function (response) {
                return response.json().then(function (data) {
                    return { ok: response.ok, status: response.status, data: data };
                }, function () {
                    return { ok: response.ok, status: response.status, data: {} };
                });
            }).then(function (result) {
                if (result.ok) {
                    sent = true;
                    byId("send").disabled = true;
                    byId("retry").hidden = true;
                    finish(t("page.sent", {
                        width: num(result.data && result.data.width, W),
                        height: num(result.data && result.data.height, H)
                    }), "ok");
                    return;
                }
                var message = (result.data && result.data.error) || ("HTTP " + result.status);
                if (result.status === 410) {
                    var used = result.data && result.data.state === "done";
                    setExpired(t(used ? "page.used" : "page.expired"));
                    return;
                }
                byId("send").disabled = false;
                byId("retry").hidden = false;
                finish(t("page.sendError", { message: message }), "error");
            }).catch(function (err) {
                byId("send").disabled = false;
                byId("retry").hidden = false;
                finish(t("page.sendError", { message: (err && err.message) || err }), "error");
            });
        }, "image/png");
    }
    byId("send").addEventListener("click", send);
    byId("retry").addEventListener("click", send);

    // ── Démarrage ───────────────────────────────────────────────────────
    document.documentElement.setAttribute("lang", LANG);
    selectTool("pen");
    setViewMode("draw");
    setTarget(num(D.width, 0), num(D.height, 0));
    applyView();
    updateHistoryButtons();
    if (!CONNECTED && !(num(D.remaining, 0) > 0)) {
        setExpired(t("page.expired"));
    }
})();
"""

_PAGE_TEMPLATE = """<!doctype html>
<html lang="__LANG__">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta name="robots" content="noindex, nofollow">
<title>__TITLE__</title>
<style>__STYLE__</style>
</head>
<body>
<h1>__HEADING__</h1>
<p class="hint" id="hint">__HINT__</p>
<div id="countdown"></div>
<div class="row toolbar">
<button type="button" id="mode-toggle" aria-pressed="false">__LABEL_MODE_TOGGLE__</button>
<button type="button" id="fit-view">__LABEL_FIT__</button>
<span id="zoom-label"></span>
<button type="button" id="toggle-resolution" aria-expanded="true">__LEGEND_RESOLUTION__</button>
<button type="button" id="toggle-tools" aria-expanded="true">__LEGEND_TOOLS__</button>
</div>
<div class="canvas-wrap">
<canvas id="canvas" aria-label="__LABEL_CANVAS__"></canvas>
</div>
<div id="status" role="status" aria-live="polite"></div>
<fieldset id="section-resolution">
<legend>__LEGEND_RESOLUTION__</legend>
<div class="row">
<label for="model_type">__LABEL_MODEL__</label>
<select id="model_type">__OPTIONS_MODEL__</select>
<label id="use-hd-label" for="use_hd">__LABEL_HD__<input type="checkbox" id="use_hd"__CHECKED_HD__></label>
<label id="megapixels-label" for="megapixels">__LABEL_MEGAPIXELS__<input type="number" id="megapixels" step="__MP_STEP__" min="__MP_MIN__" max="__MP_MAX__" value="__MP_VALUE__"></label>
<label id="multiple-label" for="multiple_of">__LABEL_MULTIPLE__<select id="multiple_of">__OPTIONS_MULTIPLE__</select></label>
</div>
<div class="row">
<label for="aspect_ratio">__LABEL_ASPECT__</label>
<select id="aspect_ratio">__OPTIONS_ASPECT__</select>
<label for="orientation">__LABEL_LANDSCAPE__<input type="checkbox" id="orientation"__CHECKED_LANDSCAPE__></label>
</div>
<div class="row">
<label for="resize_mode">__LABEL_RESIZE_MODE__</label>
<select id="resize_mode">__OPTIONS_RESIZE_MODE__</select>
</div>
<div class="row"><span id="size">__SIZE__</span></div>
</fieldset>
<fieldset id="section-tools">
<legend>__LEGEND_TOOLS__</legend>
<div class="row">
<button type="button" id="tool-pen" class="active">__LABEL_PEN__</button>
<button type="button" id="tool-eraser">__LABEL_ERASER__</button>
<label for="stroke-color">__LABEL_STROKE_COLOR__<input type="color" id="stroke-color" value="__STROKE_COLOR__"></label>
<label for="stroke-width">__LABEL_STROKE_WIDTH__<input type="range" id="stroke-width" min="__STROKE_MIN__" max="__STROKE_MAX__" step="1" value="__STROKE_DEFAULT__"><span id="stroke-width-value">__STROKE_DEFAULT__</span></label>
</div>
<div class="row">
<div class="palette" role="group" aria-label="__LABEL_PALETTE__">__PALETTE__</div>
</div>
<div class="row">
<label for="bg-transparent">__LABEL_BG_TRANSPARENT__<input type="checkbox" id="bg-transparent" checked></label>
<label for="bg-color">__LABEL_BG_COLOR__<input type="color" id="bg-color" value="__BG_COLOR__"></label>
</div>
<div class="row">
<button type="button" id="undo" disabled>__LABEL_UNDO__</button>
<button type="button" id="redo" disabled>__LABEL_REDO__</button>
<button type="button" id="clear">__LABEL_CLEAR__</button>
<label class="button-import" for="import">__LABEL_IMPORT__</label>
<input type="file" id="import" accept="image/*">
</div>
<div class="row">
<button type="button" id="send">__LABEL_SEND__</button>
<button type="button" id="retry" hidden>__LABEL_RETRY__</button>
</div>
</fieldset>
<script>window.AIH_DRAW = __DATA__;</script>
<script>__SCRIPT__</script>
</body>
</html>
"""

_MESSAGE_TEMPLATE = """<!doctype html>
<html lang="__LANG__">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>__TITLE__</title>
<style>
body{margin:0;padding:24px;background:#111;color:#eee;
font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1{font-size:18px}
p{font-size:14px;color:#ccc;line-height:1.5}
</style>
</head>
<body>
<h1>__TITLE__</h1>
<p>__MESSAGE__</p>
</body>
</html>
"""


def _esc(value):
    """Échappement pour un ATTRIBUT HTML (guillemets compris)."""
    return html.escape(str(value), quote=True)


def _text(value):
    """Échappement pour un NŒUD TEXTE (les apostrophes restent lisibles)."""
    return html.escape(str(value), quote=False)


def _json_for_script(data):
    """JSON sûr pour un ``<script>`` inline (aucun ``</script>`` possible)."""
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    for needle, replacement in (
        ("<", "\\u003c"),
        (">", "\\u003e"),
        ("&", "\\u0026"),
        ("\u2028", "\\u2028"),
        ("\u2029", "\\u2029"),
    ):
        text = text.replace(needle, replacement)
    return text


def _options_html(options, current):
    """``<option>`` HTML : la valeur courante est sélectionnée."""
    parts = []
    current = str(current)
    for option in options:
        value = str(option)
        selected = " selected" if value == current else ""
        parts.append(f'<option value="{_esc(value)}"{selected}>{_esc(value)}</option>')
    return "".join(parts)


def _options_labelled_html(options, labels, current):
    """``<option>`` dont le TEXTE affiché diffère de la valeur (``resize_mode``)."""
    parts = []
    current = str(current)
    for option in options:
        value = str(option)
        selected = " selected" if value == current else ""
        label = str(labels.get(value, value))
        parts.append(f'<option value="{_esc(value)}"{selected}>{_esc(label)}</option>')
    return "".join(parts)


def _palette_html():
    return "".join(
        '<button type="button" class="swatch" data-palette="%s" aria-label="%s"></button>'
        % (_esc(color), _esc(color))
        for color in PALETTE
    )


def page_data(session, lang="fr"):
    """Données injectées dans la page (JSON ``window.AIH_DRAW``).

    Contient le jeton, la cible courante, le temps restant et les libellés —
    AUCUNE option de résolution en dur : les listes sont rendues dans le HTML
    par :func:`resolution_form`.
    """
    lang = normalize_lang(lang)
    return {
        "token": session["token"],
        "lang": lang,
        # État de la session AU MOMENT où la page est rendue. La route la sert
        # en phase ``connected`` (page ouverte = connexion faite) : il n'y a
        # donc AUCUN compte à rebours. Le défaut ``pending`` couvre un rendu
        # direct (tests) : la fenêtre de connexion s'y applique.
        "state": str(session.get("state") or "pending"),
        "width": int(session["width"]),
        "height": int(session["height"]),
        "remaining": int(session.get("remaining") or 0),
        "mode": session.get("mode") or node_image.DEFAULT_RESIZE_MODE,
        "strings": strings(lang),
        "brushSize": STROKE_DEFAULT,
        "strokeColor": PALETTE[0],
        "transparentBg": True,
        "bgColor": "#ffffff",
    }


def render_draw_page(session, lang="fr"):
    """HTML complet de la page de dessin (jeton valide et en attente)."""
    lang = normalize_lang(lang)
    labels = strings(lang)
    form = resolution_form(session)
    replacements = {
        "__LANG__": lang,
        "__TITLE__": _text(labels["page.title"]),
        "__STYLE__": _STYLE,
        "__HEADING__": _text(labels["page.heading"]),
        "__HINT__": _text(labels["page.hint"]),
        "__LABEL_MODE_TOGGLE__": _text(
            labels["page.modeLabel"].replace("{mode}", labels["page.modeDraw"])
        ),
        "__LABEL_FIT__": _text(labels["page.fit"]),
        "__LEGEND_RESOLUTION__": _text(labels["page.resolution"]),
        "__LABEL_MODEL__": _text(labels["page.model"]),
        "__OPTIONS_MODEL__": _options_html(form["model_type"]["options"], form["model_type"]["value"]),
        "__LABEL_HD__": _text(labels["page.hd"]),
        "__CHECKED_HD__": " checked" if form["use_hd"]["value"] else "",
        "__LABEL_MEGAPIXELS__": _text(labels["page.megapixels"]),
        "__MP_STEP__": _esc(form["megapixels"]["step"]),
        "__MP_MIN__": _esc(form["megapixels"]["min"]),
        "__MP_MAX__": _esc(form["megapixels"]["max"]),
        "__MP_VALUE__": _esc(form["megapixels"]["value"]),
        "__LABEL_MULTIPLE__": _text(labels["page.multiple"]),
        "__OPTIONS_MULTIPLE__": _options_html(
            form["multiple_of"]["options"], form["multiple_of"]["value"]
        ),
        "__LABEL_ASPECT__": _text(labels["page.aspect"]),
        "__OPTIONS_ASPECT__": _options_html(
            form["aspect_ratio"]["options"], form["aspect_ratio"]["value"]
        ),
        "__LABEL_LANDSCAPE__": _text(labels["page.landscape"]),
        "__CHECKED_LANDSCAPE__": " checked" if form["orientation"]["value"] else "",
        "__LABEL_RESIZE_MODE__": _text(labels["page.resizeMode"]),
        "__OPTIONS_RESIZE_MODE__": _options_labelled_html(
            form["resize_mode"]["options"],
            RESIZE_MODE_LABELS,
            form["resize_mode"]["value"],
        ),
        "__SIZE__": _text(
            labels["page.size"].format(width=int(session["width"]), height=int(session["height"]))
        ),
        "__LEGEND_TOOLS__": _text(labels["page.tools"]),
        "__LABEL_PEN__": _text(labels["page.pen"]),
        "__LABEL_ERASER__": _text(labels["page.eraser"]),
        "__LABEL_STROKE_COLOR__": _text(labels["page.strokeColor"]),
        "__STROKE_COLOR__": _esc(PALETTE[0]),
        "__LABEL_STROKE_WIDTH__": _text(labels["page.strokeWidth"]),
        "__STROKE_MIN__": str(STROKE_MIN),
        "__STROKE_MAX__": str(STROKE_MAX),
        "__STROKE_DEFAULT__": str(STROKE_DEFAULT),
        "__LABEL_PALETTE__": _esc(labels["page.palette"]),
        "__PALETTE__": _palette_html(),
        "__LABEL_BG_TRANSPARENT__": _text(labels["page.backgroundTransparent"]),
        "__LABEL_BG_COLOR__": _text(labels["page.background"]),
        "__BG_COLOR__": "#ffffff",
        "__LABEL_UNDO__": _text(labels["page.undo"]),
        "__LABEL_REDO__": _text(labels["page.redo"]),
        "__LABEL_CLEAR__": _text(labels["page.clear"]),
        "__LABEL_IMPORT__": _text(labels["page.import"]),
        "__LABEL_SEND__": _text(labels["page.send"]),
        "__LABEL_RETRY__": _text(labels["page.retry"]),
        "__LABEL_CANVAS__": _esc(labels["page.canvasLabel"]),
        "__DATA__": _json_for_script(page_data(session, lang)),
        "__SCRIPT__": _SCRIPT,
    }
    page = _PAGE_TEMPLATE
    for needle, value in replacements.items():
        page = page.replace(needle, value)
    return page


def render_message_page(title, message, lang="fr"):
    """Page d'erreur (lien inconnu / expiré / déjà utilisé) — TOUJOURS sous CSP."""
    lang = normalize_lang(lang)
    page = _MESSAGE_TEMPLATE
    page = page.replace("__LANG__", lang)
    page = page.replace("__TITLE__", _text(title))
    page = page.replace("__MESSAGE__", _text(message))
    return page

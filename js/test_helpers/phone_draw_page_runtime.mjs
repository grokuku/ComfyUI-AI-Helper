// ─────────────────────────────────────────────────────────────────────────
// Harnais d'EXÉCUTION de la page de dessin du téléphone (panneau « Dessiner
// sur le téléphone » de la node AIHImageCanvas).
//
// La page (HTML + script inline) est construite par PYTHON
// (aih/phone_draw_page.py) : elle ne peut pas être rendue ici. Ce harnais
// reçoit donc les fichiers HTML déjà rendus et les EXÉCUTE dans jsdom :
//
//     node js/test_helpers/phone_draw_page_runtime.mjs <page.html> [<expiree.html>] [<connectee.html>]
//
// jsdom n'implémente pas le canvas 2D : un contexte SIMULÉ enregistre chaque
// opération (lineTo, stroke, fillRect, drawImage, toBlob…) et permet de
// vérifier le CÂBLAGE RÉEL des outils (pinceau, gomme, couleur du trait,
// épaisseur, couleur de fond, palette, import, annuler/rétablir/effacer,
// résolution, envoi). Appelé par tests/test_phone_draw.py.
//
// Code de sortie : 0 = PASS, 1 = FAIL, 2 = SKIP (jsdom absent).
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { loadJsdomOrSkip } from "./jsdom_loader.mjs";

const JSDOM = await loadJsdomOrSkip("phone_draw_page_runtime");
const [pagePath, expiredPath, connectedPath] = process.argv.slice(2);
if (!pagePath) {
    console.error("usage: node phone_draw_page_runtime.mjs <page.html> [<expiree.html>] [<connectee.html>]");
    process.exit(1);
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// Base de la PAGE : « /aih/draw/ » (page servie par le pack) ou
// « /api/comfy/draw/ » (page relayée par AI-Helper). Le harnais se paramètre
// par AIH_DRAW_PAGE_BASE : les deux modes exécutent le MÊME script, ce qui
// prouve que la page fonctionne à l'identique derrière le relais.
const PAGE_BASE = process.env.AIH_DRAW_PAGE_BASE || "http://localhost/aih/draw/";
// Préfixe (chemin) du groupe de routes qui sert la page : « /aih/ » quand le
// pack la sert, « /api/comfy/ » quand AI-Helper la relaie. Le script de la page
// vise des CHEMINS (même origine que la page), pas des URL absolues.
const ROUTE_BASE = new URL(PAGE_BASE).pathname.replace(/draw\/$/, "");
const UPLOAD_PATH = ROUTE_BASE + "draw/";
//: Vrai quand la page est servie par le RELAIS AI-Helper : la sous-route de
//: résolution porte alors le jeton (``/api/comfy/draw/<jeton>/node-image/size``).
const RELAY_ROUTE_BASE = /\/api\/comfy\/$/;
//: URL de résolution ATTENDUE de la page (recalculée dans ``boot()`` : elle
//: dépend du jeton lu dans la page pour la base relayée).
let SIZE_URL = ROUTE_BASE + "node-image/size";

/** URL absolue de la page (chemin de résolution compris). */
function pageUrlPath(html) {
    const match = html.match(/"token"\s*:\s*"([A-Za-z0-9_-]+)"/);
    const token = match ? match[1] : "0000000000000000000000";
    return new URL(PAGE_BASE + token).pathname;
}

/** URL de résolution ATTENDUE pour la page rendue :
 *   * pack     → ``/aih/node-image/size`` ;
 *   * relais   → ``/api/comfy/draw/<jeton>/node-image/size`` (jeton dans le chemin).
 */
function expectedSizeUrl(html) {
    if (RELAY_ROUTE_BASE.test(ROUTE_BASE)) return pageUrlPath(html) + "/node-image/size";
    return ROUTE_BASE + "node-image/size";
}

/** URL de la page : le script se câble sur ``location.pathname``.
 *
 * La page est SERVIE à ``/aih/draw/<jeton>`` (le pack) ou, derrière le relais
 * AI-Helper, à ``/api/comfy/draw/<jeton>`` : son envoi vise le CHEMIN DE LA PAGE
 * (même route, méthode POST) et la résolution cible ``{base}/node-image/size``
 * (pack) ou ``/api/comfy/draw/<jeton>/node-image/size`` (relais, jeton dans le
 * chemin) — voir :func:`expectedSizeUrl`.
 * Le harnais charge donc la page à son URL réelle (jeton lu dans ``AIH_DRAW``),
 * pour exercer exactement le câblage de production.
 */
function pageUrl(html) {
    const match = html.match(/"token"\s*:\s*"([A-Za-z0-9_-]+)"/);
    const token = match ? match[1] : "0000000000000000000000";
    return PAGE_BASE + token;
}

/** Charge une page rendue et exécute ses scripts inline (fetch simulé). */
function boot(htmlPath) {
    const html = readFileSync(htmlPath, "utf8");
    SIZE_URL = expectedSizeUrl(html);
    console.log("   page " + pageUrl(html) + " → résolution attendue " + SIZE_URL);
    const dom = new JSDOM(html, { runScripts: "outside-only", url: pageUrl(html) });
    const { window } = dom;
    const doc = window.document;
    const calls = [];
    const blobs = [];
    const drawCalls = [];

    // Journal GLOBAL et ordonné des opérations (tous canvas confondus : le
    // calque de dessin ET le canvas visible).
    const ops = [];

    function makeCtx(canvas) {
        const ctx = {
            canvas, ops: [],
            globalCompositeOperation: "source-over",
            fillStyle: "#000000", strokeStyle: "#000000", lineWidth: 1,
            lineCap: "butt", lineJoin: "miter", imageSmoothingQuality: "low",
            clearRect(...a) { this.ops.push({ op: "clearRect", args: a }); },
            fillRect(...a) {
                this.ops.push({ op: "fillRect", args: a, fillStyle: this.fillStyle });
            },
            drawImage(...a) { this.ops.push({ op: "drawImage", args: a }); },
            beginPath() { this.ops.push({ op: "beginPath" }); },
            moveTo(...a) { this.ops.push({ op: "moveTo", args: a }); },
            lineTo(...a) { this.ops.push({ op: "lineTo", args: a }); },
            stroke() {
                this.ops.push({
                    op: "stroke", lineWidth: this.lineWidth,
                    strokeStyle: this.strokeStyle, comp: this.globalCompositeOperation,
                });
            },
            arc(...a) { this.ops.push({ op: "arc", args: a }); },
            fill() {
                this.ops.push({
                    op: "fill", fillStyle: this.fillStyle,
                    comp: this.globalCompositeOperation,
                });
            },
        };
        // Chaque méthode enregistre aussi l'opération dans le journal global.
        for (const name of ["clearRect", "fillRect", "drawImage", "beginPath", "moveTo",
            "lineTo", "stroke", "arc", "fill"]) {
            const original = ctx[name];
            ctx[name] = function (...args) {
                original.apply(this, args);
                ops.push(this.ops[this.ops.length - 1]);
            };
        }
        return ctx;
    }

    window.HTMLCanvasElement.prototype.getContext = function () {
        if (!this.__ctx) this.__ctx = makeCtx(this);
        return this.__ctx;
    };
    window.HTMLCanvasElement.prototype.toBlob = function (cb) {
        const blob = new window.Blob(["fake-png"], { type: "image/png" });
        blobs.push({ canvas: this, blob });
        cb(blob);
    };
    window.HTMLCanvasElement.prototype.setPointerCapture = function () {};
    window.HTMLCanvasElement.prototype.releasePointerCapture = function () {};
    window.HTMLCanvasElement.prototype.getBoundingClientRect = function () {
        const w = Number(this.width) || 100;
        const h = Number(this.height) || 100;
        return { left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0 };
    };
    // Image simulée : « onload » immédiat (jsdom ne charge pas blob:).
    window.Image = class FakeImage {
        constructor() { this.width = 10; this.height = 10; }
        set src(value) { this._src = value; if (typeof this.onload === "function") this.onload(); }
        get src() { return this._src; }
    };
    window.fetch = async (url, init = {}) => {
        const method = (init.method || "GET").toUpperCase();
        calls.push({ url: String(url), method, body: init.body });
        if (String(url).startsWith(SIZE_URL)) {
            return { ok: true, status: 200, json: async () => ({ width: 120, height: 60 }) };
        }
        return {
            ok: true, status: 200,
            json: async () => ({
                name: "img_envoye.png", rev: 7, width: 120, height: 60, settings: {},
            }),
        };
    };
    window.URL.createObjectURL = () => "blob:fake";
    window.URL.revokeObjectURL = () => {};
    for (const script of Array.from(doc.querySelectorAll("script"))) {
        window.eval(script.textContent);
    }
    return { window, doc, calls, blobs, ops };
}

/** Événement pointeur (tactile) sur le canvas. */
function pointer(window, type, x, y, pointerId = 1) {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    event.clientX = x;
    event.clientY = y;
    event.pointerId = pointerId;
    event.pointerType = "touch";
    event.button = 0;
    return event;
}

const status = (doc) => doc.getElementById("status").textContent;
const strings = (window) => window.AIH_DRAW.strings;
const startsWithString = (text, template) => text.startsWith(template.split("{")[0]);

// ══ 1. Page valide : outils, résolution, import, envoi ═══════════════════
console.log("0. Page servie sous " + ROUTE_BASE + " (base " + PAGE_BASE + ")");
console.log("1. La page s'exécute et câble ses outils");
const page = boot(pagePath);
{
    const { window, doc, calls } = page;
    const canvas = doc.getElementById("canvas");
    assert.strictEqual(canvas.width, Number(window.AIH_DRAW.width), "canvas à la largeur cible");
    assert.strictEqual(canvas.height, Number(window.AIH_DRAW.height), "canvas à la hauteur cible");
    assert.ok(window.AIH_DRAW.token, "jeton injecté dans la page");

    // Rendu initial : fond TRANSPARENT (aucun fillRect), pas de dessin.
    const log = page.ops;
    assert.ok(!log.some((o) => o.op === "fillRect"),
        "fond transparent par défaut : aucun aplat au démarrage");

    // Pinceau : un trait au doigt.
    canvas.dispatchEvent(pointer(window, "pointerdown", 10, 10));
    canvas.dispatchEvent(pointer(window, "pointermove", 40, 30));
    canvas.dispatchEvent(pointer(window, "pointerup", 40, 30));
    const firstStroke = log.filter((o) => o.op === "stroke").pop();
    assert.ok(firstStroke, "un trait est peint (stroke)");
    assert.strictEqual(firstStroke.comp, "source-over", "pinceau : composition source-over");
    assert.strictEqual(firstStroke.strokeStyle, "#111111",
        `couleur du trait par défaut (${firstStroke.strokeStyle})`);
    assert.strictEqual(firstStroke.lineWidth, window.AIH_DRAW.brushSize, "épaisseur par défaut");

    console.log("2. Épaisseur du trait (slider) et couleur du trait (color picker)");
    const widthInput = doc.getElementById("stroke-width");
    widthInput.value = "24";
    widthInput.dispatchEvent(new window.Event("input"));
    assert.strictEqual(doc.getElementById("stroke-width-value").textContent, "24",
        "l'épaisseur est affichée à côté du curseur");
    canvas.dispatchEvent(pointer(window, "pointerdown", 5, 5));
    canvas.dispatchEvent(pointer(window, "pointermove", 20, 12));
    canvas.dispatchEvent(pointer(window, "pointerup", 20, 12));
    let lastStroke = log.filter((o) => o.op === "stroke").pop();
    assert.strictEqual(lastStroke.lineWidth, 24, "le slider d'épaisseur change le trait");

    const colorInput = doc.getElementById("stroke-color");
    colorInput.value = "#ff0000";
    colorInput.dispatchEvent(new window.Event("input"));
    canvas.dispatchEvent(pointer(window, "pointerdown", 5, 5));
    canvas.dispatchEvent(pointer(window, "pointermove", 20, 12));
    canvas.dispatchEvent(pointer(window, "pointerup", 20, 12));
    lastStroke = log.filter((o) => o.op === "stroke").pop();
    assert.strictEqual(lastStroke.strokeStyle, "#ff0000", "le color picker change la couleur du trait");

    const swatch = doc.querySelector("[data-palette]");
    swatch.dispatchEvent(new window.Event("click"));
    assert.strictEqual(colorInput.value, swatch.getAttribute("data-palette"),
        "un clic sur la palette met à jour le color picker");
    canvas.dispatchEvent(pointer(window, "pointerdown", 5, 5));
    canvas.dispatchEvent(pointer(window, "pointermove", 20, 12));
    canvas.dispatchEvent(pointer(window, "pointerup", 20, 12));
    lastStroke = log.filter((o) => o.op === "stroke").pop();
    assert.strictEqual(lastStroke.strokeStyle, swatch.getAttribute("data-palette"),
        "la palette change la couleur du trait");

    console.log("3. Gomme (erase)");
    doc.getElementById("tool-eraser").dispatchEvent(new window.Event("click"));
    assert.ok(doc.getElementById("tool-eraser").classList.contains("active"), "outil gomme actif");
    canvas.dispatchEvent(pointer(window, "pointerdown", 8, 8));
    canvas.dispatchEvent(pointer(window, "pointermove", 18, 18));
    canvas.dispatchEvent(pointer(window, "pointerup", 18, 18));
    lastStroke = log.filter((o) => o.op === "stroke").pop();
    assert.strictEqual(lastStroke.comp, "destination-out", "la gomme efface (destination-out)");
    doc.getElementById("tool-pen").dispatchEvent(new window.Event("click"));
    assert.ok(doc.getElementById("tool-pen").classList.contains("active"), "retour au pinceau");

    console.log("4. Couleur du fond (peinte sous le dessin) et fond transparent");
    const beforeBg = log.length;
    doc.getElementById("bg-color").value = "#00ff00";
    doc.getElementById("bg-color").dispatchEvent(new window.Event("input"));
    const bgFill = log.slice(beforeBg).find((o) => o.op === "fillRect");
    assert.ok(bgFill, "choisir une couleur de fond la peint");
    assert.strictEqual(bgFill.fillStyle, "#00ff00", "la couleur de fond choisie est utilisée");
    assert.strictEqual(doc.getElementById("bg-transparent").checked, false,
        "choisir une couleur de fond décoche « transparent »");
    doc.getElementById("bg-transparent").checked = true;
    doc.getElementById("bg-transparent").dispatchEvent(new window.Event("change"));
    assert.strictEqual(doc.getElementById("bg-color").disabled, true,
        "fond transparent : le color picker de fond est désactivé");
    const beforeTransp = log.length;
    canvas.dispatchEvent(pointer(window, "pointerdown", 6, 6));
    canvas.dispatchEvent(pointer(window, "pointermove", 16, 16));
    canvas.dispatchEvent(pointer(window, "pointerup", 16, 16));
    assert.ok(!log.slice(beforeTransp).some((o) => o.op === "fillRect"),
        "fond transparent : aucun aplat");

    console.log("5. Annuler / rétablir / effacer tout");
    const undo = doc.getElementById("undo");
    const redo = doc.getElementById("redo");
    assert.strictEqual(undo.disabled, false, "annuler disponible après un tracé");
    undo.dispatchEvent(new window.Event("click"));
    assert.strictEqual(redo.disabled, false, "rétablir disponible après un annuler");
    redo.dispatchEvent(new window.Event("click"));
    const beforeClear = log.length;
    doc.getElementById("clear").dispatchEvent(new window.Event("click"));
    assert.ok(log.slice(beforeClear).some((o) => o.op === "clearRect"),
        "« Effacer tout » vide le calque");

    console.log("6. Import d'une image du téléphone");
    const importInput = doc.getElementById("import");
    const file = new window.File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" });
    Object.defineProperty(importInput, "files", { value: [file], configurable: true });
    const beforeImport = log.length;
    importInput.dispatchEvent(new window.Event("change"));
    assert.ok(log.slice(beforeImport).some((o) => o.op === "drawImage"),
        "l'image importée est dessinée dans le canvas");
    assert.ok(startsWithString(status(doc), strings(window)["page.imported"]),
        `import confirmé (${status(doc)})`);

    console.log("7. Résolution : changement de réglage → " + SIZE_URL + " + redimensionnement");
    const beforeSize = calls.length;
    const aspect = doc.getElementById("aspect_ratio");
    aspect.value = aspect.options[0].value;
    aspect.dispatchEvent(new window.Event("change"));
    await tick(260);
    assert.ok(calls.slice(beforeSize).some((c) => c.url.startsWith(SIZE_URL)),
        `la cible est redemandée au serveur (source unique) : ${SIZE_URL}`);
    assert.ok(calls.slice(beforeSize).every((c) => !c.url.includes("node-image/size") || c.url.startsWith(SIZE_URL)),
        "aucun appel de résolution hors de l'URL attendue");
    assert.strictEqual(canvas.width, 120, "le canvas est redimensionné à la nouvelle largeur");
    assert.strictEqual(canvas.height, 60, "le canvas est redimensionné à la nouvelle hauteur");
    assert.ok(doc.getElementById("size").textContent.includes("120×60"),
        "la nouvelle cible est affichée");

    console.log("7 bis. Panneaux pliables indépendants (Résolution / Outils)");
    const sectionRes = doc.getElementById("section-resolution");
    const sectionTools = doc.getElementById("section-tools");
    const btnRes = doc.getElementById("toggle-resolution");
    const btnTools = doc.getElementById("toggle-tools");
    assert.ok(sectionRes && sectionTools, "les deux sections existent");
    assert.ok(btnRes && btnTools, "les deux boutons de pliage existent");
    assert.strictEqual(sectionRes.classList.contains("collapsed"), false,
        "section Résolution visible au départ");
    btnRes.dispatchEvent(new window.Event("click"));
    assert.strictEqual(sectionRes.classList.contains("collapsed"), true,
        "un clic plie la section Résolution");
    assert.strictEqual(btnRes.getAttribute("aria-expanded"), "false", "aria-expanded suit");
    assert.strictEqual(sectionTools.classList.contains("collapsed"), false,
        "pliage INDÉPENDANT : la section Outils reste ouverte");
    btnRes.dispatchEvent(new window.Event("click"));
    assert.strictEqual(sectionRes.classList.contains("collapsed"), false,
        "un second clic la déplie");
    assert.strictEqual(btnRes.getAttribute("aria-expanded"), "true", "aria-expanded revient");
    btnTools.dispatchEvent(new window.Event("click"));
    assert.strictEqual(sectionTools.classList.contains("collapsed"), true,
        "la section Outils se plie aussi, séparément");
    assert.strictEqual(sectionRes.classList.contains("collapsed"), false,
        "la section Résolution n'est pas touchée");
    btnTools.dispatchEvent(new window.Event("click"));
    assert.strictEqual(sectionTools.classList.contains("collapsed"), false, "Outils dépliée");

    console.log("7 ter. Mode « Déplacer/Zoom » : pincer pour zoomer, glisser pour déplacer");
    const modeButton = doc.getElementById("mode-toggle");
    const zoomLabel = doc.getElementById("zoom-label");
    assert.strictEqual(modeButton.getAttribute("aria-pressed"), "false",
        "mode dessin par défaut");
    assert.ok(zoomLabel.textContent.includes("1.0"),
        `zoom initial affiché (${zoomLabel.textContent})`);
    modeButton.dispatchEvent(new window.Event("click"));
    assert.strictEqual(modeButton.getAttribute("aria-pressed"), "true",
        "un clic passe en mode Déplacer/Zoom");
    assert.ok(modeButton.textContent.includes(strings(window)["page.modePan"]),
        `le bouton annonce le mode courant (${modeButton.textContent})`);
    assert.strictEqual(doc.getElementById("hint").textContent, strings(window)["page.hintPan"],
        "l'aide suit le mode");
    // Pincer : deux doigts qui s'écartent → zoom ×4.
    const strokesBeforePan = log.filter((o) => o.op === "stroke").length;
    canvas.dispatchEvent(pointer(window, "pointerdown", 10, 10, 1));
    canvas.dispatchEvent(pointer(window, "pointerdown", 30, 10, 2));
    canvas.dispatchEvent(pointer(window, "pointermove", 90, 10, 2));
    assert.match(canvas.style.transform, /scale\(4\)/,
        `le pincement zoome le canvas (${canvas.style.transform})`);
    assert.ok(zoomLabel.textContent.includes("4.0"),
        `le zoom affiché suit (${zoomLabel.textContent})`);
    assert.strictEqual(log.filter((o) => o.op === "stroke").length, strokesBeforePan,
        "en mode déplacement AUCUN trait n'est peint");
    canvas.dispatchEvent(pointer(window, "pointerup", 90, 10, 2));
    canvas.dispatchEvent(pointer(window, "pointerup", 10, 10, 1));
    // Glisser avec un doigt → déplacement (borné au canvas).
    const readPan = () => {
        const m = /translate\((-?[\d.]+)px,(-?[\d.]+)px\)/.exec(canvas.style.transform);
        return m ? [Number(m[1]), Number(m[2])] : [0, 0];
    };
    const panBefore = readPan();
    canvas.dispatchEvent(pointer(window, "pointerdown", 50, 50, 3));
    canvas.dispatchEvent(pointer(window, "pointermove", 20, 30, 3));
    const panAfter = readPan();
    assert.ok(Math.abs((panAfter[0] - panBefore[0]) + 30) < 0.01
        && Math.abs((panAfter[1] - panBefore[1]) + 20) < 0.01,
        `glisser déplace la vue de la distance du doigt (${panBefore} → ${panAfter})`);
    canvas.dispatchEvent(pointer(window, "pointerup", 20, 30, 3));
    // « Recentrer » remet la vue à l'échelle 1.
    doc.getElementById("fit-view").dispatchEvent(new window.Event("click"));
    assert.match(canvas.style.transform, /scale\(1\)/, "Recentrer remet le zoom à 1");
    assert.ok(zoomLabel.textContent.includes("1.0"), "zoom affiché à 1.0");
    // Retour au mode dessin : le doigt dessine à nouveau.
    modeButton.dispatchEvent(new window.Event("click"));
    assert.strictEqual(modeButton.getAttribute("aria-pressed"), "false", "retour au mode dessin");
    assert.strictEqual(doc.getElementById("hint").textContent, strings(window)["page.hint"],
        "l'aide revient au dessin");
    const strokesBeforeDraw = log.filter((o) => o.op === "stroke").length;
    canvas.dispatchEvent(pointer(window, "pointerdown", 12, 12, 4));
    canvas.dispatchEvent(pointer(window, "pointermove", 32, 22, 4));
    canvas.dispatchEvent(pointer(window, "pointerup", 32, 22, 4));
    assert.ok(log.filter((o) => o.op === "stroke").length > strokesBeforeDraw,
        "en mode dessin le doigt peint à nouveau");

    console.log("7 quater. Mode de conversion (Crop / Scale / Letterbox) de la node");
    const resizeSelect = doc.getElementById("resize_mode");
    assert.ok(resizeSelect, "le sélecteur resize_mode est présent dans la section Résolution");
    assert.deepStrictEqual(Array.from(resizeSelect.options).map((o) => o.value),
        ["letterbox", "crop", "scale"], "mêmes valeurs que le widget resize_mode de la node");
    assert.deepStrictEqual(Array.from(resizeSelect.options).map((o) => o.textContent),
        ["Letterbox", "Crop", "Scale"],
        "libellés de la node (Letterbox / Crop / Scale), sans parenthèses");
    assert.strictEqual(resizeSelect.value, window.AIH_DRAW.mode,
        "la valeur courante de la node est présélectionnée");
    // Changer le mode sur le téléphone : N'ENVOIE RIEN tant que le dessin
    // n'est pas envoyé (aucune synchro en direct par polling).
    const beforeModeChange = calls.length;
    resizeSelect.value = "crop";
    resizeSelect.dispatchEvent(new window.Event("change"));
    await tick(260);
    const modeCalls = calls.slice(beforeModeChange);
    assert.ok(modeCalls.some((c) => c.method === "GET" && c.url.startsWith(SIZE_URL)),
        "un changement de mode redemande la cible (source unique)");
    assert.ok(!modeCalls.some((c) => c.method === "POST"),
        "AUCUN POST avant l'envoi du dessin (pas de synchro live)");

    console.log("8. Envoi : multipart data + les 6 réglages de résolution");
    doc.getElementById("send").dispatchEvent(new window.Event("click"));
    await tick(80);
    const post = calls.find((c) => c.method === "POST" && c.url.startsWith(UPLOAD_PATH));
    assert.ok(post, "POST " + UPLOAD_PATH + "<jeton> attendu");
    assert.strictEqual(post.url, UPLOAD_PATH + window.AIH_DRAW.token,
        "URL avec le jeton (chemin de la page, quelle que soit l'origine qui la sert)");
    assert.ok(post.body.get("data"), "champ « data » (le PNG)");
    for (const name of ["model_type", "use_hd", "megapixels", "multiple_of",
        "aspect_ratio", "orientation", "resize_mode"]) {
        assert.notStrictEqual(post.body.get(name), null, `réglage envoyé : ${name}`);
    }
    assert.strictEqual(post.body.get("resize_mode"), "crop",
        "le mode de conversion choisi sur le téléphone part avec le dessin");
    assert.strictEqual(post.body.get("aspect_ratio"), aspect.value, "ratio courant envoyé");
    assert.ok(startsWithString(status(doc), strings(window)["page.sent"]),
        `envoi confirmé (${status(doc)})`);
    assert.strictEqual(doc.getElementById("send").disabled, true, "un seul envoi possible");
}

// ══ 2. Page expirée (TTL écoulé côté serveur) ════════════════════════════
if (expiredPath) {
    console.log("9. Page expirée : message clair et envoi impossible");
    const expired = boot(expiredPath);
    const { window, doc } = expired;
    assert.strictEqual(status(doc), strings(window)["page.expired"],
        `message d'expiration affiché (${status(doc)})`);
    assert.strictEqual(doc.getElementById("send").disabled, true, "envoi désactivé");
    assert.strictEqual(doc.getElementById("countdown").textContent,
        strings(window)["page.expiredShort"], "compte à rebours remplacé par « expiré »");
    const canvas = doc.getElementById("canvas");
    const before = expired.ops.length;
    canvas.dispatchEvent(pointer(window, "pointerdown", 4, 4));
    canvas.dispatchEvent(pointer(window, "pointerup", 4, 4));
    assert.ok(!expired.ops.slice(before).some((o) => o.op === "stroke"),
        "lien expiré : le dessin est bloqué");
}

// ══ 3. Page CONNECTÉE (page ouverte : plus aucune limite de temps) ══════
if (connectedPath) {
    console.log("10. Page connectée : pas de compte à rebours, dessin et envoi possibles");
    const linked = boot(connectedPath);
    const { window, doc } = linked;
    assert.strictEqual(String(window.AIH_DRAW.state), "connected", "état connecté injecté");
    assert.strictEqual(doc.getElementById("countdown").textContent, "",
        "aucune ligne « Connexion possible encore … » une fois connecté");
    assert.strictEqual(doc.getElementById("countdown").hidden, true,
        "la ligne de compte à rebours est masquée");
    assert.strictEqual(doc.getElementById("send").disabled, false,
        "l'envoi reste possible (session sans limite de temps)");
    assert.strictEqual(status(doc), "", "aucun message d'expiration");
    const canvas2 = doc.getElementById("canvas");
    const before2 = linked.ops.length;
    canvas2.dispatchEvent(pointer(window, "pointerdown", 6, 6));
    canvas2.dispatchEvent(pointer(window, "pointermove", 26, 16));
    canvas2.dispatchEvent(pointer(window, "pointerup", 26, 16));
    assert.ok(linked.ops.slice(before2).some((o) => o.op === "stroke"),
        "le doigt dessine sur une session connectée");
}

console.log("✅ page de dessin (script réel) : TOUS LES TESTS PASSENT");
process.exit(0);

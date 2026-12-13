/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatScroll · version 0.1.0
 * ─────────────────────────────────────────────────────────────────────────────
 * SUIVI DU BAS D'UN FIL DE CHAT (« épinglage ») + bouton « aller en bas »,
 * instanciable. Un fichier, zéro dépendance : ni framework, ni icône externe.
 *
 * À QUOI ÇA SERT
 *   Un fil qui grandit (streaming, blocs d'outils, images) doit rester collé en
 *   bas — SAUF si l'utilisateur a délibérément remonté. Le piège historique est
 *   de confondre un déplacement de `scrollTop` venu du navigateur (ancrage de
 *   scroll, écriture programmatique) avec un geste UTILISATEUR : on décroche
 *   alors pour rien, et on « remonte » le fil sous les yeux de quelqu'un qui
 *   lisait. La règle de cette brique : on ne décroche que sur un geste FRANC
 *   vers le haut, une CROISSANCE de contenu ne décroche jamais.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. PARTIE PURE (aucun DOM — testable en Node nu)
 * ─────────────────────────────────────────────────────────────────────────────
 *   SCROLL_BUTTON_SHOW_PX = 80   distance (px) au-delà de laquelle le bouton
 *                                apparaît.
 *   BOTTOM_PROXIMITY_PX   = 48   distance (px) sous laquelle on est « en bas ».
 *   USER_SCROLL_UP_PX     = 12   delta (px) minimal d'un geste vers le haut.
 *   distanceFromMetrics({scrollHeight, scrollTop, clientHeight}) → px ≥ 0
 *   isNearBottom(distance, proximityPx) → bool
 *   shouldShowScrollButton(visible, distance, pinned) → bool  (HYSTÉRÉSIS :
 *       une fois visible le bouton reste tant qu'on n'est pas ré-épinglé ; une
 *       fois masqué il ne revient qu'au-delà du seuil d'apparition — aucun
 *       clignotement quand le défilement oscille entre les deux seuils.)
 *   rectsIntersect(a, b) → bool   (chevauchement de deux rectangles viewport)
 *   resolveScrollAction(state, kind, opts) → {pinned, follow, showButton,
 *       clearUnread}   (portage de `Pi-Web/frontend/src/utils/chat-scroll.ts`,
 *       étendu d'un 3ᵉ signal `intent` : geste EXPLICITE prouvé par un
 *       événement `wheel`/`touchstart`/`keydown`.)
 *
 *   `kind` :
 *     "scroll"  le viewport a bougé (geste utilisateur OU mouvement subi)
 *     "growth"  la hauteur du contenu a changé (streaming, image, repli) —
 *               ne décroche JAMAIS
 *     "intent"  l'utilisateur a produit un geste explicite : un delta vers le
 *               haut, même minuscule (molette à cran court, clavier), décroche
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. PARTIE DOM (bouton instanciable)
 * ─────────────────────────────────────────────────────────────────────────────
 *   createScrollController({ container, button?, mount?, threshold?, labels?,
 *       onVisibilityChange?, injectStyles?, nonce? })
 *     → { update(), scrollToBottom(), refresh(), isPinned(), isVisible(),
 *         getButton(), destroy() }
 *
 *   `update()` est LE point d'appel de l'hôte après une croissance de contenu :
 *   il recalcule l'épinglage sur le signal `growth` et, si le fil suit, colle
 *   le scroll en bas ; sinon il laisse l'utilisateur où il est et affiche le
 *   bouton. L'hôte ne force donc JAMAIS `scrollTop = scrollHeight` lui-même.
 *
 *   CSS : classes scopées `.holaf-chat-scroll-*`, variables `--holaf-chat-scroll-*`
 *   posées sur le BOUTON (jamais sur :root) ; `getCss()` expose la feuille
 *   complète pour les hôtes à CSP stricte (`injectStyles: false`), et le nonce
 *   est posé sur la balise <style> avant insertion.
 *
 *   Le bouton créé est positionné en ABSOLU : `mount` (par défaut le parent du
 *   conteneur) doit donc être positionné (`position: relative`). La classe
 *   utilitaire `.holaf-chat-scroll-anchor` fait exactement ça pour l'hôte qui
 *   préfère ne pas toucher ses styles en ligne.
 *
 * LIBELLÉS : anglais par défaut, INJECTABLES via `labels` — la brique ne
 * connaît aucune clé de traduction (l'i18n est une affaire d'hôte).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Distance (px) du bas à partir de laquelle le bouton APPARAÎT. */
const SCROLL_BUTTON_SHOW_PX = 80;
/** Distance (px) sous laquelle le fil est considéré « collé en bas ». */
const BOTTOM_PROXIMITY_PX = 48;
/** Delta minimal (px) vers le haut pour interpréter un scroll comme VOLONTAIRE. */
const USER_SCROLL_UP_PX = 12;
/** Signaux acceptés par `resolveScrollAction`. */
const SCROLL_EVENT_KINDS = Object.freeze(["scroll", "growth", "intent"]);
/** Libellés par défaut — ANGLAIS (l'hôte les remplace s'il traduit). */
const DEFAULT_LABELS = Object.freeze({
    scrollToBottom: "Scroll to bottom",
});
/** Identifiant de la balise <style> injectée (une seule par document). */
const CSS_ID = "holaf-chat-scroll-style";

/* ── Utilitaires numériques ──────────────────────────────────────────────── */

function toNumber(value, fallback) {
    if (value === null || value === undefined || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function clampNonNegative(value) {
    const n = toNumber(value, 0);
    return n > 0 ? n : 0;
}

/* ── Partie pure ─────────────────────────────────────────────────────────── */

/**
 * Distance (px) entre le bas du contenu et le bas du viewport, bornée à ≥ 0.
 * @param {{scrollHeight:number, scrollTop:number, clientHeight:number}} metrics
 * @returns {number}
 */
function distanceFromMetrics(metrics) {
    const m = metrics || {};
    return clampNonNegative(toNumber(m.scrollHeight, 0) - toNumber(m.scrollTop, 0) - toNumber(m.clientHeight, 0));
}

/**
 * Vrai si la distance au bas est sous le seuil de proximité.
 * @param {number} distanceFromBottom
 * @param {number} [proximityPx]
 * @returns {boolean}
 */
function isNearBottom(distanceFromBottom, proximityPx) {
    return clampNonNegative(distanceFromBottom) < toNumber(proximityPx, BOTTOM_PROXIMITY_PX);
}

/**
 * Décision PURE de visibilité du bouton (hystérésis anti-clignotement) :
 *   - une fois VISIBLE, le bouton reste visible tant que le fil n'est pas
 *     ré-épinglé ⇒ il ne clignote pas quand le défilement oscille ;
 *   - une fois MASQUÉ, il ne réapparaît qu'au-delà du seuil d'apparition.
 * @param {boolean} visible état courant du bouton.
 * @param {number} distance distance (px) au bas du fil (0 = collé en bas).
 * @param {boolean} pinned `true` si le fil est épinglé.
 * @param {number} [threshold] seuil d'apparition (px), défaut 80.
 * @returns {boolean}
 */
function shouldShowScrollButton(visible, distance, pinned, threshold) {
    if (visible) return !pinned;
    return clampNonNegative(distance) > toNumber(threshold, SCROLL_BUTTON_SHOW_PX);
}

/**
 * Deux rectangles (coordonnées viewport) se recouvrent-ils ?
 * @param {{left:number,right:number,top:number,bottom:number}} a
 * @param {{left:number,right:number,top:number,bottom:number}} b
 * @returns {boolean}
 */
function rectsIntersect(a, b) {
    if (!a || !b) return false;
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Décision de suivi du bas à partir d'un signal. PURE : aucun accès DOM,
 * aucune mutation d'état — l'hôte mémorise `pinned`.
 * @param {{distanceFromBottom:number, scrollDelta:number, wasPinned:boolean}} state
 * @param {"scroll"|"growth"|"intent"} kind
 * @param {{proximityPx?:number, userScrollUpPx?:number}} [opts]
 * @returns {{pinned:boolean, follow:boolean, showButton:boolean, clearUnread:boolean}}
 */
function resolveScrollAction(state, kind, opts) {
    const options = opts || {};
    const proximity = toNumber(options.proximityPx, BOTTOM_PROXIMITY_PX);
    const userUp = toNumber(options.userScrollUpPx, USER_SCROLL_UP_PX);
    const distance = clampNonNegative(state && state.distanceFromBottom);
    const delta = toNumber(state && state.scrollDelta, 0);
    const wasPinned = !!(state && state.wasPinned);
    const atBottom = distance < proximity;

    let pinned;
    if (atBottom) {
        // Sous le seuil (ou revenu en bas) → on (ré)arme le suivi automatique.
        pinned = true;
    } else if (kind === "growth") {
        // La croissance du contenu ne décroche JAMAIS : on suit seulement si on
        // était déjà collé. Un utilisateur resté en haut n'est jamais déplacé.
        pinned = wasPinned;
    } else if (kind === "intent") {
        // Geste EXPLICITE : un delta vers le haut suffit à décrocher, même
        // minuscule (le navigateur peut avoir borné le mouvement).
        pinned = wasPinned && delta <= 0;
    } else if (wasPinned && delta <= userUp) {
        // Mouvement ambigu/non imputable à un geste franc (ancrage navigateur,
        // pin programmatique encore en cours) → on CONSERVE le pin.
        pinned = true;
    } else {
        // Geste franc vers le haut, ou état déjà décroché → décrochage.
        pinned = false;
    }

    return {
        pinned,
        // On ne repositionne que sur croissance, si on suit et qu'on n'est pas
        // déjà exactement au fond → évite tout scroll en boucle.
        follow: kind === "growth" && pinned && distance > 0,
        // Le bouton n'apparaît que si on est DÉCROCHÉ et au-dessus du seuil.
        showButton: !atBottom && !pinned,
        clearUnread: atBottom,
    };
}

/* ── Lecture des mesures (seule dépendance aux objets DOM) ───────────────── */

/**
 * Mesure un conteneur défilant.
 * @param {Element} scroller
 * @returns {{scrollHeight:number, scrollTop:number, clientHeight:number,
 *            clientWidth:number, distanceFromBottom:number, usable:boolean}}
 */
function measure(scroller) {
    if (!scroller) {
        return {
            scrollHeight: 0, scrollTop: 0, clientHeight: 0, clientWidth: 0,
            distanceFromBottom: 0, usable: false,
        };
    }
    const metrics = {
        scrollHeight: toNumber(scroller.scrollHeight, 0),
        scrollTop: toNumber(scroller.scrollTop, 0),
        clientHeight: toNumber(scroller.clientHeight, 0),
        clientWidth: toNumber(scroller.clientWidth, 0),
    };
    return {
        ...metrics,
        distanceFromBottom: distanceFromMetrics(metrics),
        // Un conteneur démonté ou non dimensionné (offsetParent nul, panneau
        // masqué) n'est pas « exploitable » : on ne décide rien sur lui.
        usable: metrics.clientHeight > 0 && metrics.clientWidth > 0,
    };
}

/* ── CSS (injecté une seule fois, jamais publié ailleurs) ────────────────── */

const CSS = `
.holaf-chat-scroll-anchor { position: relative; }
.holaf-chat-scroll-btn {
    position: absolute;
    right: var(--holaf-chat-scroll-edge, 14px);
    bottom: var(--holaf-chat-scroll-edge, 14px);
    z-index: var(--holaf-chat-scroll-z, 5);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: var(--holaf-chat-scroll-size, 32px);
    height: var(--holaf-chat-scroll-size, 32px);
    padding: 0;
    margin: 0;
    border: 1px solid var(--holaf-chat-scroll-border, rgba(148, 163, 184, 0.45));
    border-radius: 50%;
    background: var(--holaf-chat-scroll-bg, rgba(34, 34, 38, 0.94));
    color: var(--holaf-chat-scroll-color, #e2e8f0);
    box-shadow: var(--holaf-chat-scroll-shadow, 0 2px 10px rgba(0, 0, 0, 0.45));
    font: inherit;
    line-height: 0;
    cursor: pointer;
    transition: background-color 0.15s, border-color 0.15s, transform 0.15s, opacity 0.15s;
}
.holaf-chat-scroll-btn[hidden] { display: none; }
.holaf-chat-scroll-btn:hover {
    background: var(--holaf-chat-scroll-bg-hover, rgba(58, 58, 66, 0.98));
    border-color: var(--holaf-chat-scroll-border-hover, #cbd5e1);
}
.holaf-chat-scroll-btn:active { transform: scale(0.94); }
.holaf-chat-scroll-btn:focus-visible {
    outline: 2px solid var(--holaf-chat-scroll-focus, #60a5fa);
    outline-offset: 2px;
}
.holaf-chat-scroll-ico { display: block; pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
    .holaf-chat-scroll-btn { transition: none; }
}
`;

/* ── Nonce CSP + injection (optionnelle) ─────────────────────────────────── */

let styleNonce = null;
let injectStylesGlobal = true;

function normalizeNonce(value) {
    if (value === null || value === undefined || value === "") return null;
    return String(value);
}

function readNonce(el) {
    if (!el) return null;
    // L'IDL `el.nonce` reflète l'attribut et reste lisible même quand la page
    // masque `getAttribute("nonce")` (comportement des navigateurs modernes).
    if (typeof el.nonce === "string") return normalizeNonce(el.nonce);
    return normalizeNonce(typeof el.getAttribute === "function" ? el.getAttribute("nonce") : null);
}

function setStyleNonce(nonce) {
    styleNonce = normalizeNonce(nonce);
}

function configure(opts) {
    const o = opts || {};
    if (o.injectStyles !== undefined) injectStylesGlobal = o.injectStyles !== false;
    if (o.nonce !== undefined) setStyleNonce(o.nonce);
}

function getCss() {
    return CSS;
}

function ensureCss(doc, nonceOpt) {
    if (!doc || !doc.createElement) return;
    const effective = nonceOpt === undefined ? styleNonce : normalizeNonce(nonceOpt);
    const existing = typeof doc.getElementById === "function" ? doc.getElementById(CSS_ID) : null;
    if (existing && readNonce(existing) === effective) return;
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    const style = doc.createElement("style");
    style.id = CSS_ID;
    if (effective) style.setAttribute("nonce", effective);
    style.textContent = CSS;
    const head = doc.head || doc.documentElement;
    if (head && head.appendChild) head.appendChild(style);
}

/* ── Bouton par défaut (aucune icône externe : tracé SVG en ligne) ───────── */

const SVG_NS = "http://www.w3.org/2000/svg";

function createArrowIcon(doc) {
    if (!doc.createElementNS) return null;
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("class", "holaf-chat-scroll-ico");
    // Décoratif : le nom accessible est porté par le <button>.
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const shaft = doc.createElementNS(SVG_NS, "path");
    shaft.setAttribute("d", "M12 5v13");
    const head = doc.createElementNS(SVG_NS, "path");
    head.setAttribute("d", "M6 12.5 12 18.5 18 12.5");
    svg.appendChild(shaft);
    svg.appendChild(head);
    return svg;
}

function resolveLabels(labels) {
    const out = { ...DEFAULT_LABELS };
    if (labels && typeof labels === "object") {
        for (const key of Object.keys(DEFAULT_LABELS)) {
            const value = labels[key];
            if (value !== undefined && value !== null && value !== "") out[key] = String(value);
        }
    }
    return out;
}

/* ── Contrôleur DOM ──────────────────────────────────────────────────────── */

/**
 * Instancie le suivi du bas + le bouton « aller en bas » sur un conteneur
 * défilant.
 *
 * @param {object} opts
 * @param {HTMLElement} opts.container conteneur défilant (`overflow-y: auto`).
 * @param {HTMLElement} [opts.button] bouton déjà construit par l'hôte (la
 *   brique ne le retire pas à la destruction).
 * @param {HTMLElement} [opts.mount] où poser le bouton créé (défaut : le parent
 *   du conteneur, sinon `document.body`). Doit être positionné.
 * @param {number} [opts.threshold] seuil d'apparition du bouton (px).
 * @param {number} [opts.proximityPx] seuil « collé en bas » (px).
 * @param {number} [opts.userScrollUpPx] delta minimal d'un geste vers le haut.
 * @param {{scrollToBottom?:string}} [opts.labels] libellés (anglais par défaut).
 * @param {(visible:boolean)=>void} [opts.onVisibilityChange] notifié au changement.
 * @param {boolean} [opts.injectStyles] injecter la feuille (défaut : true).
 * @param {string|null} [opts.nonce] nonce CSP du <style>.
 * @param {boolean} [opts.smooth] défilement fluide au clic / scrollToBottom.
 * @param {Document} [opts.document] document hôte (tests, iframes).
 * @param {Window} [opts.window] window hôte.
 * @returns {object} contrôleur
 */
function createScrollController(opts) {
    const options = opts || {};
    const container = options.container;
    if (!container) {
        throw new TypeError("[HolafChatScroll] createScrollController : container requis");
    }
    const doc = options.document
        || container.ownerDocument
        || (typeof document !== "undefined" ? document : null);
    const win = options.window
        || (doc && doc.defaultView)
        || (typeof window !== "undefined" ? window : null);

    const labels = resolveLabels(options.labels);
    const threshold = toNumber(options.threshold, SCROLL_BUTTON_SHOW_PX);
    const proximityPx = toNumber(options.proximityPx, BOTTOM_PROXIMITY_PX);
    const userScrollUpPx = toNumber(options.userScrollUpPx, USER_SCROLL_UP_PX);
    const smooth = options.smooth !== false;
    const onVisibilityChange = typeof options.onVisibilityChange === "function"
        ? options.onVisibilityChange
        : null;

    const startMeasure = measure(container);
    let pinned = !startMeasure.usable || isNearBottom(startMeasure.distanceFromBottom, proximityPx);
    let lastTop = startMeasure.scrollTop;
    let intentPending = false;
    let visible = false;
    let destroyed = false;

    const inject = options.injectStyles === undefined ? injectStylesGlobal : options.injectStyles !== false;
    let createdButton = null;
    let button = options.button || null;

    if (!button && doc) {
        if (inject) ensureCss(doc, options.nonce);
        button = doc.createElement("button");
        button.type = "button";
        button.className = "holaf-chat-scroll-btn";
        const icon = createArrowIcon(doc);
        if (icon && button.appendChild) button.appendChild(icon);
        const mount = options.mount
            || (container.parentNode && container.parentNode !== doc ? container.parentNode : null)
            || (doc.body || doc.documentElement);
        if (mount && mount.appendChild) mount.appendChild(button);
        createdButton = button;
    }

    if (button) {
        // Un bouton fourni par l'hôte peut déjà porter son iconographie : on ne
        // touche qu'à ce qui est fonctionnel (visibilité, nom accessible).
        const label = labels.scrollToBottom;
        if (typeof button.setAttribute === "function") button.setAttribute("aria-label", label);
        button.title = label;
        button.hidden = true;
    }

    /* ── Mise à jour de la visibilité (hystérésis) ── */
    function syncVisibility() {
        if (destroyed) return false;
        const m = measure(container);
        const next = m.usable
            ? shouldShowScrollButton(visible, m.distanceFromBottom, pinned, threshold)
            : false;
        if (next === visible) return next;
        visible = next;
        if (button) button.hidden = !next;
        if (onVisibilityChange) {
            try {
                onVisibilityChange(next);
            } catch (e) {
                // Un rendu d'hôte cassé ne doit pas casser le suivi du fil.
                if (typeof console !== "undefined" && console.error) {
                    console.error("[HolafChatScroll] onVisibilityChange :", e);
                }
            }
        }
        return next;
    }

    /* ── Écriture du scroll ── */
    function writeBottom(useSmooth) {
        if (!container) return false;
        const target = toNumber(container.scrollHeight, 0);
        if (useSmooth && typeof container.scrollTo === "function") {
            try {
                container.scrollTo({ top: target, behavior: "smooth" });
                lastTop = toNumber(container.scrollTop, lastTop);
                return true;
            } catch (e) {
                // Repli ci-dessous (moteurs sans ScrollToOptions).
            }
        }
        try {
            container.scrollTop = target;
        } catch (e) {
            return false;
        }
        return true;
    }

    /* ── Signal « growth » : appelé par l'hôte après une croissance ── */
    function update() {
        if (destroyed) return false;
        const m = measure(container);
        if (!m.usable) {
            syncVisibility();
            return false;
        }
        const decision = resolveScrollAction(
            { distanceFromBottom: m.distanceFromBottom, scrollDelta: 0, wasPinned: pinned },
            "growth",
            { proximityPx, userScrollUpPx },
        );
        pinned = decision.pinned;
        if (decision.follow) {
            writeBottom(smooth);
            lastTop = toNumber(container.scrollTop, lastTop);
        }
        syncVisibility();
        return decision.follow;
    }

    /* ── Signal « scroll » / « intent » : le viewport a bougé ── */
    function onScroll() {
        if (destroyed) return;
        const top = toNumber(container.scrollTop, 0);
        const delta = lastTop - top; // positif = vers le HAUT
        lastTop = top;
        const kind = intentPending ? "intent" : "scroll";
        intentPending = false;
        const decision = resolveScrollAction(
            {
                distanceFromBottom: distanceFromMetrics({
                    scrollHeight: toNumber(container.scrollHeight, 0),
                    scrollTop: top,
                    clientHeight: toNumber(container.clientHeight, 0),
                }),
                scrollDelta: delta,
                wasPinned: pinned,
            },
            kind,
            { proximityPx, userScrollUpPx },
        );
        pinned = decision.pinned;
        syncVisibility();
    }

    /* ── Geste EXPLICITE de l'utilisateur ── */
    const INTENT_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"];

    function onUserIntent() {
        if (destroyed) return;
        intentPending = true;
        // Un geste peut ne produire AUCUN événement `scroll` (déjà en haut de
        // course, contenu plus court que le viewport) : on réévalue quand même.
        syncVisibility();
    }

    function onButtonClick(ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        scrollToBottom();
    }

    /* ── API ── */
    function scrollToBottom(scrollOpts) {
        if (destroyed) return false;
        const useSmooth = scrollOpts && scrollOpts.smooth !== undefined ? !!scrollOpts.smooth : smooth;
        const ok = writeBottom(useSmooth);
        // Ré-épinglage IMMÉDIAT : c'est le geste qui redonne la main au suivi,
        // indépendamment du moment où le défilement fluide arrivera au fond.
        pinned = true;
        lastTop = toNumber(container.scrollTop, lastTop);
        syncVisibility();
        return ok;
    }

    function refresh() {
        return syncVisibility();
    }

    /* ── Câblage ── */
    container.addEventListener("scroll", onScroll, { passive: true });
    for (const type of INTENT_EVENTS) {
        container.addEventListener(type, onUserIntent, { passive: true });
    }
    if (button) button.addEventListener("click", onButtonClick);
    syncVisibility();

    return {
        /** Signal « growth » : suit le bas si épinglé, sinon laisse l'utilisateur. */
        update,
        /** Colle le fil en bas et ré-épingle (geste du bouton). */
        scrollToBottom,
        /** Recalcule la visibilité du bouton sans toucher au scroll. */
        refresh,
        /** État d'épinglage courant (source de vérité du suivi). */
        isPinned: () => pinned,
        /** Le bouton est-il affiché ? */
        isVisible: () => visible,
        /** Élément bouton (créé ou fourni) — utile aux tests et aux hôtes. */
        getButton: () => button,
        /** Retire écouteurs et bouton créé ; le contrôleur devient inerte. */
        destroy() {
            if (destroyed) return false;
            destroyed = true;
            container.removeEventListener("scroll", onScroll);
            for (const type of INTENT_EVENTS) {
                container.removeEventListener(type, onUserIntent);
            }
            if (button) button.removeEventListener("click", onButtonClick);
            if (createdButton && createdButton.parentNode) {
                createdButton.parentNode.removeChild(createdButton);
            }
            button = null;
            createdButton = null;
            return true;
        },
    };
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

/** API publique, agrégée pour les hôtes qui chargent le fichier en global. */
const HolafChatScroll = Object.freeze({
    VERSION,
    SCROLL_BUTTON_SHOW_PX,
    BOTTOM_PROXIMITY_PX,
    USER_SCROLL_UP_PX,
    SCROLL_EVENT_KINDS,
    DEFAULT_LABELS,
    distanceFromMetrics,
    isNearBottom,
    shouldShowScrollButton,
    rectsIntersect,
    resolveScrollAction,
    measure,
    createScrollController,
    getCss,
    configure,
    setStyleNonce,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatScroll = HolafChatScroll;
}

export {
    VERSION,
    SCROLL_BUTTON_SHOW_PX,
    BOTTOM_PROXIMITY_PX,
    USER_SCROLL_UP_PX,
    SCROLL_EVENT_KINDS,
    DEFAULT_LABELS,
    distanceFromMetrics,
    isNearBottom,
    shouldShowScrollButton,
    rectsIntersect,
    resolveScrollAction,
    measure,
    createScrollController,
    getCss,
    configure,
    setStyleNonce,
    HolafChatScroll,
};

export default HolafChatScroll;

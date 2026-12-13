/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatTurn · version 0.1.0
 * ─────────────────────────────────────────────────────────────────────────────
 * MACHINE À ÉTATS D'UN TOUR de chat — purement TEMPORELLE.
 *
 * ZÉRO fetch, zéro DOM, zéro liste de messages : la brique ne sait pas ce
 * qu'est un message. Elle sait seulement qu'un tour (un envoi utilisateur)
 * traverse attente → streaming → (retry | stall) → fin, qu'il possède un
 * `AbortController`, un watchdog d'inactivité et UN libellé d'activité.
 * (Exposition globale `window.HolafChatTurn` gardée, comme le reste du kit.)
 *
 * À QUOI ÇA SERT
 *   Blobby tient ce tour dans des variables de module (`_blobbyTurn`,
 *   `_blobbyTurnBegin/End/Abort`, `BL_CHAT_IDLE_TIMEOUT_MS = 45000`), Pi-Web
 *   dans des booléens React (`isStreaming`, `streamingStalled`) + deux helpers
 *   purs (`retry-banner.ts`, `activity-label.ts`). Le comportement est le même
 *   et pourtant réécrit trois fois. Cette brique en fait UNE machine à états
 *   testable, sans I/O.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. ÉTATS ET TRANSITIONS
 * ─────────────────────────────────────────────────────────────────────────────
 *   idle        aucun tour (état initial et état de repos)
 *   streaming   tour actif, le flux peut produire des deltas
 *   stalled     plus rien depuis `idleMs` (le serveur peut être occupé)
 *   retrying    reprise programmée (backoff) — `retry` renseigné
 *   aborted     abandon demandé par l'utilisateur (le flux se dénoue)
 *   error       échec du tour (le flux est fini)
 *   settled     tour terminé proprement
 *
 *   Transitions AUTORISÉES :
 *     idle                 → streaming                       begin()
 *     streaming            → stalled                         watchdog
 *     stalled              → streaming                       feed()
 *     streaming            ↔ retrying                        retryStart/retryEnd
 *     retrying             → stalled                         watchdog
 *     actif (stream/stalled/retrying) → aborted              abort()
 *     actif | aborted      → error                           fail()
 *     actif | aborted      → settled                         done()
 *     TOUT état            → streaming                       begin() (pré-nettoyage)
 *
 *   Transitions INTERDITES = no-op qui retourne `false`, JAMAIS une exception :
 *     feed / retryEnd / setActivity en idle (et dans tout état non actif) ;
 *     retryStart hors état actif ; abort hors état actif (double abort
 *     inoffensif) ; done/fail une seconde fois ; done en idle.
 *   `begin()` est la SEULE fonction qui repart de n'importe où : elle abandonne
 *   le tour résiduel (abort du controller) et remet les timers à zéro — aucun
 *   indicateur ni timer fantôme ne survit d'un envoi à l'autre (leçon Blobby).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. WATCHDOG D'INACTIVITÉ
 * ─────────────────────────────────────────────────────────────────────────────
 *   `begin()` arme le watchdog, chaque `feed()` le réarme (et chaque
 *   `setActivity()` aussi : un changement de phase prouve que le tour vit).
 *   Au timeout :
 *     - état → stalled, libellé → `labels.stalled` ;
 *     - `autoAbortOnIdle` (défaut true) → le controller est AVORTÉ (le serveur
 *       ne travaille plus pour personne) ; le signal RESTE avorté ensuite — un
 *       `begin()` en ouvre un neuf, `feed()` ne fait que relancer l'affichage ;
 *     - pas de réarmement : on attend un `feed()` (ou une fin).
 *   `idleMs: 0` désactive le watchdog (tests, hôtes qui gèrent leur timeout).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. LIBELLÉS (anglais par défaut, INJECTABLES, aucune clé i18n)
 * ─────────────────────────────────────────────────────────────────────────────
 *   inProgress  "Working…"
 *   thinking    "Thinking…"
 *   generating  "Generating…"
 *   stalled     "No response detected — the server may be busy…"
 *   aborting    "Aborting…"
 *   retry(attempt, total) → "Retry 1/4"
 *   L'hôte remplace n'importe laquelle des six clés via `opts.labels` (une
 *   bascule multilingue viendra plus tard, côté hôte).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 4. NUMÉROTATION DES REPRISES (portage de retry-banner.ts)
 * ─────────────────────────────────────────────────────────────────────────────
 *   L'événement de reprise compte les REPRISES (`attempt`, `maxAttempts`) ;
 *   l'utilisateur voit le numéro de TENTATIVE, essai initial inclus :
 *   « Retry 2/4 » pour attempt=1 / maxAttempts=3. `computeRetryModel` renvoie le
 *   même modèle d'affichage que `retryBannerModel` (phase, numéro, total,
 *   secondes restantes).
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

/** Délai d'inactivité par défaut (ms) — valeur historique de Blobby. */
const DEFAULT_IDLE_MS = 45000;

/** États pendant lesquels un tour est VIVANT (le watchdog et les deltas agissent). */
const ACTIVE_STATES = Object.freeze(["streaming", "stalled", "retrying"]);

function defaultRetryLabel(attempt, total) {
    return "Retry " + attempt + "/" + total;
}

/** Libellés par défaut — ANGLAIS (les hôtes les remplacent s'ils traduisent). */
const DEFAULT_LABELS = Object.freeze({
    inProgress: "Working…",
    thinking: "Thinking…",
    generating: "Generating…",
    stalled: "No response detected — the server may be busy…",
    aborting: "Aborting…",
    retry: defaultRetryLabel,
});

/** Phase fine (setActivity) → clé de libellé. */
const PHASE_LABELS = Object.freeze({
    thinking: "thinking",
    generating: "generating",
    tool: "inProgress",
    routing: "inProgress",
});

function isActive(stateName) {
    return ACTIVE_STATES.indexOf(stateName) !== -1;
}

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Entier ≥ `min` (floor), ou `fallback` si la valeur n'est pas un nombre fini. */
function toInt(value, fallback, min) {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    const n = Math.floor(value);
    return n < min ? min : n;
}

/** Fusionne les libellés de l'hôte avec les défauts (clé par clé). */
function resolveLabels(custom) {
    const src = isPlainObject(custom) ? custom : {};
    const labels = {};
    for (const key of Object.keys(DEFAULT_LABELS)) {
        const value = src[key];
        labels[key] = (typeof value === "function" || (typeof value === "string" && value !== ""))
            ? value
            : DEFAULT_LABELS[key];
    }
    return labels;
}

/** Appelle `labels.retry` sans jamais laisser une erreur d'hôte remonter. */
function makeRetryLabel(retryLabel, attempt, total) {
    try {
        const text = typeof retryLabel === "function"
            ? retryLabel(attempt, total)
            : defaultRetryLabel(attempt, total);
        return typeof text === "string" && text !== "" ? text : defaultRetryLabel(attempt, total);
    } catch (error) {
        return defaultRetryLabel(attempt, total);
    }
}

// ─── Modèle d'affichage des reprises (portage retry-banner.ts) ────────────────

/**
 * Modèle d'affichage d'un bandeau de reprise à l'instant `now`.
 *
 * @param {{attempt?: number, maxAttempts?: number, delayMs?: number,
 *          startedAt?: number}} retryState état de reprise (compteurs de
 *   REPRISES du provider).
 * @param {number} now instant courant (ms).
 * @returns {{phase: "scheduled"|"running", attempt: number, total: number,
 *   seconds: number}} `attempt`/`total` comptent l'ESSAI INITIAL ;
 *   `seconds` = secondes restantes avant la reprise (0 si lancée).
 */
function computeRetryModel(retryState, now) {
    const src = isPlainObject(retryState) ? retryState : {};
    const attempt = toInt(src.attempt, 1, 1);
    let maxAttempts = toInt(src.maxAttempts, attempt, 1);
    if (maxAttempts < attempt) maxAttempts = attempt;
    const delayMs = (typeof src.delayMs === "number" && Number.isFinite(src.delayMs) && src.delayMs > 0)
        ? src.delayMs
        : 0;
    const startedAt = (typeof src.startedAt === "number" && Number.isFinite(src.startedAt))
        ? src.startedAt
        : 0;
    const current = (typeof now === "number" && Number.isFinite(now)) ? now : 0;

    const globalAttempt = attempt + 1;
    const total = maxAttempts + 1;
    const remainingMs = startedAt + delayMs - current;
    if (remainingMs <= 0) {
        return { phase: "running", attempt: globalAttempt, total, seconds: 0 };
    }
    return {
        phase: "scheduled",
        attempt: globalAttempt,
        total,
        seconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
}

/** Estimation grossière de tokens (~4 caractères/token), comme Blobby. */
function estimateTokens(text) {
    const value = (text === undefined || text === null) ? "" : String(text);
    return Math.round(value.length / 4);
}

// ─── Machine à états ─────────────────────────────────────────────────────────

/**
 * Crée un tour de chat.
 *
 * @param {object} [opts]
 * @param {number}  [opts.idleMs=45000]       watchdog (0 = désactivé).
 * @param {boolean} [opts.autoAbortOnIdle=true] avorte le controller au timeout.
 * @param {object}  [opts.labels]             surcharge des libellés (anglais par
 *   défaut) — clés : inProgress, thinking, generating, stalled, aborting, retry.
 * @param {function} [opts.onChange] `(state, prev, event)` — appelée à CHAQUE
 *   transition, dans l'ordre ; une exception de l'hôte est AVALÉE (jamais un
 *   tour cassé par un rendu).
 * @returns {object} handle { getState, getSignal, begin, feed, setActivity,
 *   retryStart, retryEnd, abort, fail, done, dispose }.
 */
function createTurn(opts) {
    const options = isPlainObject(opts) ? opts : {};
    const idleMs = (typeof options.idleMs === "number" && Number.isFinite(options.idleMs)
        && options.idleMs >= 0)
        ? options.idleMs
        : DEFAULT_IDLE_MS;
    const autoAbortOnIdle = options.autoAbortOnIdle !== false;
    const labels = resolveLabels(options.labels);
    const onChange = typeof options.onChange === "function" ? options.onChange : null;

    let current = {
        state: "idle",
        activityLabel: null,
        retry: null,
        startedAt: 0,
        firstTokenAt: null,
        abortedDuringTool: false,
    };
    let controller = null;
    let timer = null;
    let disposed = false;

    /** Copie défensive (l'appelant ne peut pas muter l'état interne). */
    function snapshot() {
        return {
            state: current.state,
            activityLabel: current.activityLabel,
            retry: current.retry
                ? { attempt: current.retry.attempt, maxAttempts: current.retry.maxAttempts }
                : null,
            startedAt: current.startedAt,
            firstTokenAt: current.firstTokenAt,
            abortedDuringTool: current.abortedDuringTool,
        };
    }

    /** Applique un patch, puis notifie (try/catch : l'hôte ne casse jamais). */
    function commit(patch, event) {
        const prev = snapshot();
        current = { ...current, ...patch };
        if (!onChange) return;
        try {
            onChange(snapshot(), prev, event);
        } catch (error) {
            /* une exception d'affichage ne doit pas interrompre le tour */
        }
    }

    function clearWatchdog() {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    }

    function armWatchdog() {
        clearWatchdog();
        if (disposed || !(idleMs > 0)) return;
        timer = setTimeout(onIdle, idleMs);
    }

    function onIdle() {
        timer = null;
        if (!isActive(current.state)) return; // tour déjà fini : rien à signaler
        // Le signal est avorté AVANT la notification : quand l'hôte réagit à
        // « stalled », `getSignal().aborted` dit déjà la vérité.
        if (autoAbortOnIdle && controller) {
            try {
                controller.abort();
            } catch (error) {
                /* certains polyfills lèvent : un abort raté ne bloque pas l'état */
            }
        }
        commit({ state: "stalled", activityLabel: labels.stalled }, "stalled");
    }

    function abortController() {
        if (!controller) return;
        try {
            controller.abort();
        } catch (error) {
            /* idem : l'abandon est un signal, pas une garantie */
        }
    }

    /** Ouvre un nouveau tour (pré-nettoyage de tout tour résiduel). */
    function begin() {
        if (disposed) return false;
        // Un tour résiduel (jamais terminé proprement) est nettoyé D'ABORD :
        // aucun timer ni controller fantôme ne survit d'un envoi à l'autre.
        clearWatchdog();
        abortController();
        controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
        commit({
            state: "streaming",
            activityLabel: labels.thinking,
            retry: null,
            startedAt: Date.now(),
            firstTokenAt: null,
            abortedDuringTool: false,
        }, "begin");
        armWatchdog();
        return true;
    }

    /**
     * Signale un morceau de flux : réarme le watchdog, thinking→generating, et
     * ramène en streaming depuis stalled/retrying. Un morceau reçu pendant une
     * reprise vaut fin de reprise : le bandeau est retiré (`retry: null`), sinon
     * il resterait affiché alors que le flux a repris.
     */
    function feed(delta) {
        if (disposed || !isActive(current.state)) return false;
        const patch = { state: "streaming", activityLabel: labels.generating, retry: null };
        if (current.firstTokenAt === null) patch.firstTokenAt = Date.now();
        commit(patch, "feed");
        armWatchdog();
        return true;
    }

    /** Change la phase fine affichée (thinking | generating | tool | routing). */
    function setActivity(phase) {
        if (disposed || !isActive(current.state)) return false;
        const key = PHASE_LABELS[phase];
        if (!key) return false; // phase inconnue : no-op, jamais d'exception
        commit({ activityLabel: labels[key] }, "activity");
        armWatchdog();
        return true;
    }

    /**
     * Programme une reprise. Normalisation : attempt ≥ 1, maxAttempts ≥ attempt,
     * delayMs ≥ 0 ; le libellé affiche (attempt+1)/(maxAttempts+1) — essais
     * initiaux inclus, cf. retry-banner.ts.
     */
    function retryStart(info) {
        if (disposed || !isActive(current.state)) return false;
        const src = isPlainObject(info) ? info : {};
        const attempt = toInt(src.attempt, 1, 1);
        let maxAttempts = toInt(src.maxAttempts, attempt, 1);
        if (maxAttempts < attempt) maxAttempts = attempt;
        const delayMs = (typeof src.delayMs === "number" && Number.isFinite(src.delayMs)
            && src.delayMs > 0)
            ? src.delayMs
            : 0;
        commit({
            state: "retrying",
            retry: { attempt, maxAttempts },
            activityLabel: makeRetryLabel(labels.retry, attempt + 1, maxAttempts + 1),
        }, "retryStart");
        armWatchdog();
        return true;
    }

    /** Fin de la reprise : retour au streaming (libellé selon le 1ᵉʳ token). */
    function retryEnd() {
        if (disposed || current.state !== "retrying") return false;
        commit({
            state: "streaming",
            retry: null,
            activityLabel: current.firstTokenAt === null ? labels.thinking : labels.generating,
        }, "retryEnd");
        armWatchdog();
        return true;
    }

    /** Abandon utilisateur. `duringTool` mémorise qu'un outil était en vol. */
    function abort(info) {
        if (disposed || !isActive(current.state)) return false; // double abort : inoffensif
        const src = isPlainObject(info) ? info : {};
        clearWatchdog();
        abortController();
        const patch = {
            state: "aborted",
            activityLabel: labels.aborting, // transitoire : nettoyé par done/fail
            retry: null,
        };
        if (src.duringTool === true) patch.abortedDuringTool = true;
        commit(patch, "abort");
        return true;
    }

    /** Échec du tour (code/message connus de l'hôte qui a appelé `fail`). */
    function fail(info) {
        if (disposed) return false;
        if (!isActive(current.state) && current.state !== "aborted") return false;
        clearWatchdog();
        abortController();
        commit({ state: "error", activityLabel: null, retry: null }, "fail");
        return true;
    }

    /** Fin propre du tour. */
    function done() {
        if (disposed) return false;
        if (!isActive(current.state) && current.state !== "aborted") return false;
        clearWatchdog();
        commit({ state: "settled", activityLabel: null, retry: null }, "done");
        return true;
    }

    /**
     * Libère le tour SANS notification : `dispose()` est appelé au démontage de
     * l'hôte, où rappeler `onChange` (setState React) serait une faute. L'état
     * interne passe à `settled`, le controller est avorté, les timers purgés.
     */
    function dispose() {
        if (disposed) return false;
        clearWatchdog();
        abortController();
        current = { ...current, state: "settled", activityLabel: null, retry: null };
        disposed = true;
        return true;
    }

    return {
        getState: snapshot,
        getSignal: () => (controller ? controller.signal : undefined),
        begin,
        feed,
        setActivity,
        retryStart,
        retryEnd,
        abort,
        fail,
        done,
        dispose,
    };
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

/** API publique, agrégée pour les hôtes qui chargent le fichier en global. */
const HolafChatTurn = Object.freeze({
    VERSION,
    DEFAULT_IDLE_MS,
    DEFAULT_LABELS,
    ACTIVE_STATES,
    createTurn,
    computeRetryModel,
    estimateTokens,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatTurn = HolafChatTurn;
}

export {
    VERSION,
    DEFAULT_IDLE_MS,
    DEFAULT_LABELS,
    ACTIVE_STATES,
    createTurn,
    computeRetryModel,
    estimateTokens,
    HolafChatTurn,
};

export default HolafChatTurn;

/* ═══════════════════════════════════════════════════════════════════════════
 * Holaf Chat — Brique HolafChatMarkdown · version 0.1.0
 * ─────────────────────────────────────────────────────────────────────────────
 * PARSEUR INCRÉMENTAL + RENDU HTML STRING sûr.
 *
 * ZÉRO DOM (aucun createElement, aucun document), aucun CSS injecté, aucune
 * dépendance : tout sort sous forme de CHAÎNE HTML que l'hôte pose où il veut.
 * (Exposition globale `window.HolafChatMarkdown` gardée, comme le reste du kit.)
 *
 * À QUOI ÇA SERT
 *   Blobby a `_blobbyMarkdownToHtml` : un parseur monolithique, complet, dont le
 *   HTML est sûr — mais qui re-parse TOUT le texte à chaque jeton (coût
 *   quadratique, d'où sa borne de 120 ms entre deux rendus). Yuki a un parseur
 *   INCRÉMENTAL (`parseBlocks(text, final, from)`) qui ne rend que des blocs
 *   COMPLETS et laisse le reste en texte brut, mais son rendu est du DOM.
 *   Cette brique prend le meilleur des deux : le découpage incrémental de Yuki,
 *   la parité de rendu et les gardes de sûreté de Blobby, et une sortie STRING
 *   (utilisable en innerHTML, en SSR, dans un Worker, dans un test).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. RÈGLE CENTRALE DE L'INCRÉMENTAL
 * ─────────────────────────────────────────────────────────────────────────────
 *   `createBlockParser().push(delta)` ne renvoie QUE les blocs NOUVEAUX et
 *   COMPLETS depuis l'offset courant. Un bloc déjà émis n'est JAMAIS ré-analysé
 *   (coût borné par la taille du bloc en cours, pas par celle du message).
 *   Tout ce qui n'est pas encore résolu reste dans `tail` — texte brut, jamais
 *   un bloc à moitié rendu :
 *     - fence ```/~~~ non refermée ;
 *     - tableau qui touche la fin du flux (une ligne peut encore arriver) ;
 *     - titre / paragraphe / liste / citation non terminés par un saut de ligne ;
 *     - TOUT bloc dont la lecture s'arrête sur une ligne PARTIELLE (voir § 1 bis).
 *   `flush()` résout le résidu (fin de flux) : plus de `tail`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1 bis. LIGNE PARTIELLE = FRONTIÈRE INSTABLE
 * ─────────────────────────────────────────────────────────────────────────────
 *   La dernière ligne d'un delta n'est PAS terminée par `\n` : elle peut encore
 *   GRANDIR et donc changer de nature, voire de type de bloc. La règle est donc
 *   unique et s'applique à TOUTES les boucles de continuation (`readBlock`) :
 *
 *     si la lecture s'arrête sur `lines[j]` et que `lines[j]` existe mais a
 *     `terminated === false`, on ne conclut PAS — on retourne `null`, le bloc
 *     entier retombe dans `tail` jusqu'au prochain `push`.
 *
 *   Sans cette règle, une liste streamée se FRAGMENTE : « - a\n » puis « - »
 *   (« - » seul ne matche pas `LIST_RE`, qui exige une espace) émet la liste
 *   `["a"]` ; « b\n » forme ensuite `["b"]` — deux `<ul>` au lieu d'un. Même
 *   piège pour un corps de tableau dont la ligne « 3 » précède « 3 | 4 | ».
 *   En `final === true` (fin de flux) il n'y a plus rien à attendre : la règle
 *   est désactivée et le découpage est tranché.
 *   Conséquence attendue par l'hôte : un bloc apparaît au `push` qui TERMINE sa
 *   dernière ligne pour les blocs à ligne unique (titre, `hr`, fence refermée),
 *   et au plus tôt au `push` SUIVANT pour les blocs à continuation (liste,
 *   tableau, citation, paragraphe) : `push("- a\n")` renvoie `blocks: []`, la
 *   liste n'étant émise qu'une fois la frontière stabilisée.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. BLOCS (discriminés par `type`)
 * ─────────────────────────────────────────────────────────────────────────────
 *   { type: "heading", level, text }        level 1..6
 *   { type: "paragraph", text }             lignes séparées par \n
 *   { type: "list", ordered, items[] }
 *   { type: "quote", text }                 lignes séparées par \n
 *   { type: "code", info, text }            info = info-string assainie
 *   { type: "table", header[], rows[][], aligns[] }
 *   { type: "hr" }
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. PARITÉ DE RENDU AVEC BLOBBY (`_blobbyMarkdownToHtml`)
 * ─────────────────────────────────────────────────────────────────────────────
 *   Mêmes titres (#…######, tailles 15/14/13/12/12/12), mêmes tableaux (th/td
 *   avec `text-align` issu de la ligne séparatrice, en-tête toujours aligné à
 *   gauche par défaut), mêmes listes ul/ol, même code inline protégé des
 *   emphases, mêmes fences ```/~~~ avec classe `language-X`, même blockquote
 *   (`<br>` entre lignes), même `hr`, mêmes paragraphes (`<br>` entre lignes),
 *   emphases appliquées APRÈS échappement, mêmes liens `[l](url "titre")`
 *   (URL refusée → le libellé reste du TEXTE).
 *
 *   DIVERGENCES ASSUMÉES (documentées, cf. README) :
 *     - `autolink` et `images` sont FAUX par défaut (Blobby ne les rendait pas) :
 *       une URL nue reste du texte, une image devient son texte alternatif ;
 *     - les blocs de code portent des marqueurs de copie `data-copy*` (l'hôte
 *       branche le bouton et peut afficher COPY_FAILED_LABEL en cas d'échec) ;
 *     - les couleurs des styles par défaut passent par la cascade
 *       `var(--holaf-accent, var(--aih-accent, <repli EXACT de Blobby>))` :
 *       thémable par l'hôte holaf, puis par le thème historique de Blobby
 *       (`--aih-accent`, déjà posé quand la brique tourne dans Blobby), puis
 *       par la valeur d'origine — rendu inchangé dans les trois cas.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 4. SÛRETÉ (normative, non négociable — le texte vient d'un LLM)
 * ─────────────────────────────────────────────────────────────────────────────
 *   - TOUT texte passe par `escapeHtml` (& < > " ') : aucune balise fournie par
 *     le modèle ne survit, `<script>` reste du texte ;
 *   - le HTML produit ne contient QUE des balises écrites ici ;
 *   - `normalizeUrlInput` retire les tabulations/sauts de ligne PARTOUT (le
 *     navigateur les ignore aussi : `java\tscript:` EST `javascript:`) puis les
 *     contrôles/espaces de bord ; `safeUrl` refuse toute URL où subsiste un
 *     caractère de contrôle C0/DEL, n'autorise que `http`, `https`, `mailto:`,
 *     `tel:` et `#ancre`, et refuse `javascript:`, `data:`, `vbscript:`,
 *     `file:` et `//hôte` ;
 *   - `isSafeLink` = `safeUrl(...) !== ""` ; `isSafeImageSrc` n'accepte que
 *     `data:image/*` (MIME image) ou une source de MÊME ORIGINE ;
 *   - tout lien porte `target="_blank" rel="noopener noreferrer"` (parité
 *     Blobby : un lien est toujours sortant) ;
 *   - AUCUN attribut fourni par le texte : pas de handler inline possible.
 * ═════════════════════════════════════════════════════════════════════════ */

const VERSION = "0.1.0";

// ─── Libellés de copie (anglais par défaut, injectables par l'hôte) ──────────
const COPY_LABEL = "Copy code";
const COPIED_LABEL = "Copied!";
const COPY_FAILED_LABEL = "Copy failed: select the text manually";

/**
 * Styles INLINE par défaut — recopiés de `_BL_MD` de Blobby (parité de rendu).
 * L'hôte les remplace intégralement via `opts.styles` (mêmes clés).
 * Seule adaptation : l'accent passe par la cascade
 * `var(--holaf-accent, var(--aih-accent, <valeur Blobby>))` — identique au pixel
 * quand aucune des deux variables n'existe, thémable sinon, et l'ordre est
 * celui-là (holaf d'abord) pour que la brique reste maîtresse du thème.
 */
const DEFAULT_STYLES = Object.freeze({
    p: "margin:0 0 6px;",
    quote: "margin:6px 0;padding:2px 8px;border-left:3px solid #555;color:#cbd5e1;",
    pre: "margin:6px 0;padding:8px;background:#111;border:1px solid #333;border-radius:6px;overflow-x:auto;font-size:11px;",
    code: "background:#111;padding:1px 4px;border-radius:3px;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;",
    preCode: "font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre;",
    a: "color:var(--holaf-accent, var(--aih-accent, #D8700D));text-decoration:underline;",
    ul: "margin:4px 0 6px;padding-left:20px;",
    ol: "margin:4px 0 6px;padding-left:22px;",
    li: "margin:1px 0;",
    table: "border-collapse:collapse;width:100%;font-size:11px;margin:6px 0;",
    th: "border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));",
    td: "border:1px solid #444;padding:4px 8px;",
    hr: "border:0;border-top:1px solid #444;margin:8px 0;",
    heading: "margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));",
    image: "max-width:100%;height:auto;border-radius:4px;",
    tail: "white-space:pre-wrap;margin:0 0 6px;",
    headingSizes: Object.freeze([15, 14, 13, 12, 12, 12]),
});

// ─── Outils ──────────────────────────────────────────────────────────────────

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function asText(value) {
    return (value === undefined || value === null) ? "" : String(value);
}

function toInt(value, fallback, min) {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    const n = Math.floor(value);
    return n < min ? min : n;
}

/**
 * Échappement HTML de TOUTE donnée non fiable — source unique du rendu.
 * Identique à `_blobbyEscapeHtml` (parité octet pour octet).
 */
function escapeHtml(value) {
    return asText(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Normalise une URL comme le fait le navigateur AVANT de lire le schéma :
 * retire tabulations et sauts de ligne PARTOUT (le navigateur les ignore), puis
 * les caractères de contrôle et espaces de BORD. Sans ce nettoyage,
 * `java\tscript:alert(1)` passerait pour un chemin relatif alors que le
 * navigateur y lit `javascript:alert(1)` — un lien piégé indétectable.
 * (Portage de `Yuki/public/ui/markdown.js:normalizeUrlInput`.)
 */
function normalizeUrlInput(value) {
    return asText(value)
        .replace(/[\t\n\r]/g, "")
        .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
}

/** `true` s'il subsiste un caractère de contrôle C0/DEL dans l'URL nettoyée. */
function hasControlChars(value) {
    return /[\u0000-\u001f\u007f]/.test(value);
}

/** Schéma d'une URL nettoyée (`http`, `javascript`…), ou `null` si relative. */
function schemeOf(url) {
    const match = /^([a-z][a-z0-9+.-]*):/i.exec(url);
    return match ? match[1].toLowerCase() : null;
}

/**
 * URL de lien ACCEPTABLE, ou "" (le libellé reste alors du texte).
 *
 * Politique (cf. § 4 de l'en-tête) : `http://`, `https://`, `mailto:`, `tel:`
 * (casse ignorée) et `#ancre` non vide. Tout le reste est refusé, en
 * particulier `javascript:`, `data:`, `vbscript:`, `file:` et `//hôte` (URL
 * protocol-relative, donc distante et sans schéma vérifiable).
 *
 * @param {unknown} url
 * @returns {string} l'URL nettoyée si elle est sûre, sinon "".
 */
function safeUrl(url) {
    const value = normalizeUrlInput(url);
    if (value === "") return "";
    if (hasControlChars(value)) return ""; // java\x00script: & Cie
    if (/^(https?:\/\/|mailto:|tel:)/i.test(value)) return value;
    if (value.charAt(0) === "#" && value.length > 1) return value;
    return "";
}

/** `true` si `href` est une destination sûre (cf. `safeUrl`). */
function isSafeLink(href) {
    return safeUrl(href) !== "";
}

/**
 * `true` si une image peut être posée dans une page sans requête tierce :
 * `data:image/*` (MIME image) ou source de MÊME ORIGINE (chemin relatif/absolu,
 * jamais `//hôte` ni `http(s)://`). (Portage de
 * `Yuki/public/ui/markdown.js:isSafeImageSrc`.)
 */
function isSafeImageSrc(src) {
    const value = normalizeUrlInput(src);
    if (value === "" || hasControlChars(value)) return false;
    if (value.replace(/\\/g, "/").startsWith("//")) return false;
    const scheme = schemeOf(value);
    if (scheme !== null) return scheme === "data" && /^data:image\//i.test(value);
    return true;
}

// ─── Inline : jetons (pur, testable sans DOM) ────────────────────────────────

/** `[libellé](url "titre")` — un seul niveau de parenthèses dans l'URL. */
const LINK_RE = /^\[([^\]\n]*)\]\(\s*([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\s*(?:"([^"]*)")?\s*\)/;

/** URL nue : `http(s)://` puis un hôte, jusqu'au prochain blanc/délimiteur. */
const AUTOLINK_PATTERN = /^https?:\/\/[^\s<>"'`]+/i;

/** Ponctuation de fin de phrase retirée d'une URL nue. */
const URL_TAIL_PUNCTUATION = /^[.,;:!?*'"]$/;

/** Borne de récursion des emphases imbriquées (anti-débordement de pile). */
const MAX_INLINE_DEPTH = 8;

/** `true` si le point de code est un caractère de mot (frontière de `_`). */
function isWordChar(ch) {
    return ch !== undefined && /[0-9A-Za-zÀ-ÿ]/.test(ch);
}

/** Lit `[label](href "title")` à partir de l'index du `[`. `null` si absent. */
function matchLink(source, open) {
    const match = LINK_RE.exec(source.slice(open));
    if (!match) return null;
    return {
        label: match[1],
        href: match[2],
        title: match[3] === undefined ? null : match[3],
        next: open + match[0].length,
    };
}

/**
 * Retire de `url` la ponctuation de fin de phrase et les parenthèses/crochets
 * FERMANTS non appariés (`(voir https://x.fr/a)`).
 */
function trimUrlTail(url) {
    let out = url;
    for (;;) {
        if (out.length === 0) break;
        const last = out[out.length - 1];
        if (last === ")" && (out.split(")").length - 1) > (out.split("(").length - 1)) {
            out = out.slice(0, -1);
            continue;
        }
        if (last === "]" && (out.split("]").length - 1) > (out.split("[").length - 1)) {
            out = out.slice(0, -1);
            continue;
        }
        if (URL_TAIL_PUNCTUATION.test(last)) {
            out = out.slice(0, -1);
            continue;
        }
        break;
    }
    return out;
}

/** Lit une URL nue `http(s)://…` à `open`. `null` si absente. */
function matchAutolink(source, open) {
    if (open > 0 && isWordChar(source[open - 1])) return null; // prolonge un mot
    const match = AUTOLINK_PATTERN.exec(source.slice(open));
    if (!match) return null;
    const href = trimUrlTail(match[0]);
    const host = href.slice(href.indexOf("://") + 3);
    if (host.length === 0) return null; // `http://` sans hôte : pas un lien
    return { href, next: open + href.length };
}

function tokenize(source, autolink, depth) {
    const tokens = [];
    let buffer = "";
    const flush = () => {
        if (buffer !== "") {
            tokens.push({ type: "text", value: buffer });
            buffer = "";
        }
    };

    // Au-delà de la borne : tout reste du texte littéral (jamais de balise
    // cassée, jamais de pile d'appels non bornée).
    if (depth > MAX_INLINE_DEPTH) {
        return [{ type: "text", value: source }];
    }

    let i = 0;
    while (i < source.length) {
        const ch = source[i];

        // 1. `code inline` — jamais interprété à l'intérieur, jamais sur \n.
        if (ch === "`") {
            const end = source.indexOf("`", i + 1);
            if (end > i + 1) {
                const inner = source.slice(i + 1, end);
                if (inner.indexOf("\n") === -1) {
                    flush();
                    tokens.push({ type: "code", value: inner });
                    i = end + 1;
                    continue;
                }
            }
        }

        // 2. ![alt](src)
        if (ch === "!" && source[i + 1] === "[") {
            const parsed = matchLink(source, i + 1);
            if (parsed) {
                flush();
                tokens.push({ type: "image", alt: parsed.label, src: parsed.href });
                i = parsed.next;
                continue;
            }
        }

        // 3. [libellé](url "titre")
        if (ch === "[") {
            const parsed = matchLink(source, i);
            if (parsed) {
                flush();
                tokens.push({
                    type: "link",
                    children: tokenize(parsed.label, autolink, depth + 1),
                    href: parsed.href,
                    title: parsed.title,
                });
                i = parsed.next;
                continue;
            }
        }

        // 4. URL nue (opt-in).
        if (autolink && (ch === "h" || ch === "H")) {
            const parsed = matchAutolink(source, i);
            if (parsed) {
                flush();
                tokens.push({
                    type: "link",
                    children: [{ type: "text", value: parsed.href }],
                    href: parsed.href,
                    title: null,
                    autolink: true,
                });
                i = parsed.next;
                continue;
            }
        }

        // 5. Gras (** / __) puis barré (~~) — avant l'italique simple.
        if ((ch === "*" || ch === "_") && source[i + 1] === ch) {
            const marker = ch + ch;
            const end = source.indexOf(marker, i + 2);
            if (end > i + 2) {
                flush();
                tokens.push({
                    type: "strong",
                    children: tokenize(source.slice(i + 2, end), autolink, depth + 1),
                });
                i = end + 2;
                continue;
            }
        }
        if (ch === "~" && source[i + 1] === "~") {
            const end = source.indexOf("~~", i + 2);
            if (end > i + 2) {
                flush();
                tokens.push({
                    type: "del",
                    children: tokenize(source.slice(i + 2, end), autolink, depth + 1),
                });
                i = end + 2;
                continue;
            }
        }

        // 6. Italique (* / _). Pour `_`, frontière de mot OBLIGATOIRE : le `_`
        //    ouvrant ne suit pas un caractère de mot et le `_` fermant n'est pas
        //    suivi d'un caractère de mot (règle de Blobby `(^|[^\w_])_(…)_(?![\w_])`,
        //    qui est AUSSI ce qui protège `snake_case` et `a_b_c`).
        if (ch === "*" || ch === "_") {
            const boundaryOk = ch === "*" || !isWordChar(source[i - 1]);
            const end = source.indexOf(ch, i + 1);
            if (boundaryOk && end > i + 1 && (ch !== "_" || !isWordChar(source[end + 1]))) {
                flush();
                tokens.push({
                    type: "em",
                    children: tokenize(source.slice(i + 1, end), autolink, depth + 1),
                });
                i = end + 1;
                continue;
            }
        }

        buffer += ch;
        i += 1;
    }
    flush();
    return tokens;
}

/**
 * Découpe un fragment inline en jetons typés (PUR).
 *
 * Jetons : `{type:"text", value}` · `{type:"code", value}` ·
 * `{type:"strong"|"em"|"del", children}` ·
 * `{type:"link", children, href, title}` (une URL nue devient le même jeton
 * avec `autolink:true` quand `opts.autolink`) · `{type:"image", alt, src}`.
 *
 * Un marqueur NON FERMÉ reste du texte littéral (repli défensif : jamais de
 * balise cassée).
 *
 * @param {string} text
 * @param {{autolink?: boolean}} [opts] `autolink` = false par défaut (Blobby
 *   ne rendait pas les URL nues).
 * @returns {Array<object>}
 */
function tokenizeInline(text, opts) {
    const options = isPlainObject(opts) ? opts : {};
    return tokenize(asText(text), options.autolink === true, 0);
}

// ─── Inline : rendu HTML ─────────────────────────────────────────────────────

/** Styles effectifs = défauts écrasés par `opts.styles` (clé par clé). */
function resolveStyles(opts) {
    const options = isPlainObject(opts) ? opts : {};
    const custom = isPlainObject(options.styles) ? options.styles : {};
    const styles = {};
    for (const key of Object.keys(DEFAULT_STYLES)) {
        styles[key] = (custom[key] !== undefined) ? custom[key] : DEFAULT_STYLES[key];
    }
    if (!Array.isArray(styles.headingSizes) || styles.headingSizes.length < 6) {
        styles.headingSizes = DEFAULT_STYLES.headingSizes;
    }
    return styles;
}

function renderTokens(tokens, opts, styles) {
    const images = isPlainObject(opts) && opts.images === true;
    let out = "";
    for (const token of tokens) {
        switch (token.type) {
            case "text":
                out += escapeHtml(token.value);
                break;
            case "code":
                out += '<code style="' + styles.code + '">' + escapeHtml(token.value) + "</code>";
                break;
            case "strong":
                out += "<strong>" + renderTokens(token.children, opts, styles) + "</strong>";
                break;
            case "em":
                out += "<em>" + renderTokens(token.children, opts, styles) + "</em>";
                break;
            case "del":
                out += "<del>" + renderTokens(token.children, opts, styles) + "</del>";
                break;
            case "link": {
                const label = renderTokens(token.children, opts, styles);
                const href = safeUrl(token.href);
                if (href === "") {
                    // Destination refusée : le LIBELLÉ reste du texte, jamais un
                    // lien piégé (parité Blobby).
                    out += label;
                    break;
                }
                let attrs = ' href="' + escapeHtml(href) + '"'
                    + ' target="_blank" rel="noopener noreferrer"';
                if (token.title) attrs += ' title="' + escapeHtml(token.title) + '"';
                out += "<a" + attrs + ' style="' + styles.a + '">' + label + "</a>";
                break;
            }
            case "image": {
                const alt = asText(token.alt);
                const src = normalizeUrlInput(token.src);
                if (images && isSafeImageSrc(src)) {
                    out += '<img src="' + escapeHtml(src) + '"'
                        + ' alt="' + escapeHtml(alt) + '" loading="lazy"'
                        + ' style="' + styles.image + '">';
                } else {
                    // Images NON rendues (défaut) : le texte alternatif (ou
                    // l'URL) reste lisible — jamais de requête tierce.
                    out += escapeHtml(alt.trim() !== "" ? alt : src);
                }
                break;
            }
            default:
                break;
        }
    }
    return out;
}

/** Rend un fragment inline en HTML sûr. */
function renderInline(text, opts) {
    const options = isPlainObject(opts) ? opts : {};
    const styles = resolveStyles(options);
    return renderTokens(tokenizeInline(text, options), options, styles);
}

/** Rend un texte multi-lignes : une ligne = un fragment, joint par `<br>`. */
function renderLines(text, opts, styles) {
    return asText(text)
        .split("\n")
        .map((line) => renderTokens(tokenizeInline(line, opts), opts, styles))
        .join("<br>");
}

// ─── Blocs : classification (parité Blobby) ──────────────────────────────────

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>/;
const LIST_RE = /^\s{0,3}([-*+]|\d+[.)])\s+(.*)$/;

/** Info-string assainie (mêmes caractères que Blobby) — sûre dans un attribut. */
function sanitizeInfo(info) {
    return asText(info).replace(/[^A-Za-z0-9_+#.-]/g, "");
}

/** La ligne clôt-elle une fence ouverte avec ce marqueur (`` ` `` ou `~`) ? */
function isClosingFence(line, marker) {
    const char = marker === "`" ? "`" : "~";
    return new RegExp("^\\s{0,3}" + char + "{3,}\\s*$").test(asText(line));
}

/** Ligne de séparation de tableau : | --- | :---: | … (au moins un tiret). */
function isTableSeparator(line) {
    const s = asText(line).trim();
    if (s.indexOf("-") < 0) return false;
    return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(s);
}

/** Cellules d'une ligne de tableau (barres de tête/queue tolérées). */
function splitRow(line) {
    let s = asText(line).trim();
    if (s.charAt(0) === "|") s = s.slice(1);
    if (s.charAt(s.length - 1) === "|") s = s.slice(0, -1);
    return s.split("|").map((cell) => cell.trim());
}

/** Alignement d'une colonne d'après la ligne de séparation. */
function alignOf(separatorCell) {
    const cell = asText(separatorCell).trim();
    const left = cell.charAt(0) === ":";
    const right = cell.charAt(cell.length - 1) === ":";
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
}

/** Une ligne commence-t-elle un BLOC (donc termine le paragraphe en cours) ? */
function startsBlock(line) {
    if (!line || !line.trim()) return true;
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) return true;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
    if (QUOTE_RE.test(line)) return true;
    if (LIST_RE.test(line)) return true;
    if (HR_RE.test(line)) return true;
    if (isTableSeparator(line)) return true;
    return false;
}

// ─── Blocs : analyse incrémentale ────────────────────────────────────────────

/** Lignes d'un texte à partir de `from`, avec offsets absolus et terminaison. */
function collectLines(text, from) {
    const lines = [];
    let start = Math.max(0, from);
    for (let k = start; k < text.length; k += 1) {
        if (text[k] === "\n") {
            lines.push({ text: text.slice(start, k), start, end: k + 1, terminated: true });
            start = k + 1;
        }
    }
    if (start < text.length) {
        lines.push({ text: text.slice(start), start, end: text.length, terminated: false });
    }
    return lines;
}

/** Texte brut des lignes [fromLine, toLine) (sans le dernier `\n`). */
function sliceLines(lines, fromLine, toLine, text) {
    if (fromLine >= toLine) return "";
    const start = lines[fromLine].start;
    const end = toLine < lines.length ? lines[toLine].start : text.length;
    let slice = text.slice(start, end);
    if (slice.endsWith("\n")) slice = slice.slice(0, -1);
    return slice;
}

/** La ligne `idx` ouvre-t-elle un tableau (ligne `|` + séparatrice) ? */
function isTableStart(lines, idx) {
    if (idx + 1 >= lines.length) return false;
    return lines[idx].text.includes("|") && isTableSeparator(lines[idx + 1].text);
}

/**
 * La frontière du bloc est-elle INSTABLE ? (cf. § 1 bis de l'en-tête)
 *
 * `j` est l'index de la ligne qui a ARRÊTÉ la lecture. On ne peut pas conclure
 * quand une ligne peut encore arriver ou changer :
 *   - `j` au-delà du flux : le prochain `push` peut fournir une continuation ;
 *   - `lines[j]` INCOMPLÈTE (`terminated === false`) : elle peut grandir, donc
 *     changer de nature (« - » devient « - b », « 3 » devient « 3 | 4 | »).
 * Clore maintenant figerait un découpage que la suite du flux contredirait —
 * c'est le défaut de fragmentation des listes et des tableaux streamés.
 * En `final === true` (fin de flux), plus rien ne peut arriver : on tranche.
 *
 * @param {Array<{terminated: boolean}>} lines
 * @param {number} j
 * @param {boolean} final
 * @returns {boolean} `true` = retourner `null` (attendre le prochain `push`).
 */
function isBlockBoundaryPending(lines, j, final) {
    if (final) return false;
    if (j >= lines.length) return true;
    return lines[j].terminated !== true;
}

/**
 * Lit le bloc qui commence à `idx`.
 * @returns {{block: object, next: number}|null} `null` = bloc INCOMPLET (le
 *   texte reste dans le résidu jusqu'à la prochaine ligne).
 */
function readBlock(lines, idx, text, final) {
    const line = lines[idx];
    const raw = line.text;

    // ── Bloc de code (``` ou ~~~) : contenu littéral, jamais interprété ────
    const fence = FENCE_OPEN.exec(raw);
    if (fence) {
        const marker = fence[1].charAt(0);
        const info = sanitizeInfo(fence[2]);
        let close = -1;
        for (let j = idx + 1; j < lines.length; j += 1) {
            if (isClosingFence(lines[j].text, marker)) {
                close = j;
                break;
            }
        }
        if (close !== -1) {
            // La ligne de fermeture doit être COMPLÈTE : tant qu'elle peut
            // encore grandir, le bloc n'est pas résolu.
            if (!lines[close].terminated && !final) return null;
            return {
                block: { type: "code", info, text: sliceLines(lines, idx + 1, close, text) },
                next: close + 1,
            };
        }
        if (!final) return null; // fence non refermée : on attend
        return {
            block: {
                type: "code",
                info,
                text: sliceLines(lines, idx + 1, lines.length, text),
            },
            next: lines.length,
        };
    }

    // ── Titre #…###### ──────────────────────────────────────────────────────
    const heading = HEADING_RE.exec(raw);
    if (heading) {
        if (!line.terminated && !final) return null;
        return {
            block: { type: "heading", level: heading[1].length, text: heading[2] },
            next: idx + 1,
        };
    }

    // ── Séparateur ──────────────────────────────────────────────────────────
    if (HR_RE.test(raw)) {
        if (!line.terminated && !final) return null;
        return { block: { type: "hr" }, next: idx + 1 };
    }

    // ── Citation > ──────────────────────────────────────────────────────────
    if (QUOTE_RE.test(raw)) {
        let j = idx;
        while (j < lines.length && QUOTE_RE.test(lines[j].text)) j += 1;
        // La ligne qui arrête la citation peut être PARTIELLE : après
        // « > a\n » une ligne «  » (espace) reçue en cours de route peut
        // devenir « > b » — ou rester une ligne vide qui clôt la citation.
        if (isBlockBoundaryPending(lines, j, final)) return null;
        const quoted = [];
        for (let k = idx; k < j; k += 1) {
            quoted.push(lines[k].text.replace(/^\s{0,3}>\s?/, ""));
        }
        return { block: { type: "quote", text: quoted.join("\n") }, next: j };
    }

    // ── Tableau : en-tête + séparatrice + corps ─────────────────────────────
    if (isTableStart(lines, idx)) {
        let j = idx + 2;
        while (j < lines.length && lines[j].text.trim() !== "" && lines[j].text.includes("|")) {
            j += 1;
        }
        // Tant que le tableau touche la fin du flux, une ligne peut arriver. Et
        // une ligne de corps PARTIELLE sans « | » (« 3 » avant « 3 | 4 | »)
        // n'est pas encore une fin de tableau : sans cette attente, le tableau
        // serait clos en plein milieu et la suite deviendrait un paragraphe.
        if (isBlockBoundaryPending(lines, j, final)) return null;
        const header = splitRow(raw);
        const seps = splitRow(lines[idx + 1].text);
        const aligns = header.map((unused, c) => alignOf(seps[c]));
        const rows = [];
        for (let r = idx + 2; r < j; r += 1) {
            const cells = splitRow(lines[r].text);
            rows.push(header.map((unused, c) => (cells[c] === undefined ? "" : cells[c])));
        }
        return { block: { type: "table", header, rows, aligns }, next: j };
    }

    // ── Liste à puces / numérotée (un seul niveau, comme Blobby) ────────────
    const item = LIST_RE.exec(raw);
    if (item) {
        const ordered = /\d/.test(item[1].charAt(0));
        const items = [];
        let j = idx;
        while (j < lines.length) {
            const current = LIST_RE.exec(lines[j].text);
            if (!current) break;
            if (/\d/.test(current[1].charAt(0)) !== ordered) break;
            items.push(current[2]);
            j += 1;
        }
        // Ligne suivante PARTIELLE (« - » alors que la liste est ouverte) : elle
        // peut encore devenir un item. La clore ici émettait la liste courante
        // et la suite formait une SECONDE liste (deux <ul> pour une seule).
        if (isBlockBoundaryPending(lines, j, final)) return null;
        return { block: { type: "list", ordered, items }, next: j };
    }

    // ── Paragraphe (les sauts de ligne deviennent <br> au rendu) ────────────
    let j = idx;
    while (j < lines.length) {
        if (j > idx) {
            const current = lines[j].text;
            if (!current.trim() || startsBlock(current) || isTableStart(lines, j)) break;
        }
        j += 1;
    }
    // Un paragraphe n'est stable que lorsqu'une ligne le TERMINE : sinon la
    // suite appartiendrait au même paragraphe. Le cas « ligne partielle »
    // couvre aussi une ligne reçue « » vide mais pas encore terminée (elle peut
    // devenir «  suite ») et une ligne qui commence un bloc par hasard.
    if (isBlockBoundaryPending(lines, j, final)) return null;
    return {
        block: { type: "paragraph", text: sliceLines(lines, idx, j, text) },
        next: j,
    };
}

/**
 * Analyse la région `text[from…]`.
 * @returns {{blocks: Array, tail: string, next: number}}
 */
function parseRegion(text, from, final) {
    const lines = collectLines(text, Math.max(0, Math.min(from, text.length)));
    const blocks = [];
    let idx = 0;
    while (idx < lines.length) {
        if (!lines[idx].text.trim()) {
            // Ligne blanche PARTIELLE en fin de flux («  », «\t ») : elle peut
            // encore précéder une indentation («  suite »). La consommer ferait
            // sauter `next` à `text.length` et l'indentation de la ligne
            // suivante serait perdue (push(" ") puis push("a") donnait « a » et
            // non «  a »). On laisse donc cette ligne dans `tail`.
            if (!final && idx === lines.length - 1 && lines[idx].terminated !== true) {
                return { blocks, tail: text.slice(lines[idx].start), next: lines[idx].start };
            }
            idx += 1;
            continue;
        }
        const anchor = lines[idx].start;
        const result = readBlock(lines, idx, text, final);
        if (result === null) return { blocks, tail: text.slice(anchor), next: anchor };
        blocks.push(result.block);
        idx = result.next;
    }
    return { blocks, tail: "", next: text.length };
}

/** Normalise la source (CRLF/CR → LF) avant analyse et rendu. */
function normalizeSource(value) {
    return asText(value).replace(/\r\n?/g, "\n");
}

/**
 * Découpe un texte complet en blocs.
 *
 * @param {string} text
 * @param {boolean} [final=false] `true` = fin de flux (aucun résidu).
 * @returns {{blocks: Array<object>, tail: string}}
 */
function toBlocks(text, final) {
    // `final` est un booléen pour l'appel interne, mais l'API publique tolère
    // toute valeur truthy (un hôte peut passer `1`).
    const done = !!final;
    const source = normalizeSource(text);
    const result = parseRegion(source, 0, done);
    return { blocks: result.blocks, tail: done ? "" : result.tail };
}

/**
 * Parseur INCRÉMENTAL : `push(delta)` ne renvoie que les blocs nouveaux et
 * complets ; le reste est dans `tail`.
 *
 * Les fins de ligne sont normalisées COMME `toBlocks` (`normalizeSource`) :
 * `\r\n` et `\r` seul deviennent `\n` — `push("a\rb")` et `toBlocks("a\rb")`
 * décrivent donc le même texte (deux lignes). Un `\r` final de delta est retenu
 * jusqu'au delta suivant (il peut être le début d'un `\r\n` coupé en deux) et
 * résolu par `flush()`.
 *
 * @returns {{push: function, flush: function, text: function, reset: function}}
 */
function createBlockParser() {
    let source = "";
    let offset = 0;
    // `\r` retenu en fin de delta : un « \r\n » peut arriver en deux pushes.
    let pendingCR = false;

    return {
        push(delta) {
            let piece = asText(delta);
            if (pendingCR) {
                piece = "\r" + piece;
                pendingCR = false;
            }
            if (piece.charAt(piece.length - 1) === "\r") {
                piece = piece.slice(0, -1);
                pendingCR = true;
            }
            const normalized = piece.replace(/\r\n?/g, "\n");
            if (normalized !== "") source += normalized;
            const result = parseRegion(source, offset, false);
            offset = result.next;
            return { blocks: result.blocks, tail: result.tail };
        },
        flush() {
            // Un `\r` retenu en fin de flux EST un saut de ligne (toBlocks).
            if (pendingCR) {
                source += "\n";
                pendingCR = false;
            }
            const result = parseRegion(source, offset, true);
            offset = source.length;
            return { blocks: result.blocks, tail: "" };
        },
        text() {
            return source;
        },
        reset() {
            source = "";
            offset = 0;
            pendingCR = false;
        },
    };
}

// ─── Blocs : rendu HTML ──────────────────────────────────────────────────────

/** Libellés de copie effectifs (surchargés par l'hôte). */
function copyLabels(opts) {
    const options = isPlainObject(opts) ? opts : {};
    return {
        copy: typeof options.copyLabel === "string" && options.copyLabel !== ""
            ? options.copyLabel
            : COPY_LABEL,
        done: typeof options.copiedLabel === "string" && options.copiedLabel !== ""
            ? options.copiedLabel
            : COPIED_LABEL,
        failed: typeof options.copyFailedLabel === "string" && options.copyFailedLabel !== ""
            ? options.copyFailedLabel
            : COPY_FAILED_LABEL,
    };
}

/** Rend UN bloc en HTML sûr. */
function renderBlock(block, opts, styles) {
    switch (block.type) {
        case "heading": {
            const level = Math.min(6, Math.max(1, toInt(block.level, 1, 1)));
            const size = styles.headingSizes[level - 1];
            return "<h" + level + ' style="' + styles.heading
                + "font-size:" + size + 'px;">'
                + renderInline(block.text, opts) + "</h" + level + ">";
        }
        case "paragraph":
            return '<p style="' + styles.p + '">' + renderLines(block.text, opts, styles) + "</p>";
        case "list": {
            const ordered = block.ordered === true;
            const tag = ordered ? "ol" : "ul";
            const items = Array.isArray(block.items) ? block.items : [];
            let html = "<" + tag + ' style="' + (ordered ? styles.ol : styles.ul) + '">';
            for (const item of items) {
                html += '<li style="' + styles.li + '">' + renderInline(item, opts) + "</li>";
            }
            return html + "</" + tag + ">";
        }
        case "quote":
            return '<blockquote style="' + styles.quote + '">'
                + renderLines(block.text, opts, styles) + "</blockquote>";
        case "code": {
            const info = sanitizeInfo(block.info);
            const labels = copyLabels(opts);
            // Marqueurs de copie : l'hôte branche le bouton sur `data-copy` et
            // peut afficher `data-copy-failed` quand l'API de copie échoue.
            let html = "<pre"
                + ' data-copy="' + escapeHtml(labels.copy) + '"'
                + ' data-copy-done="' + escapeHtml(labels.done) + '"'
                + ' data-copy-failed="' + escapeHtml(labels.failed) + '"'
                + ' style="' + styles.pre + '">';
            html += "<code" + (info !== "" ? ' class="language-' + info + '"' : "")
                + ' style="' + styles.preCode + '">'
                + escapeHtml(block.text)
                + "</code></pre>";
            return html;
        }
        case "table": {
            const header = Array.isArray(block.header) ? block.header : [];
            const rows = Array.isArray(block.rows) ? block.rows : [];
            const aligns = Array.isArray(block.aligns) ? block.aligns : [];
            let html = '<table style="' + styles.table + '"><thead><tr>';
            for (let c = 0; c < header.length; c += 1) {
                const align = aligns[c] || "left";
                html += '<th style="' + styles.th + "text-align:" + align + ';">'
                    + renderInline(header[c], opts) + "</th>";
            }
            html += "</tr></thead><tbody>";
            for (const row of rows) {
                html += "<tr>";
                for (let c = 0; c < header.length; c += 1) {
                    const align = aligns[c] || "";
                    const value = (Array.isArray(row) && row[c] !== undefined) ? row[c] : "";
                    html += '<td style="' + styles.td
                        + (align ? "text-align:" + align + ";" : "") + '">'
                        + renderInline(value, opts) + "</td>";
                }
                html += "</tr>";
            }
            return html + "</tbody></table>";
        }
        case "hr":
            return '<hr style="' + styles.hr + '">';
        default:
            return "";
    }
}

/**
 * Rend une liste de blocs en HTML.
 *
 * @param {Array<object>} blocks blocs issus de `toBlocks`/`createBlockParser`.
 * @param {{styles?: object, images?: boolean, autolink?: boolean,
 *   copyLabel?: string, copiedLabel?: string, copyFailedLabel?: string}} [opts]
 */
function renderBlocks(blocks, opts) {
    const options = isPlainObject(opts) ? opts : {};
    const styles = resolveStyles(options);
    const list = Array.isArray(blocks) ? blocks : [];
    let out = "";
    for (const block of list) {
        if (!isPlainObject(block)) continue;
        out += renderBlock(block, options, styles);
    }
    return out;
}

/**
 * Rend le RÉSIDU (texte d'un bloc encore incomplet) : texte échappé dans un
 * conteneur. Jamais interprété comme du markdown — c'est ce qui garantit qu'un
 * bloc à moitié reçu ne clignote pas d'une mise en forme à l'autre.
 */
function renderTail(text, opts) {
    const options = isPlainObject(opts) ? opts : {};
    const styles = resolveStyles(options);
    const value = asText(text);
    if (value === "") return "";
    return '<div class="holaf-md-tail" style="' + styles.tail + '">'
        + escapeHtml(value) + "</div>";
}

/**
 * Rendu COMPLET d'un texte markdown (raccourci `toBlocks(final) + renderBlocks`).
 * `null`/`undefined`/vide → "" (parité Blobby).
 */
function toHtml(text, opts) {
    if (text === undefined || text === null) return "";
    const source = normalizeSource(text);
    if (source.trim() === "") return "";
    const { blocks } = toBlocks(source, true);
    return renderBlocks(blocks, opts);
}

/* ── Exposition ──────────────────────────────────────────────────────────── */

/** API publique, agrégée pour les hôtes qui chargent le fichier en global. */
const HolafChatMarkdown = Object.freeze({
    VERSION,
    COPY_LABEL,
    COPIED_LABEL,
    COPY_FAILED_LABEL,
    DEFAULT_STYLES,
    createBlockParser,
    toBlocks,
    tokenizeInline,
    renderBlocks,
    renderTail,
    toHtml,
    escapeHtml,
    normalizeUrlInput,
    safeUrl,
    isSafeLink,
    isSafeImageSrc,
});

// Exposition globale (scripts classiques de la page) — pattern du kit.
if (typeof window !== "undefined") {
    window.HolafChatMarkdown = HolafChatMarkdown;
}

export {
    VERSION,
    COPY_LABEL,
    COPIED_LABEL,
    COPY_FAILED_LABEL,
    DEFAULT_STYLES,
    createBlockParser,
    toBlocks,
    tokenizeInline,
    renderBlocks,
    renderTail,
    toHtml,
    escapeHtml,
    normalizeUrlInput,
    safeUrl,
    isSafeLink,
    isSafeImageSrc,
    HolafChatMarkdown,
};

export default HolafChatMarkdown;

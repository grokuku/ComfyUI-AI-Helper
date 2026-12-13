// ─────────────────────────────────────────────────────────────────────────
// Chat Blobby — TEST GOLDEN du rendu markdown.
//
// POURQUOI : le rendu du chat a changé de moteur (parseur maison remplacé par
// la brique pinnée `js/vendor/holaf/holaf-chat-markdown.js`). Le seul garde-fou
// de ce remplacement était une série de `innerHTML.indexOf(...)` dans
// js/test_blobby_chat_markdown.mjs : ces assertions disent « la balise est
// quelque part », jamais « le HTML est exactement celui-là ». Une régression
// fine (alignement de colonne perdu, entité mal échappée, `<br>` en trop,
// styles de bloc qui changent) passait donc inaperçue.
//
// CE QUE CE TEST FIGE : le HTML EXACT (comparaison STRICTE, caractère pour
// caractère) produit par `HolafChatMarkdown.toHtml(source)` sur un corpus de
// 24 fixtures réalistes. Chaque attendu a été relu à la main : ce fichier fige
// un COMPORTEMENT, pas un bug. Les cas volontairement NON figés (comportements
// dégradés connus, qu'un test ne doit pas entériner) sont listés en fin de
// fichier.
//
// EFFET DE BORD ASSUMÉ : les styles inline (`DEFAULT_STYLES` de la brique) sont
// dans les chaînes figées. Une mise à jour de la brique — même purement
// cosmétique — fait ROUGIR ce test : c'est voulu (la copie est pinnée, un
// changement de rendu doit être une décision relue, pas un effet de bord d'un
// `./scripts/holaf upgrade`).
//
// GROUPE (b) : invariant de FLUX. Pour chaque fixture, pousser le texte par
// tranches (1, 2, 3, 7, 13, 40, tout) dans `createBlockParser()` puis `flush()`
// doit rendre EXACTEMENT le même HTML que `toHtml(texte)` — c'est la garantie
// que le rendu de flux de Blobby (blocs stables rendus une fois + résidu
// `toHtml(tail)`) converge sur le message définitif, et que TAMPONNER les
// deltas avant `push()` (batch) ne change pas un octet du résultat.
//
// GROUPE (c) : invariants de SÉCURITÉ sur tout le corpus (aucun attribut
// d'événement, aucun `javascript:`, tout lien `target=_blank` + `rel`).
//
// Ce fichier n'a AUCUNE dépendance (ni jsdom, ni DOM) : il tourne donc toujours
// (jamais SKIP) et vérifie la brique telle que le pack la livre.
//
// Usage : node js/test_blobby_chat_markdown_golden.mjs
// Code de sortie : 0 = PASS, 1 = FAIL.
// ─────────────────────────────────────────────────────────────────────────
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HolafChatMarkdown } from "./vendor/holaf/holaf-chat-markdown.js";

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

/** Marqueur de version de la brique : si la copie pinnée bouge, ça se voit. */
console.log(`Brique : holaf-chat-markdown ${HolafChatMarkdown.VERSION}`);

/**
 * Corpus GOLDEN : `md` = source, `html` = HTML attendu, FIGÉ.
 * (Les `data-copy*` du bloc de code sont les libellés PAR DÉFAUT de la brique :
 * Blobby ne branche pas de bouton de copie, ces attributs ne sont pas affichés.
 * Ils sont figés tels quels parce que c'est ce que la page produit réellement.)
 */
const CASES = [
    {
        name: "titre h1",
        md: "# Titre de niveau 1",
        html:
            '<h1 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:15px;">Titre de niveau 1'
            + '</h1>',
    },
    {
        name: "titre h2",
        md: "## Titre de niveau 2",
        html:
            '<h2 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:14px;">Titre de niveau 2'
            + '</h2>',
    },
    {
        name: "titre h3",
        md: "### Titre de niveau 3",
        html:
            '<h3 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:13px;">Titre de niveau 3'
            + '</h3>',
    },
    {
        name: "titre h4",
        md: "#### Titre de niveau 4",
        html:
            '<h4 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:12px;">Titre de niveau 4'
            + '</h4>',
    },
    {
        name: "titre h5",
        md: "##### Titre de niveau 5",
        html:
            '<h5 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:12px;">Titre de niveau 5'
            + '</h5>',
    },
    {
        name: "titre h6",
        md: "###### Titre de niveau 6",
        html:
            '<h6 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:12px;">Titre de niveau 6'
            + '</h6>',
    },
    {
        name: "tableau : alignements :--- / :---: / ---:",
        md: "| Gauche | Centre | Droite |\n| :--- | :---: | ---: |\n| a | b | c |",
        html:
            '<table style="border-collapse:collapse;width:100%;font-size:11px;margin:6px 0;"><thead><tr>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:left;">Gauche'
            + '</th>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:center;">Centre'
            + '</th>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:right;">Droite'
            + '</th></tr></thead><tbody><tr><td style="border:1px solid #444;padding:4px 8px;text-align:left;">a</td>'
            + '<td style="border:1px solid #444;padding:4px 8px;text-align:center;">b</td>'
            + '<td style="border:1px solid #444;padding:4px 8px;text-align:right;">c</td></tr></tbody></table>',
    },
    {
        name: "liste non ordonnée",
        md: "- premier\n- deuxième\n- troisième",
        html:
            '<ul style="margin:4px 0 6px;padding-left:20px;"><li style="margin:1px 0;">premier</li><li style="margin:1px 0;">deuxième</li>'
            + '<li style="margin:1px 0;">troisième</li></ul>',
    },
    {
        name: "liste ordonnée",
        md: "1. un\n2. deux\n3. trois",
        html:
            '<ol style="margin:4px 0 6px;padding-left:22px;"><li style="margin:1px 0;">un</li><li style="margin:1px 0;">deux</li>'
            + '<li style="margin:1px 0;">trois</li></ol>',
    },
    {
        name: "code inline (dont < échappé)",
        md: "Utilise `print(1)` et `a < b`.",
        html:
            '<p style="margin:0 0 6px;">Utilise '
            + '<code style="background:#111;padding:1px 4px;border-radius:3px;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">print(1)'
            + '</code> et '
            + '<code style="background:#111;padding:1px 4px;border-radius:3px;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">a &lt; b'
            + '</code>.</p>',
    },
    {
        name: "fence avec info-string",
        md: "```python\ndef f(x):\n    return x < 2\n```",
        html:
            '<pre data-copy="Copy code" data-copy-done="Copied!" data-copy-failed="Copy failed: select the text manually" style="margin:6px 0;padding:8px;background:#111;border:1px solid #333;border-radius:6px;overflow-x:auto;font-size:11px;">'
            + '<code class="language-python" style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre;">def f(x):\n    return x &lt; 2'
            + '</code></pre>',
    },
    {
        name: "citation",
        md: "> une citation\n> sur deux lignes",
        html:
            '<blockquote style="margin:6px 0;padding:2px 8px;border-left:3px solid #555;color:#cbd5e1;">une citation<br>sur deux lignes'
            + '</blockquote>',
    },
    {
        name: "séparateur hr",
        md: "avant\n\n---\n\naprès",
        html:
            '<p style="margin:0 0 6px;">avant</p><hr style="border:0;border-top:1px solid #444;margin:8px 0;"><p style="margin:0 0 6px;">après'
            + '</p>',
    },
    {
        name: "paragraphe multi-lignes",
        md: "ligne une\nligne deux\nligne trois",
        html:
            '<p style="margin:0 0 6px;">ligne une<br>ligne deux<br>ligne trois</p>',
    },
    {
        name: "emphases (gras, italique, barré)",
        md: "**gras** *italique* ~~barré~~",
        html:
            '<p style="margin:0 0 6px;"><strong>gras</strong> <em>italique</em> <del>barré</del></p>',
    },
    {
        name: "lien avec title",
        md: "[doc](https://exemple.test/a \"Titre du lien\")",
        html:
            '<p style="margin:0 0 6px;">'
            + '<a href="https://exemple.test/a" target="_blank" rel="noopener noreferrer" title="Titre du lien" style="color:var(--holaf-accent, var(--aih-accent, #D8700D));text-decoration:underline;">doc'
            + '</a></p>',
    },
    {
        name: "lien refusé (javascript:)",
        md: "[clic](javascript:alert(1))",
        html:
            '<p style="margin:0 0 6px;">clic</p>',
    },
    {
        name: "caractères accentués",
        md: "Où es-tu ? Ça coûte 12 € — déjà vu à Noël.",
        html:
            '<p style="margin:0 0 6px;">Où es-tu ? Ça coûte 12 € — déjà vu à Noël.</p>',
    },
    {
        name: "emoji",
        md: "Statut : ✅ terminé 🎉 (pas de 🐛)",
        html:
            '<p style="margin:0 0 6px;">Statut : ✅ terminé 🎉 (pas de 🐛)</p>',
    },
    {
        name: "CRLF",
        md: "# Titre\r\n\r\nligne une\r\nligne deux",
        html:
            '<h1 style="margin:8px 0 4px;font-weight:700;color:var(--holaf-accent, var(--aih-accent, #FF8F00));font-size:15px;">Titre</h1>'
            + '<p style="margin:0 0 6px;">ligne une<br>ligne deux</p>',
    },
    {
        name: "texte vide",
        md: "",
        html:
            "",
    },
    {
        name: "espaces seuls",
        md: "   \t  ",
        html:
            "",
    },
    {
        name: "cellule de tableau vide",
        md: "| A | B |\n| --- | --- |\n| 1 |  |",
        html:
            '<table style="border-collapse:collapse;width:100%;font-size:11px;margin:6px 0;"><thead><tr>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:left;">A'
            + '</th>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:left;">B'
            + '</th></tr></thead><tbody><tr><td style="border:1px solid #444;padding:4px 8px;">1</td>'
            + '<td style="border:1px solid #444;padding:4px 8px;"></td></tr></tbody></table>',
    },
    {
        name: "tableau sans barre de tête",
        md: "A | B\n--- | ---\n1 | 2",
        html:
            '<table style="border-collapse:collapse;width:100%;font-size:11px;margin:6px 0;"><thead><tr>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:left;">A'
            + '</th>'
            + '<th style="border:1px solid #444;padding:4px 8px;background:#2a2a2e;color:var(--holaf-accent, var(--aih-accent, #FF8F00));text-align:left;">B'
            + '</th></tr></thead><tbody><tr><td style="border:1px solid #444;padding:4px 8px;">1</td>'
            + '<td style="border:1px solid #444;padding:4px 8px;">2</td></tr></tbody></table>',
    },
];

/* ════════════ (a) GOLDEN : HTML EXACT, comparaison stricte ══════════════ */
console.log("(a) Golden : HTML exact des 24 fixtures");
for (const c of CASES) {
    const got = HolafChatMarkdown.toHtml(c.md);
    assert.strictEqual(got, c.html,
        `HTML inattendu pour « ${c.name} »\n  attendu : ${c.html}\n  obtenu  : ${got}`);
}
ok(`(a) ${CASES.length} fixtures rendues au caractère près (titres h1-h6, tableaux alignés, listes, code inline + fence, citation, hr, paragraphe multi-lignes, emphases, liens, accents, emoji, CRLF, vides, cellules vides, tableau sans barre de tête)`);

/* ════════════ (b) FLUX : push par tranches + flush ⇒ toHtml(texte) ══════ */
console.log("(b) Invariant de flux : tranches + flush = toHtml(texte)");
{
    const SIZES = [1, 2, 3, 7, 13, 40];
    let combos = 0;
    for (const c of CASES) {
        const reference = HolafChatMarkdown.toHtml(c.md);
        // Découpages fins + découpage « tout d'un coup » (longueur du texte).
        const sizes = SIZES.concat([c.md.length || 1]);
        for (const size of sizes) {
            const parser = HolafChatMarkdown.createBlockParser();
            let blocks = [];
            for (let i = 0; i < c.md.length; i += size) {
                const step = parser.push(c.md.slice(i, i + size));
                blocks = blocks.concat(step.blocks);
            }
            const end = parser.flush();
            blocks = blocks.concat(end.blocks);
            assert.strictEqual(HolafChatMarkdown.renderBlocks(blocks), reference,
                `« ${c.name} » découpé en tranches de ${size} : HTML de flux ≠ toHtml(texte)`);
            assert.strictEqual(end.tail, "", `« ${c.name} » : le flush ne laisse aucun résidu`);
            combos += 1;
        }
        // Le parseur est REJOUABLE : un second flux sur la même instance ne
        // doit rien garder du précédent (Blobby crée un parseur par flux, mais
        // l'invariant protège d'un état résiduel si l'usage changeait).
        const reused = HolafChatMarkdown.createBlockParser();
        reused.push("```\njamais refermé");
        reused.reset();
        assert.strictEqual(reused.text(), "", "reset() vide la source");
    }
    ok(`(b) ${combos} combinaisons (${CASES.length} fixtures × ${SIZES.length + 1} découpages) : HTML de flux identique à toHtml, aucun résidu, parseur réutilisable`);
}

/* ════════════ (c) SÉCURITÉ : invariants sur tout le corpus ═════════════ */
console.log("(c) Sécurité : invariants sur tout le corpus");
{
    const dangerous = /<script|<iframe|<object|<embed|<img|\son[a-z]+\s*=|javascript:|vbscript:|data:text\/html/i;
    for (const c of CASES) {
        const html = HolafChatMarkdown.toHtml(c.md);
        assert.strictEqual(dangerous.test(html), false,
            `« ${c.name} » : HTML dangereux détecté (${html.slice(0, 200)})`);
        // Tout lien produit est navigable SÛREMENT.
        for (const m of html.matchAll(/<a\s([^>]*)>/g)) {
            const attrs = m[1];
            assert.ok(/target="_blank"/.test(attrs), `« ${c.name} » : lien sans target=_blank`);
            assert.ok(/rel="noopener noreferrer"/.test(attrs), `« ${c.name} » : lien sans rel`);
            const href = (attrs.match(/href="([^"]*)"/) || [])[1] || "";
            assert.ok(HolafChatMarkdown.safeUrl(href) !== null,
                `« ${c.name} » : href non sûr rendu (${href})`);
        }
    }
    // Le corpus contient bien un lien ACCEPTÉ et un lien REFUSÉ (sinon les
    // invariants ci-dessus seraient vides).
    const accepted = CASES.filter((c) => /<a\s/.test(c.html)).length;
    const refused = CASES.filter((c) => c.md.includes("javascript:") && !/<a\s/.test(c.html)).length;
    assert.ok(accepted >= 1, `au moins un lien rendu (${accepted})`);
    assert.strictEqual(refused, 1, "le lien javascript: est rendu en TEXTE (aucune ancre)");
    // Cohérence de la copie pinnée : la brique livrée est bien celle du vendor.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.join(here, "vendor", "holaf", "holaf-chat-markdown.js"), "utf8");
    assert.ok(src.includes("const HolafChatMarkdown = Object.freeze({"), "brique vendorisée attendue");
    assert.ok(!/HolafChatMarkdown\.toHtml\s*=/.test(src), "pas de monkey-patch du rendu");
}
ok("(c) aucun HTML dangereux, tous les liens target=_blank + rel, href validés par safeUrl");

/* ════ (d) BATCHING INVISIBLE : tamponner les deltas ne change pas le flux ══ */
console.log("(d) Batching des deltas : HTML peint identique à un push par delta");
{
    // Blobby ne pousse plus le parseur à chaque delta : les deltas sont
    // TAMPONNÉS et poussés par `drain()` au moment de la peinture (donc au plus
    // une fois par BL_STREAM_RENDER_MIN_MS). Invariant vérifié ici : à CHAQUE
    // point de flux, l'HTML affiché (blocs stables rendus + résidu rendu « comme
    // final ») est identique à celui de l'ancien push par delta. Concaténer des
    // deltas ne doit RIEN changer — pas même un « \r\n » coupé entre deux.
    const PARSED = {
        liste_ouverte: "# Titre\n\nintro **gras**\n\n- puce 1\n- puce 2\n- puce 3\n- puce 4\n",
        code_ouvert: "```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n\nfin\n",
        tableau_ouvert: "| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n",
        paragraphe_ouvert: "ligne un\nligne deux\nligne trois\nligne quatre\n",
        mixte: "# t\n\npara\n\n> quote\n> suite\n\n---\n\n1. a\n2. b\n\n```py\nx = 1\n```\n",
        crlf: "# T\r\n\r\n- a\r\n- b\r\n\r\nfin\r\n",
    };
    // État affiché par le renderer : blocs rendus une fois + résidu « final ».
    const shown = (blocks, tail) => HolafChatMarkdown.renderBlocks(blocks)
        + (tail === "" ? "" : HolafChatMarkdown.toHtml(tail));
    let points = 0;
    for (const [name, text] of Object.entries(PARSED)) {
        for (const size of [1, 2, 3, 5, 7, 11]) {
            const deltas = [];
            for (let i = 0; i < text.length; i += size) deltas.push(text.slice(i, i + size));
            // Référence : un push par delta (ancien comportement).
            const ref = HolafChatMarkdown.createBlockParser();
            let refBlocks = [];
            const refStates = [];
            for (const d of deltas) {
                const step = ref.push(d);
                refBlocks = refBlocks.concat(step.blocks);
                refStates.push(shown(refBlocks, step.tail));
            }
            // Nouveau : lots de N deltas (N = ce qui tient dans une peinture).
            for (const batch of [2, 4, 8, 12, 24]) {
                const parser = HolafChatMarkdown.createBlockParser();
                let blocks = [], tail = "", buf = "", k = 0;
                for (const d of deltas) {
                    buf += d;
                    k += 1;
                    if (k % batch !== 0 && k !== deltas.length) continue;
                    const step = parser.push(buf);
                    buf = "";
                    blocks = blocks.concat(step.blocks);
                    tail = step.tail;
                    assert.strictEqual(shown(blocks, tail), refStates[k - 1],
                        `« ${name} » (tranche ${size}, lot ${batch}) : état de flux divergent au jeton ${k}`);
                    points += 1;
                }
            }
        }
    }
    assert.ok(points >= 700, `points de flux comparés (${points})`);
    ok(`(d) ${points} points de flux : tamponner les deltas (lots de 2 à 24) ne change pas un octet de l'HTML peint`);
}

/* ─────────────────────────────────────────────────────────────────────────
 * COMPORTEMENTS DÉGRADÉS CONNUS, VOLONTAIREMENT NON FIGÉS ICI
 * (un golden ne doit pas entériner un bug ; à traiter dans la brique) :
 *   * emphase TRIPLE « ***x*** » → `<strong>*x</strong>*` (gras + italique
 *     imbriqués non reconnus) ;
 *   * listes imbriquées (indentation), liens de référence `[x][1]`, HTML brut
 *     volontairement non interprété, blocs de code indentés : non supportés
 *     par la brique, documents dans son README ;
 *   * images markdown `![x](url)` : non rendues (Blobby n'a aucun `<img>`).
 * ───────────────────────────────────────────────────────────────────────── */

console.log(`\n✅ Chat Blobby — golden du rendu markdown : ${n} groupes d'assertions PASSENT (${CASES.length} fixtures figées)`);
process.exit(0);

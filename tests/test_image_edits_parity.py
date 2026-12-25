"""PARITÉ CROISÉE JS ↔ Python du rendu d'édition (PHASE B2 — LE LIVRABLE).

POURQUOI CE TEST EXISTE
    La brique ``holaf-image-editor`` (holaf-lib 0.1.0) est la nouvelle SOURCE DE
    VÉRITÉ du rendu d'une image éditée (``.edt``). Le remplacement des noyaux
    historiques côté serveur (``logic.apply_edits_to_image`` du pack, rendu web)
    est une phase ULTÉRIEURE : il ne doit avoir lieu qu'une fois PROUVÉ que
    Python et JS rendent la MÊME image, au LSB près. Ce fichier est cette preuve.

CE QU'IL VÉRIFIE, dans cet ordre
    1. la COPIE locale des fixtures est celle qu'émet ``holaf-parity-emit``
       (sha256 figé + ``--check`` quand node et holaf-lib sont là) — sans ce
       garde-fou, « faire passer Python » en retouchant la copie de la fixture
       serait indétectable (MUTANT M5) ;
    2. le module ``image_edits.py`` déclare EXACTEMENT le ``PARITY_SPEC`` de la
       fixture (arrondi, ordre, pivot, noyaux, tolérance 0 LSB) ;
    3. le rendu PYTHON des 220 cas reproduit les empreintes de sortie FIGÉES
       (aucun ``node`` requis : c'est le contrôle le plus fort, il ne dépend que
       du dépôt) ;
    4. le rendu PYTHON est comparé, octet par octet, au rendu de la BRIQUE
       VENDUE (``node --input-type=module``, import direct du fichier vendu) :
       si ``node`` manque, ce point est SKIP avec une raison EXPLICITE (jamais
       un succès silencieux) ;
    5. les DEUX copies Python (dépôts indépendants) sont identiques : sha256 figé
       ici, et comparaison octet par octet avec le dépôt voisin quand il est
       présent (MUTANT M8).

MESSAGE D'ÉCHEC : toujours NOMMÉ — cas, canal, index de pixel (x, y), valeur
attendue (référence JS) et valeur obtenue (Python). Jamais « mismatch ».

LIMITE ASSUMÉE : le dépôt voisin (ou ``node``) peut être absent (CI mono-dépôt) ;
les contrôles concernés passent alors en SKIP motivé, mais le contrôle (3) —
Python contre empreintes figées — reste TOUJOURS actif, et le sha256 figé des
fixtures et du module protège contre toute retouche locale.

FICHIER IDENTIQUE DANS LES DEUX HÔTES (web et pack) : les chemins sont DÉTECTÉS.
"""

import base64
import hashlib
import importlib.util
import json
import shutil
import subprocess
from pathlib import Path

import pytest

# ── Emplacements (DÉTECTÉS par remontée d'ancêtres : un seul fichier pour les deux hôtes) ──
_TESTS_DIR = Path(__file__).resolve().parent
_ANCESTORS = (_TESTS_DIR, *_TESTS_DIR.parents[:5])

def _first_existing(candidates):
    return next((p for p in candidates if p.is_file()), None)

#: Notre copie du module (web : backend/image_edits.py ; pack : paquet du pack).
MODULE_PATH = _first_existing(
    c for p in _ANCESTORS
    for c in (p / "image_edits.py", p / "holaf_image_viewer_backend" / "image_edits.py")
)
#: Brique VENDUE (web : frontend/vendor/holaf ; pack : js/vendor/holaf).
BRICK_PATH = _first_existing(
    p / sub / "vendor" / "holaf" / "holaf-image-editor.js"
    for p in _ANCESTORS for sub in ("frontend", "js")
)
#: Copie Python du dépôt VOISIN (les dépôts sont indépendants : le module est dupliqué).
PEER_MODULE = _first_existing(
    c for p in _ANCESTORS
    for c in (
        p / "ComfyUI-AI-Helper" / "holaf_image_viewer_backend" / "image_edits.py",
        p / "AI-Helper" / "backend" / "image_edits.py",
    )
    if c != MODULE_PATH
)
FIXTURES_DIR = _TESTS_DIR / "fixtures"
PARITY_FIXTURE = FIXTURES_DIR / "image-editor.parity.v1.json"
CONTROLS_FIXTURE = FIXTURES_DIR / "image-editor.controls.v1.json"
EMITTER = _first_existing(p / "holaf-lib" / "scripts" / "holaf-parity-emit.mjs" for p in _ANCESTORS)

# ── Empreintes FIGÉES (anti-dérive : à mettre à jour EN MÊME TEMPS que l'origine) ──
# 1) identité des DEUX copies Python (duplication assumée entre deux dépôts) :
MODULE_SHA256 = "e67e1f70cd087b0acdc66342952a94a2ad61f2671bc70e1425b5ee084a05157e"
# 2) fixtures copiées depuis holaf-lib/js/fixtures (émises par holaf-parity-emit) :
PARITY_FIXTURE_SHA256 = "1c56b898f5098a152c3a0dd00f9410ddd0b8903d6ed30fd107ac0db2b17ae26d"
CONTROLS_FIXTURE_SHA256 = "61f6e39f516684a84912c42ea726605952b63c33e2d3ffc32525b074e54e4b8a"

#: Familles d'effet (préfixe de nom de cas) → libellé de rapport.
FAMILIES = (
    ("id.", "identité"),
    ("z.", "tonal (1 type × 1 bande)"),
    ("combo.", "combinaisons de bandes / de contrôles"),
    ("s.", "spatial (blur, pixelate, vignette, sharpen)"),
    ("m.", "masque d'utilisateur + feather"),
    ("crop.", "recadrage"),
    ("edge.", "bornes 0 / 255"),
    ("alpha.", "alpha transporté"),
    ("full.", "pipeline complète (tonal + spatial + masque + crop)"),
)

CHANNEL_NAMES = ("R", "G", "B", "A")


# ── Chargement (une seule fois) ────────────────────────────────────────
def load_module():
    spec = importlib.util.spec_from_file_location("image_edits_under_test", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ie = load_module()


def _sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture(scope="module")
def fixture():
    assert PARITY_FIXTURE.is_file(), f"fixture de parité absente : {PARITY_FIXTURE}"
    return json.loads(PARITY_FIXTURE.read_text(encoding="utf-8"))


def case_masks(case):
    """Masques d'un cas au format attendu par ``image_edits.render``."""
    masks = {}
    for key, spec in (case.get("masks") or {}).items():
        masks[key] = {
            "gray": base64.b64decode(spec["gray_b64"]),
            "w": spec["w"],
            "h": spec["h"],
        }
    return masks


def render_case(case):
    """Rend un cas de fixture EN PYTHON (chemins : base64 → octets → tableau)."""
    pixels = base64.b64decode(case["pixels_b64"])
    out = ie.render(pixels, case["w"], case["h"], case["edits"], case_masks(case))
    return out["rgba"], out["w"], out["h"], out["warnings"]


# ═══════════════════════════════════════════════════════════════════════
# 1. GARDE-FOU ANTI-DÉRIVE : la COPIE des fixtures est bien celle émise
# ═══════════════════════════════════════════════════════════════════════


def test_fixture_copies_are_the_emitted_ones():
    """MUTANT M5 : retoucher la copie locale pour « faire passer » Python ⇒ ROUGE.

    Les deux fixtures sont des COPIES de ``holaf-lib/js/fixtures`` ; leur
    empreinte est figée ici (et non recalculée) : toute retouche à la main, dans
    l'un ou l'autre hôte, casse ce test en citant le fichier fautif.
    """
    checks = (
        (PARITY_FIXTURE, PARITY_FIXTURE_SHA256),
        (CONTROLS_FIXTURE, CONTROLS_FIXTURE_SHA256),
    )
    for path, expected in checks:
        assert path.is_file(), (
            f"fixture absente : {path} — la copier depuis holaf-lib avec "
            f"`node scripts/holaf-parity-emit.mjs --out {FIXTURES_DIR}`"
        )
        got = _sha256_file(path)
        assert got == expected, (
            f"ÉCART DE FIXTURE — {path.name} : sha256 {got} ≠ {expected} figé. "
            f"La copie a été modifiée à la main (ou la brique a évolué sans mettre à "
            f"jour la copie) : réémettre avec `node {EMITTER} --out {FIXTURES_DIR}`."
        )


def test_fixture_copy_passes_the_emitter_check():
    """Le contrôle ``--check`` de l'émetteur (recalcule tout) doit passer sur la copie."""
    if shutil.which("node") is None:
        pytest.skip("node introuvable : contrôle `holaf-parity-emit --check` non exécuté "
                    "(le sha256 figé ci-dessus reste, lui, actif)")
    if EMITTER is None:
        pytest.skip("holaf-lib absent (scripts/holaf-parity-emit.mjs introuvable) : contrôle "
                    "`--check` non exécuté (le sha256 figé ci-dessus reste, lui, actif)")
    completed = subprocess.run(
        ["node", str(EMITTER), "--check", str(FIXTURES_DIR)],
        capture_output=True, text=True, timeout=600,
    )
    assert completed.returncode == 0, (
        "dérive détectée par holaf-parity-emit --check sur "
        f"{FIXTURES_DIR} :\n{completed.stdout}\n{completed.stderr}"
    )


# ═══════════════════════════════════════════════════════════════════════
# 2. LA SPÉCIFICATION DÉCLARÉE PAR PYTHON EST CELLE DE LA BRIQUE
# ═══════════════════════════════════════════════════════════════════════


def test_declared_parity_spec_matches_the_brick(fixture):
    """``PARITY_SPEC`` Python == ``PARITY_SPEC`` sérialisé de la brique (champ par champ)."""
    expected = fixture["spec"]
    got = ie.PARITY_SPEC
    differences = {
        key: (got.get(key), expected.get(key))
        for key in set(got) | set(expected)
        if got.get(key) != expected.get(key)
    }
    assert differences == {}, f"PARITY_SPEC diverge sur : {differences}"
    assert fixture["tolerance"] == {"maxAbsDiff": 0, "unit": "LSB", "scope": "all cases"}
    assert got["tolerance"]["maxAbsDiff"] == 0
    assert got["structuralExceptions"] == []


def test_controls_fixture_matches_the_module():
    """Les bornes/codes/types déclarés par Python sont ceux de la fixture ``controls``."""
    controls = json.loads(CONTROLS_FIXTURE.read_text(encoding="utf-8"))
    assert controls["version"] == ie.VERSION
    assert controls["schemaVersion"] == ie.EDIT_SCHEMA_VERSION
    assert tuple(controls["zoneKeys"]) == ie.ZONE_KEYS
    assert tuple(controls["tonalTypes"]) == ie.TONAL_TYPES
    assert tuple(controls["spatialTypes"]) == ie.SPATIAL_TYPES
    assert controls["maskType"] == ie.MASK_TYPE
    assert controls["neutral"] == ie.NEUTRAL_VALUES
    assert controls["limits"] == ie.CONTROL_LIMITS
    assert tuple(controls["codes"]) == ie.VALIDATION_CODES
    assert controls["controls"] == list(ie.CONTROL_TYPES)


# ═══════════════════════════════════════════════════════════════════════
# 3. LE RENDU PYTHON REPRODUIT LES EMPREINTES FIGÉES (sans node)
# ═══════════════════════════════════════════════════════════════════════


def test_python_matches_every_frozen_digest(fixture):
    """220 cas : sha256 du rendu Python == ``expect.sha256`` figé par la brique.

    C'est le contrôle le plus FORT de la phase : il ne dépend ni de ``node`` ni
    du dépôt voisin, et il tombe sur TOUT écart de noyau (M1 poids de bande,
    M2 pixelate, M3 ordre du feather, M4 ordre du crop, M7 arrondi bancaire).
    """
    failures = []
    for case in fixture["cases"]:
        rgba, w, h, _warnings = render_case(case)
        digest = hashlib.sha256(bytes(rgba)).hexdigest()
        if digest != case["expect"]["sha256"]:
            failures.append(
                f"cas « {case['name']} » : empreinte {digest[:16]}… ≠ "
                f"{case['expect']['sha256'][:16]}… (attendu figé)"
            )
            continue
        if case["expect"].get("pixels_b64"):
            want = base64.b64decode(case["expect"]["pixels_b64"])
            if bytes(rgba) != want:
                failures.append(f"cas « {case['name']} » : pixels de sortie ≠ référence figée")
    assert failures == [], "ÉCARTS PYTHON ↔ RÉFÉRENCE FIGÉE :\n" + "\n".join(failures[:20])
    assert len(fixture["cases"]) == 220


# ═══════════════════════════════════════════════════════════════════════
# 4. PARITÉ OCTET PAR OCTET AVEC LA BRIQUE VENDUE (node requis)
# ═══════════════════════════════════════════════════════════════════════

#: Harnais Node : importe la brique VENDUE (jamais une copie de travail) et
#: rejoue les cas reçus en JSON. ``process.argv[1]`` = payload, ``[2]`` = brique.
NODE_HARNESS = """
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const brick = await import(pathToFileURL(process.argv[2]).href);
const cases = JSON.parse(readFileSync(process.argv[1], "utf8"));
const results = [];
for (const c of cases) {
    const pixels = new Uint8ClampedArray(Buffer.from(c.pixels_b64, "base64"));
    const masks = {};
    for (const key of Object.keys(c.masks || {})) {
        const m = c.masks[key];
        masks[key] = {
            gray: new Uint8ClampedArray(Buffer.from(m.gray_b64, "base64")),
            w: m.w,
            h: m.h,
        };
    }
    const res = brick.render(pixels, c.w, c.h, c.edits, { masks });
    results.push({
        name: c.name,
        w: res.w,
        h: res.h,
        rgba_b64: Buffer.from(res.rgba).toString("base64"),
        warnings: res.warnings.length,
    });
}
process.stdout.write(JSON.stringify(results));
"""


def _js_payload(fixture):
    """Charge utile JSON : ce que le harnais Node doit rejouer (aucune logique)."""
    payload = []
    for case in fixture["cases"]:
        entry = {
            "name": case["name"],
            "w": case["w"],
            "h": case["h"],
            "pixels_b64": case["pixels_b64"],
            "edits": case["edits"],
        }
        if case.get("masks"):
            entry["masks"] = case["masks"]
        payload.append(entry)
    return payload


def _render_with_brick(fixture, tmp_path):
    """Shell-out ``node --input-type=module`` sur la brique VENDUE."""
    payload_path = tmp_path / "parity-payload.json"
    payload_path.write_text(json.dumps(_js_payload(fixture)), encoding="utf-8")
    completed = subprocess.run(
        ["node", "--input-type=module", "-e", NODE_HARNESS, str(payload_path), str(BRICK_PATH)],
        capture_output=True, text=True, timeout=900, cwd=str(tmp_path),
    )
    assert completed.returncode == 0, (
        f"le harnais Node a échoué (code {completed.returncode}) sur {BRICK_PATH} :\n"
        f"{completed.stdout}\n{completed.stderr}"
    )
    return json.loads(completed.stdout)


def _family_of(name):
    for prefix, label in FAMILIES:
        if name.startswith(prefix):
            return label
    return "autre"


def test_parity_python_vs_vendored_brick(fixture, tmp_path):
    """0 LSB exigé sur les 220 cas ; rapport d'écart maximal PAR FAMILLE."""
    if shutil.which("node") is None:
        pytest.skip("node introuvable : la parité croisée JS ↔ Python n'a PAS été "
                    "vérifiée ici (seul le contrôle des empreintes figées a tourné)")
    if BRICK_PATH is None:
        pytest.fail(
            "brique vendue ABSENTE : cherchée sous "
            f"{[str(p) for p in _ANCESTORS]}/(frontend|js)/vendor/holaf/ — "
            "la propager par `scripts/holaf install imageeditor <dest>`, jamais à la main"
        )

    js_results = {entry["name"]: entry for entry in _render_with_brick(fixture, tmp_path)}
    worst = {label: 0 for _prefix, label in FAMILIES}
    counts = {label: 0 for _prefix, label in FAMILIES}
    failures = []

    for case in fixture["cases"]:
        name = case["name"]
        family = _family_of(name)
        counts[family] += 1
        entry = js_results.get(name)
        if entry is None:
            failures.append(f"cas « {name} » : ABSENT du rendu JS")
            continue
        expected = base64.b64decode(entry["rgba_b64"])          # référence JS
        got, got_w, got_h, _warnings = render_case(case)         # portage Python
        if (got_w, got_h) != (entry["w"], entry["h"]):
            failures.append(
                f"cas « {name} » : dimensions {got_w}×{got_h} (Python) ≠ "
                f"{entry['w']}×{entry['h']} (JS)"
            )
            continue
        if len(got) != len(expected):
            failures.append(
                f"cas « {name} » : {len(got)} octets (Python) ≠ {len(expected)} (JS)"
            )
            continue
        case_diff = 0
        for index in range(len(expected)):
            delta = abs(got[index] - expected[index])
            if delta == 0:
                continue
            case_diff = max(case_diff, delta)
            if len(failures) < 20:
                px = index // 4
                failures.append(
                    f"cas « {name} », canal {CHANNEL_NAMES[index % 4]}, "
                    f"pixel #{px} (x={px % case['w']}, y={px // case['w']}) : "
                    f"attendu (JS) {expected[index]}, obtenu (Python) {got[index]} "
                    f"— écart {delta} LSB"
                )
        worst[family] = max(worst[family], case_diff)

    tolerance = fixture["tolerance"]["maxAbsDiff"]
    report = ["", "  ── Écart maximal JS ↔ Python, par famille d'effet ──"]
    for _prefix, label in FAMILIES:
        report.append(
            f"     {label:<44} {counts[label]:>3} cas   écart max {worst[label]} LSB"
        )
    report.append(f"     {'TOTAL':<44} {len(fixture['cases']):>3} cas   "
                  f"tolérance {tolerance} LSB (PARITY_SPEC)")
    print("\n".join(report))

    assert failures == [], "PARITÉ CROISÉE ROMPUE :\n" + "\n".join(failures)
    assert max(worst.values()) <= tolerance, (
        f"écart maximal {max(worst.values())} LSB > tolérance {tolerance} LSB : {worst}"
    )


# ═══════════════════════════════════════════════════════════════════════
# 5. IDENTITÉ DES DEUX COPIES PYTHON (duplication entre dépôts indépendants)
# ═══════════════════════════════════════════════════════════════════════


def test_module_digest_is_pinned():
    """MUTANT M8 : une copie Python dérive ⇒ l'empreinte figée ne correspond plus.

    Le module est DUPLIQUÉ (les deux dépôts sont indépendants : pack ComfyUI et
    app Flask se déploient séparément, aucun paquet commun ne peut être importé
    des deux côtés). Cette empreinte est la MÊME dans les deux hôtes : elle
    épingle l'identité des copies sans dépendre de la présence du voisin.
    """
    got = _sha256_file(MODULE_PATH)
    assert got == MODULE_SHA256, (
        f"ÉCART D'IDENTITÉ — {MODULE_PATH} : sha256 {got} ≠ {MODULE_SHA256} figé. "
        "Les deux copies de image_edits.py (web et pack) doivent rester "
        "BYTE-IDENTIQUES : reporter la modification dans le dépôt voisin et "
        "mettre à jour MODULE_SHA256 dans les DEUX fichiers de test."
    )


def test_module_is_identical_to_the_peer_repository():
    """Comparaison octet par octet avec la copie du dépôt VOISIN (si présent)."""
    if PEER_MODULE is None or not PEER_MODULE.is_file():
        pytest.skip(f"dépôt voisin absent ({PEER_MODULE}) : comparaison d'identité "
                    f"réduite au sha256 figé (qui reste actif)")
    ours = MODULE_PATH.read_bytes()
    peer = PEER_MODULE.read_bytes()
    if ours != peer:
        ours_lines = ours.decode("utf-8").splitlines()
        peer_lines = peer.decode("utf-8").splitlines()
        first = next(
            (i for i, (a, b) in enumerate(zip(ours_lines, peer_lines)) if a != b),
            min(len(ours_lines), len(peer_lines)),
        )
        pytest.fail(
            f"COPIES PYTHON DIVERGENTES (MUTANT M8) : {MODULE_PATH} ≠ {PEER_MODULE} "
            f"— première ligne différente : {first + 1}\n"
            f"  ici  : {ours_lines[first] if first < len(ours_lines) else '<fin>'}\n"
            f"  voisin: {peer_lines[first] if first < len(peer_lines) else '<fin>'}"
        )


# ═══════════════════════════════════════════════════════════════════════
# 6. IDENTITÉ OCTET DES BRIQUES VENDÉES (3 hôtes) AVEC holaf-lib (P0)
# ═══════════════════════════════════════════════════════════════════════

#: Les trois hôtes qui vendent la brique (web front, web public, pack ComfyUI).
_VENDORED_RELPATHS = (
    "AI-Helper/frontend/vendor/holaf/holaf-image-editor.js",
    "AI-Helper/backend/public_web/vendor/holaf/holaf-image-editor.js",
    "ComfyUI-AI-Helper/js/vendor/holaf/holaf-image-editor.js",
)


def test_vendored_bricks_are_byte_identical_to_holaf_lib():
    """MUTANT M1 (P0) : une copie vendorée retouchée à la main ⇒ ROUGE.

    La brique ``holaf-image-editor`` est vendue dans TROIS emplacements (les
    deux hôtes web + le pack) ; seule ``holaf-lib/js/holaf-image-editor.js``
    fait foi (propagation par ``holaf-lib/scripts/holaf install imageeditor``).
    """
    lib = _first_existing(
        p / "holaf-lib" / "js" / "holaf-image-editor.js" for p in _ANCESTORS
    )
    if lib is None:
        pytest.skip("holaf-lib absent : identité octet de la brique vendorée non vérifiée")
    found = []
    for rel in _VENDORED_RELPATHS:
        p = _first_existing(anc / rel for anc in _ANCESTORS)
        if p is not None and p not in found:
            found.append(p)
    if BRICK_PATH is not None and BRICK_PATH not in found:
        found.append(BRICK_PATH)
    assert found, "aucune copie vendorée de holaf-image-editor.js trouvée"
    ref = lib.read_bytes()
    divergent = sorted(str(p) for p in found if p.read_bytes() != ref)
    assert divergent == [], (
        "COPIE VENDÉE DIVERGENTE (MUTANT M1) — doit être byte-identique à "
        f"{lib} (propagation par `scripts/holaf install imageeditor <dest>`, "
        f"jamais à la main) : {', '.join(divergent)}"
    )

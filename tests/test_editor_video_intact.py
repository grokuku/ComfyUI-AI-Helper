"""PHASE 5 de la bascule miniPaint — l'ancien éditeur d'IMAGE est éteint, la
VIDÉO reste entière.

Le panneau de l'éditeur ne porte plus l'ancienne UI d'édition d'image (liste de
contrôles, bouton d'ajout, case « comparaison ») : l'édition d'une image passe
par miniPaint (volet `image_viewer_minipaint.js`). En revanche, le chemin VIDÉO
reste EN SERVICE : cadence (FPS), interpolation IA (RIFE), rendu `.edt` et
réinitialisation, avec leurs routes côté pack.

Ce fichier verrouille, par la SOURCE (aucune app Flask, aucun réseau) :
  1. les routes VIDÉO / `.edt` restent enregistrées dans `__init__.py`
     (`load-edits`, `save-edits`, `delete-edits`, `process-video`,
     `rollback-video`) — les supprimer tuerait la vidéo ;
  2. les modules d'édition historique restent en place (`edit_renderer.py`,
     `image_edits.py`, `logic.apply_edits_to_image`) — le `.edt` hérité est
     toujours rendu ;
  3. le FRONT garde la section vidéo (slider FPS, case interpolation, listeners
     et appels `save-edits` / `process-video` / `delete-edits` /
     `rollback-video`) ;
  4. le panneau ne contient PLUS l'ancienne UI d'IMAGE (ni bouton d'ajout, ni
     liste de contrôles, ni case de comparaison) — le DOM est vérifié par
     `js/test_iv_editor_dom.mjs`, ici on épingle l'absence dans la source.

Usage : pytest (lancé depuis un répertoire neutre, `--import-mode=importlib`).
"""
from pathlib import Path

PACK_DIR = Path(__file__).resolve().parent.parent
INIT_SRC = (PACK_DIR / "__init__.py").read_text(encoding="utf-8")
EDITOR_SRC = (PACK_DIR / "js" / "image_viewer" / "image_viewer_editor.js").read_text(encoding="utf-8")
MINIPAINT_SRC = (PACK_DIR / "js" / "image_viewer" / "image_viewer_minipaint.js").read_text(encoding="utf-8")
BACKEND = PACK_DIR / "holaf_image_viewer_backend"


# ── 1. Routes vidéo / .edt toujours enregistrées ─────────────────────────

def test_video_and_edt_routes_still_registered():
    """Sans ces routes, la vidéo (FPS, RIFE, reset) et le `.edt` hérité meurent."""
    for needle in (
        '@routes.get("/holaf/images/load-edits")',
        '@routes.post("/holaf/images/save-edits")',
        '@routes.post("/holaf/images/delete-edits")',
        '@routes.post("/holaf/images/process-video")',
        '@routes.post("/holaf/images/rollback-video")',
        '@routes.post("/holaf/images/edits/reset-thumbnails")',
    ):
        assert needle in INIT_SRC, f"route retirée par erreur : {needle}"


def test_video_route_handlers_still_wired():
    """Chaque route vidéo appelle encore son handler, exporté par le paquet."""
    pkg_src = (BACKEND / "__init__.py").read_text(encoding="utf-8")
    for name in (
        "load_edits_route",
        "save_edits_route",
        "delete_edits_route",
        "process_video_route",
        "rollback_video_route",
    ):
        assert f"holaf_image_viewer_backend.{name}(r)" in INIT_SRC, f"handler débranché : {name}"
        # Exporté par le paquet (liste __all__) : le nom ne peut pas disparaître
        # sans casser l'import du module.
        assert f"'{name}'" in pkg_src or f'"{name}"' in pkg_src, (
            f"handler non exporté par holaf_image_viewer_backend : {name}"
        )


# ── 2. Modules d'édition historique conservés (.edt) ─────────────────────

def test_legacy_edt_renderer_kept():
    """`edit_renderer.py`, `image_edits.py` et `apply_edits_to_image` restent."""
    assert (BACKEND / "edit_renderer.py").is_file(), "edit_renderer.py supprimé"
    assert (BACKEND / "image_edits.py").is_file(), "image_edits.py supprimé"
    logic_src = (BACKEND / "logic.py").read_text(encoding="utf-8")
    assert "def apply_edits_to_image(" in logic_src, (
        "logic.apply_edits_to_image supprimé : le rendu « .edt » hérité serait cassé"
    )
    # Le rendu `.edt` est bien appelé par le module d'édition (chaîne vivante).
    image_edits_src = (BACKEND / "image_edits.py").read_text(encoding="utf-8")
    assert "apply_edits_to_image" in image_edits_src or "edit_renderer" in image_edits_src, (
        "image_edits.py ne rend plus les éditions « .edt »"
    )


# ── 3. Le front garde le chemin VIDÉO ────────────────────────────────────

def test_editor_front_keeps_video_section():
    for needle in (
        'id="holaf-editor-video-section"',
        'id="holaf-editor-fps-slider"',
        'id="holaf-editor-fps-input"',
        'id="holaf-editor-interpolate-check"',
        'id="holaf-editor-reset-btn"',
        "fs.addEventListener('input', e => setFps(e.target.value))",
        "ic.addEventListener('change', e => {",
    ):
        assert needle in EDITOR_SRC, f"contrôle vidéo retiré du panneau : {needle}"


def test_editor_front_keeps_video_network_calls():
    for needle in (
        "/holaf/images/load-edits?path_canon=",
        "'/holaf/images/save-edits'",
        "'/holaf/images/process-video'",
        "'/holaf/images/delete-edits'",
        "'/holaf/images/rollback-video'",
    ):
        assert needle in EDITOR_SRC, f"appel vidéo retiré de l'éditeur : {needle}"


def test_load_edits_is_video_only():
    """`load-edits` ne part QUE pour une vidéo LOCALE.

    Une image est éditée par miniPaint (fichier édité) ; en source serveur,
    `load-edits` est une route locale et la vidéo n'y est pas éditable →
    aucun appel `/holaf/images/*` en mode serveur.
    """
    assert "_isVideoImage(this.activeImage)" in EDITOR_SRC, (
        "l'éditeur doit garder le garde-fou vidéo avant load-edits"
    )
    assert "_usesLocalEditRoutes()" in EDITOR_SRC, (
        "l'éditeur doit refuser les routes locales en source serveur"
    )
    assert "!this._usesLocalEditRoutes() || !this._isVideoImage(this.activeImage)" in EDITOR_SRC, (
        "le garde-fou doit combiner source locale ET vidéo"
    )
    assert "EDITOR_VIDEO_FORMATS" in EDITOR_SRC, "liste des formats vidéo absente"


# ── 4. L'ancienne UI d'IMAGE a bien disparu du panneau ───────────────────

def test_old_image_ui_removed_from_panel():
    """Le panneau ne contient plus l'ancienne UI d'image (miniPaint la remplace)."""
    for needle in (
        'id="holaf-editor-add-btn"',
        'id="holaf-editor-controls-list"',
        'id="holaf-editor-compare-check"',
    ):
        assert needle not in EDITOR_SRC, f"ancienne UI d'image encore rendue : {needle}"
    # Le volet miniPaint, lui, est bien monté dans le panneau.
    assert 'id="holaf-editor-minipaint-host"' in EDITOR_SRC
    assert "MiniPaintTool.mount(mpHost, this.viewer)" in EDITOR_SRC


def test_minipaint_keeps_both_write_channels():
    """Le volet miniPaint garde le canal LOCAL et le canal DISTANT (phase 4)."""
    assert "caps.remoteEdition !== true" in MINIPAINT_SRC, "sélection du canal distant absente"
    assert "remote.saveEdition(" in MINIPAINT_SRC, "PUT /api/media/<id>/edition absent"
    assert "remote.resetEdition(" in MINIPAINT_SRC, "DELETE /api/media/<id>/edition absent"
    assert "EDITION_ENDPOINT" in MINIPAINT_SRC, "canal local /holaf/images/edition perdu"

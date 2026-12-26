# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Node autonome « AIH Image Canvas » (nodes/holaf_image_canvas.py) + sa logique
# (aih/node_image.py) + ses routes (/aih/node-image…).
#
# La node est un « mix » Resolution Preset v2 + Load Image + éditeur miniPaint,
# SANS aucun lien avec la galerie du site web : elle possède SON image dans
# ``<user_root>/data/node_images/img_<alnum>.png``.
#
# Ce que ce fichier verrouille :
#   1. REGISTRE : une seule clé ``AIHImageCanvas``, un seul fichier, display
#      unique, aucun alias legacy ;
#   2. INPUT_TYPES : bornes/défauts IDENTIQUES à la Resolution Preset v2
#      (réutilisation, pas recopie), ``resize_mode`` présent, et SURTOUT
#      AUCUN « Random » dans ``aspect_ratio`` (mutant X1) ;
#   3. RÉSOLUTION : ``target_size`` == ``HolafResolutionPresetV2.get_resolution``
#      (source unique), « Random » refusé ;
#   4. CONVERSION : ``scale`` / ``crop`` (centré) / ``letterbox`` (barres NOIRES)
#      — dimensions exactes, pixels de bord noirs, recadrage centré (X4) ;
#   5. VALIDATION : nom ``^[A-Za-z0-9_-]{1,64}\.png$`` + confinement (X8),
#      magie PNG, plafond d'octets, écriture atomique sans résidu ;
#   6. ROUTES : GET /size, GET image (403/404, conversion à la volée), POST
#      (conversion à la NOUVELLE résolution — X3, 400/413), DELETE, ordre
#      d'enregistrement (``/size`` avant ``{name}``) ;
#   7. EXÉCUTION : IMAGE ``[1,H,W,3]`` (valeurs), MASK ``1 - alpha`` ou zéros
#      (X7), erreur claire si l'image manque, conversion EN MÉMOIRE (X5),
#      ``execute()`` n'écrit JAMAIS, ``IS_CHANGED`` @classmethod qui change
#      avec revision / mtime / résolution (X6) ;
#   8. RÉPARATION DE WORKFLOW : le DOM widget ``aih_image_canvas_ui`` n'est PAS
#      un résidu legacy (X10), et le JS ne recopie aucune formule (X2).
#
# Contrôles négatifs par mutation : harnais HORS dépôt (copie du pack dans
# /tmp, restauration sha256 vérifiée, aucun résidu) — cf. livrable.
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
#         pytest tests/test_image_canvas.py

import ast
import asyncio
import io
import os
import re
import sys
import types
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
NODES_DIR = PACKAGE_DIR / "nodes"
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))
if str(NODES_DIR) not in sys.path:
    sys.path.insert(0, str(NODES_DIR))


# ── torch / folder_paths : absents du venv de dev (import HORS ComfyUI) ────
# Les nodes du pack importent torch (et ``holaf_node_helpers`` importe
# ``folder_paths``). On pose des stubs MINIMAUX **le temps de l'import**, puis
# on les RETIRE de sys.modules : un faux ``torch`` laissé en place ferait
# croire aux AUTRES fichiers de tests que le vrai est disponible (ils sautent
# leurs tests tenseur quand il manque). Les tenseurs sont simulés par numpy —
# ce qui suffit à vérifier forme ET valeurs.
_STUBBED = []
_ADDED_ATTRS = []


def _fake_torch_attrs():
    """Attributs minimaux d'un faux ``torch`` (tenseurs simulés par numpy)."""
    import numpy as _np

    class _FakeTensor:
        """Tenseur factice : enveloppe numpy (unsqueeze / shape / valeurs).

        Construit SANS argument, ``shape``/``ndim`` restent assignables :
        c'est ce qu'attendent les autres tests du pack qui posent
        ``tensor.shape = (...)`` sur un ``torch.Tensor()`` factice.
        """

        def __init__(self, array=None):
            if array is None:
                self._array = None
                self.shape = ()
                self.ndim = 0
            else:
                self._array = _np.asarray(array)
                self.shape = self._array.shape
                self.ndim = self._array.ndim

        def unsqueeze(self, dim):
            return _FakeTensor(_np.expand_dims(self._array, dim))

        def numpy(self):
            return self._array

        def __getitem__(self, item):
            return _FakeTensor(self._array[item])

    return {
        "Tensor": _FakeTensor,
        "from_numpy": lambda array: _FakeTensor(array),
        "zeros": lambda shape, **kwargs: _FakeTensor(_np.zeros(shape, dtype=_np.float32)),
    }


def _fake_folder_paths_attrs():
    return {
        "get_output_directory": lambda: "/tmp/comfy-output",
        "get_input_directory": lambda: "/tmp/comfy-input",
        "get_temp_directory": lambda: "/tmp/comfy-temp",
        "base_path": "/tmp/comfy",
    }


def _install_stub(name):
    """Installe (ou COMPLÈTE) un stub JETABLE ``torch`` / ``folder_paths``.

    Un autre fichier de tests a pu poser AVANT nous un stub minimal (seulement
    ``Tensor``) : on le complète plutôt que de le remplacer — un module déjà
    importé (``holaf_node_helpers``) en garde une référence, et deux classes
    ``Tensor`` différentes feraient échouer les ``isinstance`` des autres tests.
    Un VRAI torch possède déjà ces attributs : on n'y touche pas.
    """
    module = sys.modules.get(name)
    if module is None:
        try:
            __import__(name)
            return
        except ImportError:
            pass
        module = types.ModuleType(name)
        sys.modules[name] = module
        _STUBBED.append(name)
    attrs = _fake_torch_attrs() if name == "torch" else _fake_folder_paths_attrs()
    for attr, value in attrs.items():
        if not hasattr(module, attr):
            setattr(module, attr, value)
            _ADDED_ATTRS.append((module, attr))


def _load_pack_modules():
    """Importe les modules du pack (stubs torch/folder_paths JETABLES).

    Returns:
        dict: modules importés + ``_restore`` (à appeler après le test).
    """
    import importlib

    _install_stub("torch")
    _install_stub("folder_paths")
    stub_torch = sys.modules["torch"]
    restore = []
    # ``holaf_node_helpers`` a pu être importé PLUS TÔT dans ce process avec un
    # autre stub ``torch`` (celui d'un autre fichier de tests) : ses fonctions
    # (``pil_to_tensor``) lisent le module global, on le rebranche sur le nôtre
    # le temps du test — sinon ``torch.from_numpy`` manquerait.
    for name in ("holaf_node_helpers", "nodes.holaf_node_helpers"):
        helpers = sys.modules.get(name)
        if helpers is not None and getattr(helpers, "torch", None) is not stub_torch:
            restore.append((helpers, helpers.torch))
            helpers.torch = stub_torch
    try:
        modules = {
            "node_image": importlib.import_module("aih.node_image"),
            "routes": importlib.import_module("aih.routes"),
            "preset_v2": importlib.import_module("nodes.holaf_resolution_preset_v2"),
            "node": importlib.import_module("nodes.holaf_image_canvas"),
        }
    finally:
        for name in _STUBBED:
            sys.modules.pop(name, None)
        _STUBBED.clear()

    def _restore():
        for module, previous in restore:
            module.torch = previous
        for module, attr in _ADDED_ATTRS:
            try:
                delattr(module, attr)
            except AttributeError:  # pragma: no cover - déjà retiré
                pass
        _ADDED_ATTRS.clear()

    modules["_restore"] = _restore
    return modules


import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

pytest.importorskip("aiohttp")
from aiohttp import FormData, web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import holaf_user_paths  # noqa: E402
from aih import repair_workflow as RW  # noqa: E402

# Remplis par la fixture de module ci-dessous (jamais à l'import du fichier).
NI = None
NODE = None
V2 = None
aih_routes = None


@pytest.fixture(scope="module", autouse=True)
def _pack_modules():
    """Charge les modules du pack une seule fois (stubs retirés aussitôt)."""
    global NI, NODE, V2, aih_routes
    modules = _load_pack_modules()
    NI = modules["node_image"]
    aih_routes = modules["routes"]
    V2 = modules["preset_v2"]
    NODE = modules["node"]
    try:
        yield modules
    finally:
        modules["_restore"]()


# ── Isolation : RIEN n'est écrit dans le pack ────────────────────────────

@pytest.fixture()
def user_root(tmp_path, monkeypatch):
    """Racine utilisateur ISOLÉE (AIH_USER_ROOT) — aucun fichier dans le pack.

    ``AIH_SKIP_USER_MIGRATION`` (posé par conftest/run_tests.sh) est retiré le
    temps du test : sans lui ``holaf_user_paths.user_layout_adopted()`` est
    faux et ``resolved_node_images()`` retomberait sur un chemin DANS le pack.
    """
    monkeypatch.setenv("AIH_USER_ROOT", str(tmp_path))
    monkeypatch.delenv("AIH_SKIP_USER_MIGRATION", raising=False)
    monkeypatch.setattr(holaf_user_paths, "PACK_ROOT", str(tmp_path / "pack"))
    return tmp_path


def _png_bytes(width, height, color=(10, 20, 30), mode="RGB", alpha=None):
    fill = color if alpha is None else tuple(color) + (alpha,)
    image = Image.new(mode, (width, height), fill)
    return NI.png_bytes(image)


def _decode(data):
    return Image.open(io.BytesIO(data))


# ══════════════════ 1. Registre ComfyUI ══════════════════════════════════

class TestRegistration:
    def test_one_key_one_file(self):
        assert NODE.NODE_CLASS_MAPPINGS == {"AIHImageCanvas": NODE.AIHImageCanvas}
        assert NODE.NODE_DISPLAY_NAME_MAPPINGS == {"AIHImageCanvas": "AIH Image Canvas"}

    def test_no_legacy_alias(self):
        # La liste des 34 alias supprimés vit dans tests/test_node_registration_unique.py
        # (le test global y veille) : aucune clé de cette node ne doit y figurer.
        source = (PACKAGE_DIR / "tests" / "test_node_registration_unique.py").read_text(
            encoding="utf-8")
        assert '"AIHImageCanvas"' not in source
        assert not any(key.startswith("HolafImage") for key in NODE.NODE_CLASS_MAPPINGS)

    def test_category_and_outputs(self):
        cls = NODE.AIHImageCanvas
        assert cls.CATEGORY == "AIH/Image"
        assert cls.RETURN_TYPES == ("IMAGE", "MASK")
        assert cls.OUTPUT_NODE is False
        assert cls.FUNCTION == "execute"
        assert callable(getattr(cls, "execute"))
        # DESCRIPTION en français (docstring utilisateur côté ComfyUI).
        assert "canvas" in cls.DESCRIPTION.lower()
        assert "galerie" in cls.DESCRIPTION.lower()

    def test_every_class_hook_is_a_classmethod(self):
        """IS_CHANGED est appelé sur la CLASSE par ComfyUI (test pack dédié)."""
        tree = ast.parse(Path(__file__).read_text(encoding="utf-8"))
        assert tree  # garde-fou : le fichier de test est lisible
        source = (NODES_DIR / "holaf_image_canvas.py").read_text(encoding="utf-8")
        cls_node = next(
            node for node in ast.parse(source).body
            if isinstance(node, ast.ClassDef) and node.name == "AIHImageCanvas"
        )
        hooks = [
            node for node in cls_node.body
            if isinstance(node, ast.FunctionDef) and node.name == "IS_CHANGED"
        ]
        assert len(hooks) == 1
        decorators = [
            d.id for d in hooks[0].decorator_list if isinstance(d, ast.Name)
        ]
        assert "classmethod" in decorators


# ══════════════════ 2. INPUT_TYPES ══════════════════════════════════════

class TestInputTypes:
    @staticmethod
    def _required():
        return NODE.AIHImageCanvas.INPUT_TYPES()["required"]

    @staticmethod
    def _v2_required():
        """Widgets de la Resolution Preset v2 (référence des types/bornes)."""
        return V2.HolafResolutionPresetV2.INPUT_TYPES()["required"]

    def test_resolution_widgets_identical_to_v2(self):
        ours = self._required()
        theirs = self._v2_required()
        for name in ("model_type", "use_hd", "megapixels", "multiple_of", "orientation"):
            assert ours[name] == theirs[name], f"{name} doit être IDENTIQUE à la v2"

    def test_megapixels_bounds(self):
        bounds = self._required()["megapixels"][1]
        assert self._required()["megapixels"][0] == "FLOAT"
        assert bounds["default"] == 2.50
        assert bounds["min"] == 0.25
        assert bounds["max"] == 64.00
        assert bounds["step"] == 0.01
        assert bounds["round"] == 0.01

    def test_multiple_of_options(self):
        assert self._required()["multiple_of"][0] == [8, 16, 32, 64]
        assert self._required()["multiple_of"][1]["default"] == 16

    def test_aspect_ratio_has_no_random(self):
        """MUTANT X1 : « Random » ne doit JAMAIS être proposé par cette node."""
        options = self._required()["aspect_ratio"][0]
        assert options == ["9:16", "2:3", "3:4", "4:5", "1:1"]
        assert "Random" not in options

    def test_aspect_ratio_default_kept_from_v2(self):
        assert self._required()["aspect_ratio"][1]["default"] == (
            self._v2_required()["aspect_ratio"][1]["default"]
        )

    def test_resize_mode_combo(self):
        spec = self._required()["resize_mode"]
        assert spec[0] == ["letterbox", "crop", "scale"]
        assert spec[1]["default"] == "letterbox"

    def test_image_file_and_revision_are_plain_widgets(self):
        assert self._required()["image_file"][0] == "STRING"
        assert self._required()["image_file"][1]["default"] == ""
        assert self._required()["revision"][0] == "INT"
        assert self._required()["revision"][1]["default"] == 0

    def test_orientation_default_portrait(self):
        assert self._required()["orientation"] == ("BOOLEAN", {"default": False})


# ══════════════════ 3. Résolution cible (source unique) ═════════════════

class TestTargetSize:
    @pytest.mark.parametrize("model_type,use_hd,megapixels,multiple_of,ratio,orientation", [
        ("SDXL", False, 2.5, 16, "3:4", False),
        ("SDXL", False, 2.5, 16, "3:4", True),
        ("SD1.5", False, 2.5, 16, "1:1", False),
        ("FLUX", False, 2.5, 16, "9:16", False),
        ("FLUX", True, 2.5, 16, "9:16", False),
        ("Megapixels", False, 2.5, 16, "9:16", True),
        ("Megapixels", False, 34.0, 64, "2:3", False),
        ("Megapixels", False, 0.25, 8, "4:5", True),
        ("Qwen", False, 2.5, 16, "1:1", False),
        ("Z-Image", True, 2.5, 32, "3:4", True),
    ])
    def test_equals_the_v2_oracle(self, model_type, use_hd, megapixels, multiple_of,
                                  ratio, orientation):
        expected = V2.HolafResolutionPresetV2().get_resolution(
            model_type, use_hd, megapixels, multiple_of, ratio, orientation, False, None
        )[:2]
        got = NI.target_size(model_type, use_hd, megapixels, multiple_of, ratio, orientation)
        assert got == expected

    def test_random_is_refused(self):
        """MUTANT X1 (côté calcul) : « Random » n'a aucune résolution stable."""
        with pytest.raises(NI.NodeImageError) as excinfo:
            NI.target_size("SDXL", False, 2.5, 16, "Random", False)
        assert "aspect_ratio" in str(excinfo.value)

    def test_ratio_options_are_the_five_ratios(self):
        assert NI.ratio_options() == list(V2.FIVE_RATIOS)
        assert "Random" not in NI.ratio_options()

    def test_parse_params_defaults_match_widgets(self):
        params = NI.parse_resolution_params({})
        assert params == {
            "model_type": "SDXL",
            "use_hd": False,
            "megapixels": 2.5,
            "multiple_of": 16,
            "aspect_ratio": "3:4",
            "orientation": False,
        }

    def test_parse_params_coercion(self):
        params = NI.parse_resolution_params({
            "model_type": "Megapixels",
            "use_hd": "true",
            "megapixels": "4",
            "multiple_of": "32",
            "aspect_ratio": "1:1",
            "orientation": "1",
        })
        assert params["model_type"] == "Megapixels"
        assert params["use_hd"] is True
        assert params["megapixels"] == 4.0
        assert params["multiple_of"] == 32
        assert params["aspect_ratio"] == "1:1"
        assert params["orientation"] is True

    @pytest.mark.parametrize("query", [
        {"megapixels": "beaucoup"},
        {"multiple_of": "x"},
        {"use_hd": "peut-être"},
        {"orientation": "42"},
    ])
    def test_parse_params_rejects_garbage(self, query):
        with pytest.raises(NI.NodeImageError):
            NI.parse_resolution_params(query)

    def test_parse_resize_mode(self):
        assert NI.parse_resize_mode(None) == "letterbox"
        assert NI.parse_resize_mode("CROP") == "crop"
        with pytest.raises(NI.NodeImageError):
            NI.parse_resize_mode("stretch")


# ══════════════════ 4. Conversion (scale / crop / letterbox) ════════════

class TestConversion:
    def test_scale_fills_the_target(self):
        source = Image.new("RGB", (100, 50), (200, 10, 10))
        out = NI.convert(source, 80, 80, "scale")
        assert out.size == (80, 80)
        assert out.getpixel((0, 0)) == (200, 10, 10)
        assert out.getpixel((79, 79)) == (200, 10, 10)

    def test_letterbox_has_black_bars(self):
        """MUTANT X4 : les barres doivent être NOIRES (et l'image centrée)."""
        source = Image.new("RGB", (100, 50), (200, 10, 10))
        out = NI.convert(source, 80, 80, "letterbox")
        assert out.size == (80, 80)
        # 100×50 → 80×40 : 20 px de barres en haut ET en bas.
        assert out.getpixel((40, 0)) == (0, 0, 0)
        assert out.getpixel((40, 19)) == (0, 0, 0)
        assert out.getpixel((40, 20)) == (200, 10, 10)
        assert out.getpixel((40, 59)) == (200, 10, 10)
        assert out.getpixel((40, 60)) == (0, 0, 0)
        assert out.getpixel((40, 79)) == (0, 0, 0)

    def test_letterbox_never_upscales(self):
        source = Image.new("RGB", (20, 20), (0, 255, 0))
        out = NI.convert(source, 100, 100, "letterbox")
        assert out.size == (100, 100)
        assert out.getpixel((10, 10)) == (0, 0, 0)      # barre gauche
        assert out.getpixel((50, 50)) == (0, 255, 0)    # image centrée
        assert out.getpixel((90, 90)) == (0, 0, 0)

    def test_crop_is_centered(self):
        """MUTANT X4 : le recadrage ne doit pas être décalé."""
        source = Image.new("RGB", (100, 50), (0, 0, 255))
        # Bande centrale rouge : 20 px de large au milieu.
        source.paste(Image.new("RGB", (20, 50), (255, 0, 0)), (40, 0))
        out = NI.convert(source, 50, 50, "crop")
        assert out.size == (50, 50)
        assert out.getpixel((0, 25)) == (0, 0, 255)     # bord gauche : bleu
        assert out.getpixel((25, 25)) == (255, 0, 0)    # centre : rouge
        assert out.getpixel((49, 25)) == (0, 0, 255)    # bord droit : bleu

    def test_crop_keeps_the_center_of_a_taller_source(self):
        source = Image.new("RGB", (50, 100), (0, 0, 255))
        source.paste(Image.new("RGB", (50, 20), (255, 0, 0)), (0, 40))
        out = NI.convert(source, 50, 50, "crop")
        assert out.getpixel((25, 0)) == (0, 0, 255)
        assert out.getpixel((25, 25)) == (255, 0, 0)
        assert out.getpixel((25, 49)) == (0, 0, 255)

    def test_rgba_alpha_is_composited_in_letterbox(self):
        source = Image.new("RGBA", (40, 40), (0, 255, 0, 255))
        out = NI.convert(source, 100, 100, "letterbox")
        assert out.mode == "RGB"           # bords opaques noirs
        assert out.getpixel((0, 0)) == (0, 0, 0)
        assert out.getpixel((50, 50)) == (0, 255, 0)

    def test_same_size_is_a_no_op(self):
        source = Image.new("RGB", (64, 48), (7, 8, 9))
        out = NI.convert(source, 64, 48, "scale")
        assert out.size == (64, 48)
        assert out.getpixel((0, 0)) == (7, 8, 9)

    def test_invalid_mode_and_size(self):
        source = Image.new("RGB", (10, 10), (0, 0, 0))
        with pytest.raises(NI.NodeImageError):
            NI.convert(source, 10, 10, "stretch")
        with pytest.raises(NI.NodeImageError):
            NI.convert(source, 0, 10, "scale")


# ══════════════════ 5. Validation & stockage ════════════════════════════

class TestValidationAndStorage:
    def test_valid_names(self):
        for name in ("img_ab12.png", "a.png", "A-B_c9.png", "x" * 60 + ".png"):
            assert NI.is_valid_name(name), name

    @pytest.mark.parametrize("name", [
        "", "img_ab12.PNG", "img_ab12.pngx", "/abs/img_ab.png", "img/ab.png",
        "img\\ab.png", "../img_ab.png", "..png", "img ab.png", "img.ä.png",
        "a" * 65 + ".png", ".png", "img_ab.png/..",
    ])
    def test_invalid_names(self, name):
        assert not NI.is_valid_name(name)
        with pytest.raises(NI.InvalidName):
            NI.validate_name(name)

    def test_path_is_confined(self, user_root):
        """MUTANT X8 : aucun nom ne peut sortir du dossier node_images."""
        path = NI.path_for("img_ab12.png")
        assert os.path.dirname(path) == os.path.realpath(NI.node_images_dir())
        for name in ("../evil.png", "..%2fevil.png", "/etc/passwd", "sub/img.png"):
            with pytest.raises(NI.InvalidName):
                NI.path_for(name)

    def test_symlink_cannot_escape(self, user_root):
        base = Path(NI.node_images_dir())
        base.mkdir(parents=True, exist_ok=True)
        outside = user_root / "dehors.png"
        outside.write_bytes(_png_bytes(4, 4))
        link = base / "img_lien.png"
        try:
            link.symlink_to(outside)
        except (OSError, NotImplementedError):  # pragma: no cover
            pytest.skip("liens symboliques indisponibles")
        with pytest.raises(NI.InvalidName):
            NI.path_for("img_lien.png")

    def test_node_images_dir_is_under_user_root(self, user_root):
        assert NI.node_images_dir() == str(user_root / "data" / "node_images")

    def test_png_magic_is_checked(self):
        NI.check_png_magic(_png_bytes(4, 4))
        with pytest.raises(NI.InvalidImage):
            NI.check_png_magic(b"GIF89a....")
        with pytest.raises(NI.InvalidImage):
            NI.load_image_bytes(b"pas une image du tout")

    def test_pixel_bomb_is_refused(self, user_root):
        # Dimensions déclarées énormes : refus AVANT tout chargement mémoire.
        with pytest.raises(NI.InvalidImage) as excinfo:
            NI._check_dimensions((NI.MAX_SIDE + 1, 10))
        assert "trop grande" in str(excinfo.value)
        with pytest.raises(NI.InvalidImage):
            NI._check_dimensions((0, 10))
        # Une image réelle aux dimensions démesurées est refusée à l'ouverture.
        original = NI.MAX_SIDE
        try:
            NI.MAX_SIDE = 4
            path = NI.path_for("img_bombe.png")
            NI.write_atomic(path, _png_bytes(8, 8))
            with pytest.raises(NI.InvalidImage):
                NI.load_image(path)
        finally:
            NI.MAX_SIDE = original

    def test_write_atomic_leaves_no_temp_file(self, user_root):
        path = NI.path_for("img_atom.png")
        NI.write_atomic(path, _png_bytes(8, 8))
        assert os.path.isfile(path)
        leftovers = [f for f in os.listdir(os.path.dirname(path)) if ".tmp" in f]
        assert leftovers == [], f"résidus d'écriture : {leftovers}"

    def test_write_atomic_replaces_content(self, user_root):
        path = NI.path_for("img_repl.png")
        NI.write_atomic(path, _png_bytes(8, 8, (1, 2, 3)))
        NI.write_atomic(path, _png_bytes(8, 8, (9, 8, 7)))
        assert _decode(Path(path).read_bytes()).getpixel((0, 0)) == (9, 8, 7)

    def test_max_bytes_default_and_env(self, monkeypatch):
        monkeypatch.delenv(NI.ENV_MAX_BYTES, raising=False)
        assert NI.max_bytes() == 64 * 1024 * 1024
        monkeypatch.setenv(NI.ENV_MAX_BYTES, "1048576")
        assert NI.max_bytes() == 1048576
        monkeypatch.setenv(NI.ENV_MAX_BYTES, "n'importe quoi")
        assert NI.max_bytes() == 64 * 1024 * 1024
        monkeypatch.setenv(NI.ENV_MAX_BYTES, "1")
        assert NI.max_bytes() == NI.MIN_MAX_BYTES


# ══════════════════ 6. Routes HTTP (/aih/node-image…) ══════════════════

class _Recorder:
    """Reproduit ``_RecordingRoutes`` de aih/routes.py (get/post/delete)."""

    def __init__(self, table, journal):
        self._table = table
        self._journal = journal

    def get(self, path):
        self._journal.append(("GET", path))
        return self._table.get(path)

    def post(self, path):
        self._journal.append(("POST", path))
        return self._table.post(path)

    def delete(self, path):
        self._journal.append(("DELETE", path))
        return self._table.delete(path)


def _build_app():
    routes = web.RouteTableDef()
    total = aih_routes._register_node_image_group(_Recorder(routes, []))
    assert total == 4
    application = web.Application()
    application.add_routes(routes)
    return application


def _run(build_app, scenario):
    async def runner():
        client = TestClient(TestServer(build_app()))
        await client.start_server()
        try:
            return await scenario(client)
        finally:
            await client.close()

    return asyncio.run(runner())


@pytest.fixture()
def node_image_app(user_root):
    """Fabrique d'app (groupe « node-image » réel, stockage isolé).

    ⚠️ Le fixture ne s'appelle PAS ``app`` (pytest-flask en réclame un).
    """
    return _build_app


def _post_png(client, name, data, **fields):
    form = FormData()
    form.add_field("name", name)
    form.add_field("data", data, filename=name, content_type="image/png")
    for key, value in fields.items():
        form.add_field(key, str(value))
    return client.post("/aih/node-image", data=form)


class TestRoutes:
    def test_group_registers_four_routes_in_order(self, user_root):
        routes = web.RouteTableDef()
        journal = []
        total = aih_routes._register_node_image_group(_Recorder(routes, journal))
        assert total == 4
        # ``/size`` AVANT ``{name}`` : sinon le motif catch-all… le capterait.
        assert journal == [
            ("GET", "/aih/node-image/size"),
            ("GET", "/aih/node-image/{name}"),
            ("POST", "/aih/node-image"),
            ("DELETE", "/aih/node-image/{name}"),
        ]

    def test_register_wires_the_group(self):
        tree = ast.parse((PACKAGE_DIR / "aih" / "routes.py").read_text(encoding="utf-8"))
        register = next(
            node for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == "register"
        )
        calls = []
        for node in ast.walk(register):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) \
                    and node.func.id == "_safe":
                calls.append(tuple(a.value for a in node.args if isinstance(a, ast.Constant)))
        assert ("node-image",) in calls

    def test_size_route_returns_target(self, node_image_app):
        async def scenario(client):
            response = await client.get(
                "/aih/node-image/size?model_type=SDXL&use_hd=false&megapixels=2.5"
                "&multiple_of=16&aspect_ratio=3:4&orientation=false")
            return response.status, await response.json(), dict(response.headers)

        status, payload, headers = _run(node_image_app, scenario)
        assert status == 200
        assert payload == {"width": 896, "height": 1152}
        assert payload == dict(zip(("width", "height"), NI.target_size(
            "SDXL", False, 2.5, 16, "3:4", False)))
        assert headers.get("Cache-Control") == "no-store"

    def test_size_route_refuses_random(self, node_image_app):
        async def scenario(client):
            response = await client.get("/aih/node-image/size?aspect_ratio=Random")
            return response.status, await response.json()

        status, payload = _run(node_image_app, scenario)
        assert status == 400
        assert "aspect_ratio" in payload["error"]

    def test_get_image_404_when_missing(self, node_image_app):
        async def scenario(client):
            response = await client.get("/aih/node-image/img_absent.png")
            return response.status

        assert _run(node_image_app, scenario) == 404

    @pytest.mark.parametrize("path", [
        "/aih/node-image/..%2fsecret.png",
        "/aih/node-image/img%2f..%2f..%2fsecret.png",
        "/aih/node-image/img%5c..%5csecret.png",
        "/aih/node-image/img%20space.png",
        "/aih/node-image/pas_une_image.jpg",
    ])
    def test_get_image_403_on_invalid_name(self, node_image_app, path):
        async def scenario(client):
            response = await client.get(path)
            return response.status, await response.text()

        status, body = _run(node_image_app, scenario)
        assert status == 403, f"{path} → {status}"
        assert "secret" not in body or "refus" in body

    def test_post_saves_at_target_resolution(self, node_image_app, user_root):
        """MUTANT X3 : l'image est enregistrée À LA NOUVELLE résolution."""
        async def scenario(client):
            response = await _post_png(
                client, "img_save.png", _png_bytes(64, 64, (200, 10, 10)),
                w=100, h=50, mode="letterbox")
            payload = await response.json()
            stored = NI.path_for("img_save.png")
            return response.status, payload, stored

        status, payload, stored = _run(node_image_app, scenario)
        assert status == 200
        assert payload["name"] == "img_save.png"
        assert (payload["width"], payload["height"]) == (100, 50)
        assert payload["rev"] > 0
        image = _decode(Path(stored).read_bytes())
        assert image.size == (100, 50), "l'ancienne résolution ne doit pas être conservée"
        # 64×64 → letterbox 100×50 : barres noires à gauche et à droite.
        assert image.getpixel((0, 25)) == (0, 0, 0)
        assert image.getpixel((50, 25)) == (200, 10, 10)

    def test_post_without_target_keeps_dimensions(self, node_image_app):
        async def scenario(client):
            response = await _post_png(client, "img_raw.png", _png_bytes(32, 24))
            return response.status, await response.json()

        status, payload = _run(node_image_app, scenario)
        assert status == 200
        assert (payload["width"], payload["height"]) == (32, 24)

    def test_post_rejects_invalid_name(self, node_image_app, user_root):
        async def scenario(client):
            response = await _post_png(client, "../evil.png", _png_bytes(8, 8))
            return response.status, await response.json()

        status, payload = _run(node_image_app, scenario)
        assert status == 403
        assert "refus" in payload["error"] or "invalide" in payload["error"]
        assert not (user_root / "evil.png").exists()
        assert not (user_root / "data" / "evil.png").exists()

    def test_post_rejects_non_png(self, node_image_app):
        async def scenario(client):
            response = await _post_png(client, "img_pas.png", b"GIF89a-not-a-png")
            return response.status, await response.json()

        status, payload = _run(node_image_app, scenario)
        assert status == 400
        assert "PNG" in payload["error"]

    def test_post_rejects_wrong_content_type(self, node_image_app):
        async def scenario(client):
            response = await client.post("/aih/node-image", json={"name": "img_x.png"})
            return response.status

        assert _run(node_image_app, scenario) == 400

    def test_post_413_above_cap(self, node_image_app, monkeypatch):
        monkeypatch.setenv(NI.ENV_MAX_BYTES, str(NI.MIN_MAX_BYTES))
        noisy = Image.fromarray(
            (np.random.rand(200, 200, 3) * 255).astype("uint8"), mode="RGB")
        payload = NI.png_bytes(noisy)
        assert len(payload) > NI.MIN_MAX_BYTES

        async def scenario(client):
            response = await _post_png(client, "img_big.png", payload)
            # Le serveur reste utilisable après un refus (aucun corps résiduel).
            after = await client.get("/aih/node-image/size")
            return response.status, await response.json(), after.status

        status, body, after_status = _run(node_image_app, scenario)
        assert status == 413
        assert "volumineuse" in body["error"]
        assert after_status == 200
        assert not NI.exists("img_big.png")

    def test_get_applies_conversion(self, node_image_app):
        async def scenario(client):
            await _post_png(client, "img_conv.png", _png_bytes(40, 40, (0, 128, 0)))
            response = await client.get("/aih/node-image/img_conv.png?w=80&h=80&mode=crop&rev=3")
            body = await response.read()
            return response.status, dict(response.headers), body

        status, headers, body = _run(node_image_app, scenario)
        assert status == 200
        assert headers.get("Content-Type", "").startswith("image/png")
        assert headers.get("Cache-Control") == "no-store"
        assert _decode(body).size == (80, 80)

    def test_get_raw_without_params(self, node_image_app):
        async def scenario(client):
            await _post_png(client, "img_raw2.png", _png_bytes(30, 20, (5, 5, 5)))
            response = await client.get("/aih/node-image/img_raw2.png?rev=1")
            return response.status, await response.read()

        status, body = _run(node_image_app, scenario)
        assert status == 200
        assert _decode(body).size == (30, 20)

    def test_get_refuses_invalid_mode(self, node_image_app):
        async def scenario(client):
            await _post_png(client, "img_mode.png", _png_bytes(16, 16))
            response = await client.get("/aih/node-image/img_mode.png?w=10&h=10&mode=stretch")
            return response.status, await response.json()

        status, payload = _run(node_image_app, scenario)
        assert status == 400
        assert "mode" in payload["error"]

    def test_delete_then_404(self, node_image_app):
        async def scenario(client):
            await _post_png(client, "img_del.png", _png_bytes(8, 8))
            first = await client.delete("/aih/node-image/img_del.png")
            first_body = await first.json()
            second = await client.delete("/aih/node-image/img_del.png")
            return first.status, first_body, second.status

        status, body, second_status = _run(node_image_app, scenario)
        assert status == 200
        assert body == {"deleted": True, "name": "img_del.png"}
        assert second_status == 404

    def test_delete_refuses_invalid_name(self, node_image_app):
        async def scenario(client):
            response = await client.delete("/aih/node-image/..%2fimg.png")
            return response.status

        assert _run(node_image_app, scenario) == 403


# ══════════════════ 7. Exécution de la node ═════════════════════════════

class TestNodeExecution:
    @staticmethod
    def _write(name, width, height, color=(10, 20, 30), alpha=None):
        mode = "RGBA" if alpha is not None else "RGB"
        path = NI.path_for(name)
        NI.write_atomic(path, _png_bytes(width, height, color, mode=mode, alpha=alpha))
        return path

    def test_tensor_shape_and_values(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_ok.png", width, height, (51, 102, 153))
        image, mask = NODE.AIHImageCanvas().execute(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_ok.png", 0)
        assert image.shape == (1, height, width, 3)
        assert image.numpy().dtype == np.float32
        pixel = image.numpy()[0, 0, 0]
        assert pixel == pytest.approx([51 / 255, 102 / 255, 153 / 255], abs=1e-6)
        assert mask.shape == (1, height, width)
        assert float(mask.numpy().sum()) == 0.0, "sans alpha : MASK nul (X7)"

    def test_mask_from_alpha(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_alpha.png", width, height, (10, 20, 30), alpha=64)
        _image, mask = NODE.AIHImageCanvas().execute(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_alpha.png", 0)
        assert float(mask.numpy()[0, 0, 0]) == pytest.approx(1.0 - 64 / 255, abs=1e-5)

    def test_missing_image_raises_a_clear_error(self, user_root):
        with pytest.raises(ValueError) as excinfo:
            NODE.AIHImageCanvas().execute(
                "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "", 0)
        assert str(excinfo.value) == NODE.NO_IMAGE_MESSAGE
        with pytest.raises(ValueError) as excinfo2:
            NODE.AIHImageCanvas().execute(
                "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_absent.png", 0)
        assert str(excinfo2.value) == NODE.NO_IMAGE_MESSAGE

    def test_invalid_name_raises_value_error(self, user_root):
        with pytest.raises(ValueError) as excinfo:
            NODE.AIHImageCanvas().execute(
                "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "../evil.png", 0)
        assert "invalid image_file" in str(excinfo.value)

    def test_converts_in_memory_without_writing(self, user_root):
        """MUTANT X5 : un fichier d'une AUTRE taille est converti en mémoire."""
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        path = self._write("img_petit.png", 32, 32, (200, 10, 10))
        before = Path(path).read_bytes()
        image, _mask = NODE.AIHImageCanvas().execute(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_petit.png", 0)
        assert image.shape == (1, height, width, 3)
        # letterbox : barres noires (32×32 centré dans 896×1152).
        assert image.numpy()[0, 0, 0].sum() == 0.0
        center = image.numpy()[0, height // 2, width // 2]
        assert center == pytest.approx([200 / 255, 10 / 255, 10 / 255], abs=1e-6)
        assert Path(path).read_bytes() == before, "execute() n'écrit JAMAIS"
        assert sorted(os.listdir(NI.node_images_dir())) == ["img_petit.png"]

    def test_execute_never_writes_even_when_converting(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_ecrit.png", width, height)
        listing = sorted(os.listdir(NI.node_images_dir()))
        NODE.AIHImageCanvas().execute(
            "SDXL", False, 2.5, 16, "3:4", False, "crop", "img_ecrit.png", 7)
        assert sorted(os.listdir(NI.node_images_dir())) == listing

    def test_is_changed_callable_on_the_class(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_rev.png", width, height)
        args = ("SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_rev.png", 0)
        first = NODE.AIHImageCanvas.IS_CHANGED(*args)
        again = NODE.AIHImageCanvas.IS_CHANGED(*args)
        assert isinstance(first, str) and first
        assert first == again, "empreinte déterministe (clé de cache)"

    def test_is_changed_follows_revision(self, user_root):
        """MUTANT X6 : revision doit invalider le cache."""
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_rev2.png", width, height)
        base = ("SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_rev2.png")
        assert NODE.AIHImageCanvas.IS_CHANGED(*base, 0) != NODE.AIHImageCanvas.IS_CHANGED(*base, 1)

    def test_is_changed_follows_mtime(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        path = self._write("img_mtime.png", width, height)
        args = ("SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_mtime.png", 0)
        before = NODE.AIHImageCanvas.IS_CHANGED(*args)
        os.utime(path, (1, 1))
        assert NODE.AIHImageCanvas.IS_CHANGED(*args) != before

    def test_is_changed_follows_resolution(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_res.png", width, height)
        portrait = NODE.AIHImageCanvas.IS_CHANGED(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_res.png", 0)
        landscape = NODE.AIHImageCanvas.IS_CHANGED(
            "SDXL", False, 2.5, 16, "3:4", True, "letterbox", "img_res.png", 0)
        assert portrait != landscape
        assert "896x1152" in portrait

    def test_is_changed_marks_missing_file(self, user_root):
        assert NODE.AIHImageCanvas.IS_CHANGED(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_absent.png", 0
        ).endswith("-missing")
        assert NODE.AIHImageCanvas.IS_CHANGED(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "", 0
        ).endswith("-missing")

    def test_resize_mode_is_used_for_the_memory_conversion(self, user_root):
        width, height = NI.target_size("SDXL", False, 2.5, 16, "3:4", False)
        self._write("img_mode2.png", 32, 32, (200, 10, 10))
        letterbox, _ = NODE.AIHImageCanvas().execute(
            "SDXL", False, 2.5, 16, "3:4", False, "letterbox", "img_mode2.png", 0)
        scale, _ = NODE.AIHImageCanvas().execute(
            "SDXL", False, 2.5, 16, "3:4", False, "scale", "img_mode2.png", 0)
        assert letterbox.numpy()[0, 0, 0].sum() == 0.0
        assert scale.numpy()[0, 0, 0].sum() > 0.0


# ══════════════════ 8. Réparation de workflow & front ═══════════════════

class TestWorkflowRepairAndFront:
    def test_dom_widget_is_not_a_legacy_residue(self):
        """MUTANT X10 : un DOM widget nommé holaf_… serait nettoyé."""
        assert RW.is_legacy_widget_reference("aih_image_canvas_ui") is False
        assert "aih_image_canvas_ui" in RW.CURRENT_EXTENSION_WIDGETS
        # Contrôle négatif : le préfixe legacy, LUI, est bien détecté.
        assert RW.is_legacy_widget_reference("holaf_image_canvas_ui") is True

    def test_front_declares_the_same_widget_name(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        match = None
        for line in source.splitlines():
            if "DOM_WIDGET_NAME" in line and "=" in line and '"' in line:
                match = line.split('"')[1]
                break
        assert match == "aih_image_canvas_ui"
        assert not match.startswith("holaf_")
        assert RW.is_legacy_widget_reference(match) is False

    def test_front_has_no_second_source_of_the_formula(self):
        """MUTANT X2 : aucune formule de résolution recopiée en JS."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        for forbidden in ("Math.sqrt", "1048576", "PIXELS_PER_MP", "MASTER_RESOLUTIONS",
                          "ASPECT_RATIOS"):
            assert forbidden not in source, f"{forbidden} ne doit pas apparaître dans le front"
        assert "/aih/node-image/size" in source

    def test_front_never_offers_random(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert '"Random"' not in source and "'Random'" not in source

    def test_front_maps_en_to_en_gb(self):
        """MUTANT X9 : miniPaint 5.0.1 n'a pas de dictionnaire « en »."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'locale === "en" ? "en-gb" : "fr"' in source

    def test_front_declares_the_extension_for_the_python_key(self):
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'const NODE_TYPES = ["AIHImageCanvas"]' in source

    def test_front_has_the_sandboxed_overlay_fallback(self):
        """MUTANT X11 : window.open bloqué → repli iframe, jamais d'échec sec."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'setAttribute("sandbox", "allow-same-origin allow-scripts' in source
        assert "openOverlay" in source
        assert "editorBlocked" in source

    def test_front_updates_the_native_widgets_on_save(self):
        """MUTANT X12 : image_file et revision sont mis à jour après save."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert 'widgetOf(node, "image_file")' in source
        assert 'widgetOf(node, "revision")' in source
        assert "refreshPreview(node)" in source

    def test_front_dom_widget_height_is_decoupled_from_node_size(self):
        """MUTANT X13 : un computeSize qui relit node.size fait grandir la node
        indéfiniment (LGraphNode._arrangeWidgets : setSize dès que la fin du
        dernier widget dépasse la hauteur de la node). Le widget DOM doit donc
        déclarer des bornes CONSTANTES et ne jamais imposer de computeSize."""
        source = (PACKAGE_DIR / "js" / "holaf_image_canvas.js").read_text(encoding="utf-8")
        assert "getMinHeight: () => MIN_DOM_HEIGHT" in source
        assert "getMaxHeight: () => MAX_DOM_HEIGHT" in source
        # Le seul computeSize du fichier est celui des widgets natifs masqués
        # (hauteur nulle) : le DOM widget n'en porte AUCUN.
        assert "domWidget.computeSize" not in source
        assert source.count("computeSize =") == 1
        # Aucune hauteur de widget déduite de node.size (l'ancien domHeight).
        assert "domHeight" not in source
        assert "- titleBarHeight() - 8" not in source
        assert "style.height = " not in source
        # Les bornes sont des constantes numériques positives et ordonnées.
        bornes = dict(re.findall(r"const (MIN_DOM_HEIGHT|MAX_DOM_HEIGHT) = (\d+);", source))
        assert set(bornes) == {"MIN_DOM_HEIGHT", "MAX_DOM_HEIGHT"}
        assert 0 < int(bornes["MIN_DOM_HEIGHT"]) < int(bornes["MAX_DOM_HEIGHT"])

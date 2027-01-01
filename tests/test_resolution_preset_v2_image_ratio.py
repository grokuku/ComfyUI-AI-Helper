# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# « Use Image Ratio : ON » de la AIH Resolution Preset v2 — RÉGRESSION verrouillée.
#
# Bug corrigé : une image 16:9 ressortait CARRÉE. Trois causes cumulées :
#   1. l'image passée dans un CANEVAS (AIH Image Canvas, miniPaint, app de
#      dessin) porte des bandes UNIFORMES (letterbox / pillarbox) : mesurer le
#      tenseur entier rendait le ratio du CANEVAS (1:1 pour un canevas carré)
#      et non celui du DESSIN ;
#   2. la mesure exigeait STRICTEMENT un ``torch.Tensor`` 4D : tout autre
#      format (tenseur 3D ``[H,W,C]``, liste de tenseurs, ndarray) retombait
#      SILENCIEUSEMENT sur le ratio du widget — « 1:1 » → sortie carrée ;
#   3. la clé de cache (``IS_CHANGED``) ne regardait que ``image.shape`` :
#      deux images de même forme mais de bandes différentes partageaient le
#      résultat en cache.
#
# Contrat : dès qu'une image est lisible, son CONTENU fait foi — jamais le
# ratio du widget — et le format reçu ne change pas la mesure.
#
# Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh

import sys
import types
from pathlib import Path

import numpy as np
import pytest

PACK_DIR = Path(__file__).resolve().parent.parent
NODES_DIR = PACK_DIR / "nodes"
for _path in (PACK_DIR, NODES_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))


# ═══════════════════════ torch : vrai si présent, sinon stub ════════════════
# Même bootstrap que tests/test_resolution_preset_ratio.py : on RÉUTILISE le
# stub éventuellement déjà installé (plusieurs fichiers du pack en posent un),
# on n'en remplace jamais un existant.
try:  # pragma: no cover - dépend de l'environnement
    import torch as _candidate

    _HAS_REAL_TORCH = hasattr(_candidate, "from_numpy") and hasattr(_candidate, "zeros")
    _TORCH = _candidate
    if not _HAS_REAL_TORCH:
        sys.modules["torch"] = _TORCH
except ImportError:  # venv de dev : pas de torch du tout
    _HAS_REAL_TORCH = False
    _TORCH = sys.modules.get("torch")
    if _TORCH is None:
        _TORCH = types.ModuleType("torch")

        class _StubTensor:
            """Tenseur factice minimal (attributs ``shape``/``ndim`` posables)."""

        _TORCH.Tensor = _StubTensor
        sys.modules["torch"] = _TORCH

from nodes import holaf_resolution_preset_v2 as V2  # noqa: E402

#: Classe de base des images factices : celle que la node voit comme
#: ``torch.Tensor`` (le stub partagé si torch est absent).
_TENSOR_BASE = getattr(_TORCH, "Tensor", object)


class _FakeImage(_TENSOR_BASE):
    """IMAGE factice PORTANT ses pixels (données numpy + ``shape``/``ndim``)."""

    def __init__(self, array=None):
        self._array = None if array is None else np.asarray(array, dtype=np.float32)
        if self._array is not None:
            self.shape = tuple(int(dim) for dim in self._array.shape)
            self.ndim = self._array.ndim

    def __getitem__(self, index):
        if self._array is None:
            raise TypeError("image factice sans données")
        return _FakeImage(np.asarray(self._array[index]))

    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        if self._array is None:
            raise TypeError("image factice sans données")
        return self._array


def _image_raw(array):
    """Tenseur factice/réel de forme EXACTEMENT celle du tableau fourni."""
    arr = np.ascontiguousarray(np.asarray(array, dtype=np.float32))
    if _HAS_REAL_TORCH:  # pragma: no cover - vrai torch
        return _TORCH.from_numpy(arr)
    return _FakeImage(arr)


def _image(array):
    """IMAGE ComfyUI ``[B,H,W,C]`` (vrai torch si disponible, sinon factice)."""
    arr = np.asarray(array, dtype=np.float32)
    if arr.ndim == 3:
        arr = arr[None, ...]
    return _image_raw(arr)


def _gradient(height, width, value=0.5):
    """Contenu NON uniforme : un dégradé horizontal (aucune ligne « plate »)."""
    row = np.linspace(0.15, 0.85, width, dtype=np.float32).reshape(1, width, 1)
    return np.broadcast_to(row, (height, width, 3)).astype(np.float32).copy()


def _letterboxed_16_9_in_square_canvas():
    """Canevas CARRÉ 1024x1024 avec une image 16:9 (1024x576) au centre."""
    canvas = np.zeros((1024, 1024, 3), dtype=np.float32)  # bandes NOIRES
    canvas[224:800, :, :] = _gradient(576, 1024)
    return canvas


def _pillarboxed_9_16_in_square_canvas():
    """Canevas CARRÉ 1024x1024 avec une image 9:16 (576x1024) au centre."""
    canvas = np.zeros((1024, 1024, 3), dtype=np.float32)
    canvas[:, 224:800, :] = _gradient(1024, 576)
    return canvas


def _node():
    return V2.HolafResolutionPresetV2()


# ═══════════════════ 1. Le scénario signalé (capture) ═══════════════════════

class TestImageRatioNeverSquareForLandscapeImage:
    """Megapixels 8 / multiple 32 / widget 1:1 → l'image 16:9 doit gagner."""

    def test_16_9_image_is_not_square(self):
        result = _node().get_resolution(
            "Megapixels", False, 8.0, 32, "1:1", False, True,
            _image(np.full((1080, 1920, 3), 0.5, dtype=np.float32)),
        )
        width, height, label = result
        assert label == "16:9 (landscape)"
        assert width > height, (width, height)
        assert abs(width / height - 16 / 9) < 0.03

    def test_16_9_image_with_default_widgets(self):
        """Même sans forcer l'orientation : le ratio vient de l'image."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 8.0, 32, "3:4", False, True,
            _image(np.full((720, 1280, 3), 0.25, dtype=np.float32)),
        )
        assert label == "16:9 (landscape)"
        assert width > height

    def test_portrait_image_still_portrait(self):
        width, height, label = _node().get_resolution(
            "Megapixels", False, 8.0, 32, "1:1", True, True,
            _image(np.full((1920, 1080, 3), 0.5, dtype=np.float32)),
        )
        assert label == "9:16 (portrait)"
        assert height > width


# ═══════════════════ 2. Ratio perdu par un canevas (letterbox) ═════════════════

class TestLetterboxedImageKeepsItsPictureRatio:
    """Le ratio mesuré est celui du DESSIN, pas celui du canevas qui l'entoure."""

    def test_letterboxed_16_9_picture_in_square_canvas(self):
        width, height, label = _node().get_resolution(
            "Megapixels", False, 8.0, 32, "1:1", False, True,
            _image(_letterboxed_16_9_in_square_canvas()),
        )
        assert label == "16:9 (landscape)"
        assert width > height, (width, height)

    def test_pillarboxed_9_16_picture_in_square_canvas(self):
        width, height, label = _node().get_resolution(
            "Megapixels", False, 8.0, 32, "1:1", True, True,
            _image(_pillarboxed_9_16_in_square_canvas()),
        )
        assert label == "9:16 (portrait)"
        assert height > width, (width, height)

    def test_uniform_square_image_stays_square(self):
        """Anti-effondrement : une image entièrement uniforme garde son ratio."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 1.0, 16, "3:4", False, True,
            _image(np.zeros((1024, 1024, 3), dtype=np.float32)),
        )
        assert label == "1:1 (square)"
        assert width == height

    def test_photo_without_bars_is_measured_as_is(self):
        """Aucune bande : le contenu plein cadre garde son ratio 4:3."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 1.0, 16, "1:1", False, True,
            _image(_gradient(768, 1024)),
        )
        assert label == "4:3 (landscape)"
        assert width > height


# ═══════════════════ 3. Formats d'image acceptés ═════════════════════════════

class TestImageFormats:
    """Tout format lisible fait foi : jamais de repli silencieux sur le widget."""

    def test_single_image_3d_hwc(self):
        """Tenseur 3D ``[H,W,C]`` (sans dimension de lot) → ratio mesuré."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 2.5, 16, "1:1", False, True,
            _image_raw(_gradient(1080, 1920)),
        )
        assert label == "16:9 (landscape)"
        assert width > height

    def test_list_of_tensors(self):
        """Lot Python (liste) de tenseurs → premier élément mesuré."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 2.5, 16, "1:1", False, True,
            [_image(_gradient(1080, 1920))],
        )
        assert label == "16:9 (landscape)"
        assert width > height

    def test_numpy_array(self):
        """``numpy.ndarray`` brut (sans enveloppe tensorielle) → mesuré."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 2.5, 16, "1:1", False, True,
            _gradient(1080, 1920)[None, ...],
        )
        assert label == "16:9 (landscape)"
        assert width > height

    def test_shape_only_tensor_still_measured(self):
        """Tenseur factice sans pixels (stub des tests) : la forme suffit."""
        tensor = _TENSOR_BASE()
        tensor.shape = (1, 1080, 1920, 3)
        tensor.ndim = 4
        width, height, label = _node().get_resolution(
            "Megapixels", False, 2.5, 16, "1:1", False, True, tensor,
        )
        assert label == "16:9 (landscape)"
        assert width > height

    def test_no_image_falls_back_on_the_widget(self):
        width, height, label = _node().get_resolution(
            "Megapixels", False, 1.0, 16, "1:1", False, True, None,
        )
        assert label == "1:1 (square)"
        assert width == height

    def test_unreadable_image_falls_back_on_the_widget(self):
        """Objet sans forme exploitable : repli sur les widgets, jamais de crash."""
        width, height, label = _node().get_resolution(
            "Megapixels", False, 1.0, 16, "1:1", False, True, object(),
        )
        assert label == "1:1 (square)"
        assert width == height

    def test_degenerate_dims_fall_back_on_the_widget(self):
        tensor = _TENSOR_BASE()
        tensor.shape = (1, 0, 1920, 3)
        tensor.ndim = 4
        width, height, label = _node().get_resolution(
            "Megapixels", False, 2.5, 16, "3:4", False, True, tensor,
        )
        assert label == "3:4 (portrait)"
        assert height > width


# ═══════════════════ 4. Cache ComfyUI (IS_CHANGED) ═══════════════════════════

class TestIsChangedCoversTheMeasuredRatio:
    """Deux images de MÊME FORME mais de bandes différentes → clés distinctes."""

    def test_letterbox_change_invalidates_the_cache(self):
        plain = _image(_gradient(1024, 1024))
        boxed = _image(_letterboxed_16_9_in_square_canvas())
        assert tuple(plain.shape) == tuple(boxed.shape)  # même forme

        args = ("Megapixels", False, 8.0, 32, "1:1", False, True)
        first = V2.HolafResolutionPresetV2.IS_CHANGED(*args, plain)
        again = V2.HolafResolutionPresetV2.IS_CHANGED(*args, plain)
        second = V2.HolafResolutionPresetV2.IS_CHANGED(*args, boxed)

        assert first == again
        assert first != second

    def test_signature_without_image_is_stable(self):
        args = ("SDXL", False, 2.5, 16, "3:4", False, True)
        assert V2.HolafResolutionPresetV2.IS_CHANGED(*args) == \
            V2.HolafResolutionPresetV2.IS_CHANGED(*args, None)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(pytest.main([__file__, "-q"]))

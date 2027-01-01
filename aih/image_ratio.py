# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""image_ratio.py — SOURCE UNIQUE de la mesure « ratio de l'image d'entrée ».

Partagé par les DEUX nodes de preset de résolution du pack :

- ``nodes/holaf_resolution_preset.py``    (AIH Resolution Preset, v1) ;
- ``nodes/holaf_resolution_preset_v2.py`` (AIH Resolution Preset v2).

Les deux exposent un widget ``use_image_ratio`` : quand il est activé, le ratio
de l'image branchée sur l'entrée ``image`` fait foi (jamais le widget). Cette
mesure vit ici, en UN exemplaire, pour que les deux nodes — et tout futur
consommateur — appliquent exactement les mêmes règles.

Trois pièges verrouillés par ce module (chacun a produit un bug réel : une
image 16:9 qui ressortait CARRÉE) :

1. **Canevas** — l'entrée ``image`` vient souvent d'un canevas (AIH Image
   Canvas, éditeur miniPaint, app de dessin) qui porte des BANDES UNIFORMES
   (letterbox / pillarbox). Mesurer le tenseur entier rendait le ratio du
   CANEVAS (1:1 pour un canevas carré) au lieu de celui du DESSIN. Les bandes
   uniformes de bord sont donc rognées avant la mesure (``content_box``).
2. **Format** — la forme n'est pas unique selon la node amont : tenseur
   ComfyUI ``[B,H,W,C]``, tenseur 3D ``[H,W,C]`` ou ``[C,H,W]``,
   ``numpy.ndarray``, liste/tuple de tenseurs. Dès qu'une forme est lisible,
   elle fait foi : aucun repli silencieux sur le ratio du widget.
3. **Cache** — ``IS_CHANGED`` doit dépendre du CONTENU mesuré, pas de la seule
   forme : deux images de même forme mais de bandes différentes ne doivent pas
   partager le résultat en cache.

Importation : ``from aih import image_ratio`` (la racine du pack est ajoutée au
``sys.path`` par le ``__init__.py`` racine de l'extension, et par le bootstrap
``sys.path`` des nodes eux-mêmes).
"""

#: Tolérance (sur 255) en dessous de laquelle une ligne/colonne est « uniforme ».
BAND_TOLERANCE = 2

#: Part minimale de chaque côté conservée par le rognage (anti-effondrement :
#: une image entièrement uniforme garde son ratio d'origine).
MIN_CONTENT_FRACTION = 0.10

#: Côté minimal (px) du contenu rogné : en dessous la mesure n'a plus de sens
#: (image minuscule) et on retombe sur le ratio de la forme.
MIN_CONTENT_SIDE = 16


def unwrap_image(image):
    """Premier élément d'un lot Python (liste/tuple), sinon l'objet tel quel."""
    if isinstance(image, (list, tuple)):
        return image[0] if len(image) else None
    return image


def shape_of(image):
    """Forme déclarée d'un IMAGE (tuple d'entiers), ou ``None`` si illisible."""
    shape = getattr(image, "shape", None)
    if shape is None:
        return None
    try:
        return tuple(int(dim) for dim in shape)
    except (TypeError, ValueError):
        return None


def dims_from_shape(shape):
    """``(width, height)`` d'un IMAGE depuis sa forme ; ``None`` si inutilisable."""
    if not shape:
        return None
    if len(shape) == 4:            # [B, H, W, C] — convention ComfyUI
        height, width = shape[1], shape[2]
    elif len(shape) == 3:          # [H, W, C] (ComfyUI) ou [C, H, W]
        if shape[-1] in (1, 3, 4):
            height, width = shape[0], shape[1]
        elif shape[0] in (1, 3, 4):
            height, width = shape[1], shape[2]
        else:
            height, width = shape[0], shape[1]
    elif len(shape) == 2:          # [H, W] (masque)
        height, width = shape[0], shape[1]
    else:
        return None
    if height <= 0 or width <= 0:
        return None
    return int(width), int(height)


def frame_array(image):
    """Première image d'un IMAGE en tableau numpy ``(H, W, C)``, sinon ``None``.

    Best-effort : un tenseur factice (tests, ``shape`` seule) n'expose aucune
    donnée → ``None``, et la mesure retombe sur la seule forme.
    """
    frame = image
    shape = shape_of(frame)
    if shape is not None and len(shape) == 4:
        try:
            frame = frame[0]
        except Exception:
            return None
    for name in ("detach", "cpu", "numpy"):
        method = getattr(frame, name, None)
        if callable(method):
            try:
                frame = method()
            except Exception:
                return None
    try:
        import numpy as _np
    except ImportError:  # pragma: no cover - numpy est toujours là sous ComfyUI
        return None
    try:
        arr = _np.asarray(frame)
    except Exception:
        return None
    if arr.ndim < 2 or arr.size == 0 or arr.dtype.kind not in "biuf":
        return None
    if arr.ndim == 3 and arr.shape[0] in (1, 3, 4) and arr.shape[-1] not in (1, 3, 4):
        arr = arr.transpose(1, 2, 0)   # [C, H, W] → [H, W, C]
    return arr


def content_box(arr):
    """Boîte du CONTENU : bandes UNIFORMES de bord rognées (letterbox/pillarbox).

    Une bande n'est reconnue que si elle est uniforme À LA FOIS ligne par ligne
    ET globalement (une seule couleur de bande, celle du bord) : un dégradé ou
    des rayures verticales — uniformes par colonne mais de couleurs
    différentes — ne sont donc JAMAIS rognés.

    Returns:
        tuple | None: ``(x0, y0, x1, y1)`` dans ``arr``, ou ``None`` si l'image
            est trop petite pour être mesurée ainsi.
    """
    pixels = arr.reshape(arr.shape[0], arr.shape[1], -1)
    height, width = pixels.shape[0], pixels.shape[1]
    if height < 4 or width < 4:
        return None
    work = pixels.astype("float32", copy=False)
    # Tolérance relative : 2/255 pour des flottants 0-1, 2 pour du 0-255.
    peak = float(work.max()) if work.size else 0.0
    tolerance = BAND_TOLERANCE / 255.0 if peak <= 1.0 else float(BAND_TOLERANCE)

    top, bottom = trim_axis(work, axis=0, tolerance=tolerance)
    if bottom - top < MIN_CONTENT_SIDE:
        return None
    inner = work[top:bottom]
    left, right = trim_axis(inner, axis=1, tolerance=tolerance)
    if right - left < MIN_CONTENT_SIDE:
        return None
    return left, top, right, bottom


def trim_axis(work, axis, tolerance):
    """Indices ``(start, stop)`` après rognage des bandes uniformes d'un axe.

    L'axe 0 rogne des LIGNES (bandes haut/bas), l'axe 1 des COLONNES (gauche/
    droite). Une ligne n'est retirée que si elle est uniforme ET de la MÊME
    couleur que les lignes déjà retirées (une seule couleur de bande, celle du
    bord) : un dégradé ou des rayures verticales ne sont jamais rognés. Chaque
    côté garde au moins ``MIN_CONTENT_FRACTION`` de la dimension
    (anti-effondrement : une image entièrement uniforme conserve son ratio).
    """
    length = work.shape[axis]
    lines = work if axis == 0 else work.transpose(1, 0, 2)
    line_max, line_min = lines.max(axis=1), lines.min(axis=1)
    flat = [bool(flag) for flag in (line_max - line_min).max(axis=1) <= tolerance]
    maximums = line_max.tolist()
    minimums = line_min.tolist()
    minimum = max(1, int(round(length * MIN_CONTENT_FRACTION)))

    # ── tête : lignes 0, 1, 2… tant qu'elles restent uniformes ET de la même
    # couleur que la première (une seule couleur de bande) ────────────────
    start = 0
    limit = length - minimum
    ref_max, ref_min = list(maximums[0]), list(minimums[0])
    while start < limit and flat[start]:
        new_max = [max(a, b) for a, b in zip(ref_max, maximums[start])]
        new_min = [min(a, b) for a, b in zip(ref_min, minimums[start])]
        if max(new_max[i] - new_min[i] for i in range(len(new_max))) > tolerance:
            break
        ref_max, ref_min = new_max, new_min
        start += 1

    # ── queue : symétriquement depuis la dernière ligne ─────────────────────
    stop = length
    ref_max, ref_min = list(maximums[length - 1]), list(minimums[length - 1])
    while stop > start + minimum and flat[stop - 1]:
        new_max = [max(a, b) for a, b in zip(ref_max, maximums[stop - 1])]
        new_min = [min(a, b) for a, b in zip(ref_min, minimums[stop - 1])]
        if max(new_max[i] - new_min[i] for i in range(len(new_max))) > tolerance:
            break
        ref_max, ref_min = new_max, new_min
        stop -= 1
    return start, stop


def measure_image(image):
    """``(width, height)`` du CONTENU de l'image d'entrée, ``None`` si illisible.

    SOURCE UNIQUE de la mesure « ratio de l'image » (partagée par la v1, la v2,
    leur ``get_resolution`` et leur ``IS_CHANGED``) : la forme donne les
    dimensions, puis les bandes uniformes (letterbox / pillarbox) sont rognées
    quand les pixels sont lisibles.
    """
    first = unwrap_image(image)
    if first is None:
        return None
    dims = dims_from_shape(shape_of(first))
    if dims is None:
        return None
    arr = frame_array(first)
    if arr is not None and arr.shape[1] == dims[0] and arr.shape[0] == dims[1]:
        box = content_box(arr)
        if box is not None:
            left, top, right, bottom = box
            width, height = right - left, bottom - top
            if width > 0 and height > 0:
                return int(width), int(height)
    return dims

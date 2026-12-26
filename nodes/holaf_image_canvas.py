# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""AIH Image Canvas — « Resolution Preset v2 + Load Image + éditeur miniPaint ».

Node AUTONOME (aucun lien avec la galerie du site web AI-Helper) : elle possède
SON image, l'ouvre dans l'éditeur miniPaint servi same-origin par le pack
(``/minipaint/``, cf. ``aih/minipaint_routes.py``) et rend cette image en
sortie. Usage visé : « dessiner, puis améliorer le dessin avec un workflow ».

Cycle de vie :

  1. les widgets de RÉSOLUTION (``model_type``, ``use_hd``, ``megapixels``,
     ``multiple_of``, ``aspect_ratio``, ``orientation``) sont CEUX de la
     Resolution Preset v2 — types, bornes, défauts et tables sont repris de la
     node v2 (``aih.node_image.resolution_input_specs``), sans recopie ; le
     calcul de la cible est délégué à ``HolafResolutionPresetV2.get_resolution``
     (SOURCE UNIQUE) ;
  2. ``resize_mode`` (``letterbox`` / ``crop`` / ``scale``) dit comment une
     image d'une autre résolution est ramenée à la cible ;
  3. ``image_file`` (nom de base ``img_<alnum>.png``, jamais un chemin) et
     ``revision`` (entier incrémenté par le front à chaque sauvegarde) portent
     la PERSISTANCE dans le workflow : ce sont eux qui forcent la ré-exécution
     et désignent le fichier stocké dans ``<user_root>/data/node_images/`` ;
  4. l'éditeur est ouvert par le FRONT (``js/holaf_image_canvas.js``) ; à la
     sauvegarde, ``POST /aih/node-image`` écrit l'image À LA RÉSOLUTION CIBLE
     (l'ancienne n'est pas conservée) et met à jour ``image_file``/``revision``.

Ce que ``execute()`` fait (et NE fait PAS) :

  * il LIT ``<node_images>/<image_file>``, convertit EN MÉMOIRE si le fichier
    n'est pas à la bonne taille (cas d'un workflow rejoué après changement de
    résolution), et rend ``IMAGE`` (``[1,H,W,3]``, float 0-1) + ``MASK``
    (``1 - alpha``, ou des zéros sans canal alpha) ;
  * il n'ÉCRIT JAMAIS sur le disque (l'écriture n'a lieu qu'à la sauvegarde de
    l'éditeur, via la route POST) ;
  * image absente → ``ValueError`` au message explicite (aucun masque vide
    silencieux : l'utilisateur doit savoir qu'il faut dessiner puis enregistrer).

Note pour les tests : ``IS_CHANGED`` est un ``@classmethod`` OBLIGATOIRE
(ComfyUI l'appelle sur la CLASSE — cf. ``tests/test_is_changed_signature.py``).
"""

import logging
import os
import sys

import numpy as np
import torch

# --- Shared-module bootstrap ------------------------------------------------
# Les nodes du pack sont chargés UN FICHIER À LA FOIS par le chargeur
# dynamique de l'extension (importlib.util.spec_from_file_location) : aucun
# import relatif de paquet ne fonctionne ici. On met donc ``nodes/`` sur
# sys.path et on importe les modules partagés de façon absolue (motif de tous
# les nodes du pack).
_NODE_DIR = os.path.dirname(os.path.abspath(__file__))
if _NODE_DIR not in sys.path:
    sys.path.insert(0, _NODE_DIR)

from holaf_node_helpers import pil_to_tensor  # noqa: E402  (requires _NODE_DIR above)

# Socle AIH partagé (bootstrap sys.path fait par le __init__.py racine du pack).
from aih import node_image  # noqa: E402

logger = logging.getLogger("Holaf.ImageCanvas")

#: Message (ANGLAIS, côté Python) quand la node n'a encore aucune image.
NO_IMAGE_MESSAGE = (
    "AIH Image Canvas: no image yet — click 'Edit image' then save in the editor."
)


class AIHImageCanvas:
    """Node d'édition autonome : dessine dans miniPaint, rend l'image éditée."""

    @classmethod
    def INPUT_TYPES(cls):
        # Les widgets de résolution sont repris TELS QUELS de la Resolution
        # Preset v2 (types, bornes, défauts) : aucune valeur recopiée ici.
        specs = node_image.resolution_input_specs()
        return {
            "required": {
                "model_type": specs["model_type"],
                "use_hd": specs["use_hd"],
                "megapixels": specs["megapixels"],
                "multiple_of": specs["multiple_of"],
                # Cinq ratios, SANS « Random » : la cible d'édition doit rester
                # stable (même canvas d'un rechargement à l'autre).
                "aspect_ratio": (
                    node_image.ratio_options(),
                    {"default": node_image.aspect_ratio_default()},
                ),
                # False = Portrait, True = Landscape (comme la v2).
                "orientation": specs["orientation"],
                "resize_mode": (
                    list(node_image.RESIZE_MODES),
                    {"default": node_image.DEFAULT_RESIZE_MODE},
                ),
                # Nom de BASE seul (ex. img_ab12cd34.png) : jamais un chemin.
                "image_file": ("STRING", {"default": "", "multiline": False}),
                # Incrémenté par le front à chaque sauvegarde → force la
                # ré-exécution de la node (cf. IS_CHANGED).
                "revision": ("INT", {"default": 0, "min": 0, "max": 2147483647, "step": 1}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("image", "mask")
    FUNCTION = "execute"
    CATEGORY = "AIH/Image"
    OUTPUT_NODE = False

    DESCRIPTION = (
        "AIH Image Canvas : noeud d'édition autonome (aucun lien avec la galerie). "
        "Choisissez une résolution cible (mêmes réglages que Resolution Preset v2), "
        "cliquez sur « Edit image » pour dessiner dans l'éditeur miniPaint intégré, "
        "puis enregistrez : l'image est stockée à la résolution cible et renvoyée en "
        "sortie (IMAGE + MASK issu du canal alpha). Si l'image stockée n'a pas la "
        "résolution cible, elle est convertie selon resize_mode (letterbox, crop ou scale)."
    )

    # ⚠️ @classmethod OBLIGATOIRE : ComfyUI appelle IS_CHANGED sur la CLASSE
    # (`class_def.IS_CHANGED(**inputs)`), jamais sur une instance. Verrouillé
    # par tests/test_is_changed_signature.py.
    @classmethod
    def IS_CHANGED(
        cls,
        model_type,
        use_hd,
        megapixels,
        multiple_of,
        aspect_ratio,
        orientation,
        resize_mode,
        image_file,
        revision,
    ):
        """Empreinte BON MARCHÉ de l'état de la node (clé de cache ComfyUI).

        Elle change dès que : ``revision`` change (sauvegarde dans l'éditeur),
        le fichier est réécrit (taille/mtime), ou la résolution cible change
        (``model_type``, ``use_hd``, ``megapixels``, ``multiple_of``,
        ``aspect_ratio``, ``orientation``). Fichier absent → suffixe ``missing``
        (une première sauvegarde invalide donc bien le cache).
        """
        parts = [
            str(model_type),
            str(use_hd),
            str(megapixels),
            str(multiple_of),
            str(aspect_ratio),
            str(orientation),
            str(resize_mode),
            str(image_file),
            str(revision),
        ]
        try:
            path = node_image.path_for(str(image_file or "").strip())
        except node_image.NodeImageError:
            parts.append("missing")
            return "-".join(parts)
        if not os.path.isfile(path):
            parts.append("missing")
            return "-".join(parts)
        try:
            stat = os.stat(path)
            parts.append(f"{stat.st_size}:{stat.st_mtime_ns}")
            width, height = node_image.target_size(
                model_type, use_hd, megapixels, multiple_of, aspect_ratio, orientation
            )
            parts.append(f"{width}x{height}")
        except Exception:  # pragma: no cover - défense : jamais casser le cache
            logger.warning("[AIH Image Canvas] empreinte IS_CHANGED dégradée", exc_info=True)
            parts.append("unreadable")
        return "-".join(parts)

    # ── Exécution ───────────────────────────────────────────────────────

    def execute(
        self,
        model_type,
        use_hd,
        megapixels,
        multiple_of,
        aspect_ratio,
        orientation,
        resize_mode,
        image_file,
        revision,
    ):
        """Lit l'image stockée, la convertit si besoin, rend ``(IMAGE, MASK)``.

        N'ÉCRIT JAMAIS : la seule écriture est la sauvegarde de l'éditeur
        (``POST /aih/node-image``).
        """
        path = self._existing_path(image_file)
        width, height = node_image.target_size(
            model_type, use_hd, megapixels, multiple_of, aspect_ratio, orientation
        )
        image = node_image.load_image(path)
        if image.size != (width, height):
            # Filet en mémoire : le fichier a été enregistré pour une AUTRE
            # résolution (workflow rejoué après changement de réglages).
            image = node_image.convert(image, width, height, resize_mode)
        rgb = image.convert("RGB")
        return (pil_to_tensor(rgb), self._mask_tensor(image))

    @staticmethod
    def _existing_path(image_file):
        """Chemin du fichier stocké, ou ``ValueError`` au message explicite."""
        name = str(image_file or "").strip()
        if not name:
            raise ValueError(NO_IMAGE_MESSAGE)
        try:
            path = node_image.path_for(name)
        except node_image.InvalidName as exc:
            raise ValueError(f"AIH Image Canvas: invalid image_file ({exc}).")
        if not os.path.isfile(path):
            raise ValueError(NO_IMAGE_MESSAGE)
        return path

    @staticmethod
    def _mask_tensor(image):
        """``MASK`` = ``1 - alpha`` si l'image porte un alpha, sinon des zéros.

        ``image`` est déjà normalisée par ``node_image.load_image`` (``RGB`` ou
        ``RGBA``) : toute autre forme est traitée comme opaque.
        """
        if image.mode == "RGBA":
            alpha = np.asarray(image.getchannel("A"), dtype=np.float32)
            return torch.from_numpy((1.0 - alpha / 255.0).astype(np.float32)).unsqueeze(0)
        return torch.zeros((1, image.size[1], image.size[0]))


# === ComfyUI node registration =============================================
# Une seule clé par node (décision utilisateur : aucun alias legacy, sinon la
# recherche « Add Node » affiche le node deux fois).
NODE_CLASS_MAPPINGS = {
    "AIHImageCanvas": AIHImageCanvas,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "AIHImageCanvas": "AIH Image Canvas",
}

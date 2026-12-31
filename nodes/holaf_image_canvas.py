# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""AIH Image Canvas — « Resolution Preset v2 + Load Image + 2 façons de dessiner ».

Node AUTONOME (aucun lien avec la galerie du site web AI-Helper) : elle possède
SON image et la rend en sortie. Usage visé : « dessiner, puis améliorer le
dessin avec un workflow ». L'image se dessine de DEUX façons, dans la même node :

  * « Éditer l'image » — l'éditeur miniPaint servi same-origin par le pack
    (``/minipaint/``, cf. ``aih/minipaint_routes.py``) ;
  * « Dessiner sur le téléphone » — une session éphémère à jeton
    (``POST /aih/draw-session``) affichée en QR code dans la node ;
    l'APPLICATION native de dessin se connecte (``POST
    /aih/draw/{token}/connect`` ou ``GET /aih/draw/{token}/image`` — l'image
    courante de la node, à retoucher) puis renvoie son PNG par
    ``POST /aih/draw/{token}``, autant de fois que nécessaire (multi-envoi).
    Registre : ``aih/phone_draw.py`` ; relais du QR : ``aih/draw_relay.py``.
    Le NOM du fichier vient de la session, jamais du client.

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
  4. le front (``js/holaf_image_canvas.js``) ouvre l'éditeur miniPaint OU la
     session de dessin du téléphone ; à la sauvegarde (miniPaint) comme à
     l'envoi du téléphone, l'image est écrite À LA RÉSOLUTION CIBLE
     (l'ancienne n'est pas conservée) et ``image_file``/``revision`` sont mis à
     jour.

Ce que ``execute()`` fait (et NE fait PAS) :

  * il LIT ``<node_images>/<image_file>``, convertit EN MÉMOIRE si le fichier
    n'est pas à la bonne taille (cas d'un workflow rejoué après changement de
    résolution), et rend ``IMAGE`` (``[1,H,W,3]``, float 0-1) + ``MASK``
    (``1 - alpha``, ou des zéros sans canal alpha) ;
  * il n'ÉCRIT JAMAIS sur le disque (l'écriture n'a lieu qu'à la sauvegarde de
    l'éditeur, via ``POST /aih/node-image``, ou à l'envoi du téléphone, via
    ``POST /aih/draw/{token}``) ;
  * image absente → ``ValueError`` au message explicite (aucun masque vide
    silencieux : l'utilisateur doit savoir qu'il faut dessiner puis enregistrer).

Note pour les tests : ``IS_CHANGED`` est un ``@classmethod`` OBLIGATOIRE
(ComfyUI l'appelle sur la CLASSE — cf. ``tests/test_is_changed_signature.py``).
"""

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

#: Message (ANGLAIS, côté Python) quand la node n'a encore aucune image.
NO_IMAGE_MESSAGE = (
    "AIH Image Canvas: no image yet — click 'Edit image' or 'Draw on phone' then "
    "save the drawing."
)


class AIHImageCanvas:
    """Node d'édition autonome : miniPaint OU téléphone, rend l'image éditée."""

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
                # Incrémenté par le front à chaque sauvegarde (miniPaint ou
                # dessin reçu du téléphone) → force la ré-exécution (cf. IS_CHANGED).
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
        "puis dessinez de deux façons : « Éditer l'image » ouvre l'éditeur miniPaint "
        "intégré, « Dessiner sur le téléphone » affiche un QR code à scanner pour "
        "dessiner depuis votre smartphone (pinceau, gomme, couleurs, épaisseur, import "
        "d'image, réglages de résolution). À l'enregistrement, l'image est stockée à la "
        "résolution cible et renvoyée en sortie (IMAGE + MASK issu du canal alpha : un "
        "fond transparent laisse le masque visible). Si l'image stockée n'a pas la "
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

        Le calcul vit dans ``node_image.state_fingerprint`` (source unique :
        les deux façons de dessiner — miniPaint et téléphone — partagent la
        MÊME image, les MÊMES widgets et donc le même contrat de cache).
        """
        return node_image.state_fingerprint(
            model_type,
            use_hd,
            megapixels,
            multiple_of,
            aspect_ratio,
            orientation,
            resize_mode,
            image_file,
            revision,
        )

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

        N'ÉCRIT JAMAIS : les seules écritures sont la sauvegarde de l'éditeur
        (``POST /aih/node-image``) et l'envoi du téléphone
        (``POST /aih/draw/{token}``).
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
        ``RGBA``) : toute autre forme est traitée comme opaque. Un dessin du
        téléphone à fond TRANSPARENT (fond transparent choisi dans l'app de
        dessin) produit donc un masque qui couvre tout ce qui n'a pas été peint.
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

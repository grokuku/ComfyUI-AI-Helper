# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""AIH Phone Canvas — « Resolution Preset v2 + dessin sur smartphone (QR code) ».

Clone de ``AIHImageCanvas`` (``nodes/holaf_image_canvas.py``) dont l'éditeur
n'est plus miniPaint mais une PAGE DE DESSIN servie par le pack et ouverte sur
le téléphone via un QR code :

  1. les widgets de RÉSOLUTION (``model_type``, ``use_hd``, ``megapixels``,
     ``multiple_of``, ``aspect_ratio``, ``orientation``) sont CEUX de la
     Resolution Preset v2 — repris de ``aih.node_image.resolution_input_specs``
     (aucune recopie), cible calculée par ``HolafResolutionPresetV2`` ;
  2. ``resize_mode`` (``letterbox`` / ``crop`` / ``scale``) dit comment un
     dessin d'une autre résolution est ramené à la cible ;
  3. ``image_file`` (nom de base ``img_<alnum>.png``, jamais un chemin) et
     ``revision`` (entier incrémenté par le front à chaque dessin reçu) portent
     la PERSISTANCE dans le workflow : ce sont eux qui forcent la ré-exécution
     et désignent le fichier stocké dans ``<user_root>/data/node_images/`` ;
  4. le téléphone est appairé par une SESSION ÉPHÉMÈRE (``POST /aih/draw-session``,
     jeton à USAGE UNIQUE, TTL 15 min par défaut) affichée en QR code dans la
     node (``js/holaf_phone_canvas.js``) ; le téléphone ouvre
     ``GET /aih/draw/{token}`` (page de dessin : pinceau, gomme, couleurs,
     épaisseur, import d'image, réglages de résolution) puis envoie son PNG par
     ``POST /aih/draw/{token}``. Le NOM du fichier vient de la session, jamais
     du client.

Ce que ``execute()`` fait (et NE fait PAS) :

  * il LIT ``<node_images>/<image_file>``, convertit EN MÉMOIRE si le fichier
    n'est pas à la bonne taille (workflow rejoué après changement de
    résolution), et rend ``IMAGE`` (``[1,H,W,3]``, float 0-1) + ``MASK``
    (``1 - alpha``, ou des zéros sans canal alpha) ;
  * il n'ÉCRIT JAMAIS sur le disque (la seule écriture est l'envoi du téléphone
    via ``POST /aih/draw/{token}``) ;
  * image absente → ``ValueError`` au message explicite (aucun masque vide
    silencieux : l'utilisateur doit savoir qu'il faut dessiner puis envoyer).

Note pour les tests : ``IS_CHANGED`` est un ``@classmethod`` OBLIGATOIRE
(ComfyUI l'appelle sur la CLASSE — cf. ``tests/test_is_changed_signature.py``)
et son calcul est PARTAGÉ avec ``AIHImageCanvas``
(``aih.node_image.state_fingerprint``).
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

#: Message (ANGLAIS, côté Python) quand la node n'a encore aucun dessin.
NO_IMAGE_MESSAGE = (
    "AIH Phone Canvas: no drawing yet — click 'Draw on phone' and send the "
    "drawing from your phone."
)


class AIHPhoneCanvas:
    """Node de dessin smartphone : appaire le téléphone par QR, rend le dessin."""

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
                # Cinq ratios, SANS « Random » : la cible de dessin doit rester
                # stable (même canvas d'un appairage à l'autre).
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
                # Incrémenté par le front à chaque dessin reçu → force la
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
        "AIH Phone Canvas : dessinez sur votre smartphone (aucun lien avec la galerie). "
        "Choisissez une résolution cible (mêmes réglages que Resolution Preset v2), "
        "cliquez sur « Dessiner sur le téléphone » puis scannez le QR code : la page de "
        "dessin s'ouvre sur le téléphone (pinceau, gomme, couleurs, épaisseur, import "
        "d'image, résolution). À l'envoi, le dessin est stocké à la résolution cible et "
        "renvoyé en sortie (IMAGE + MASK issu du canal alpha : un fond transparent laisse "
        "le masque visible). Si le dessin stocké n'a pas la résolution cible, il est "
        "converti selon resize_mode (letterbox, crop ou scale)."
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

        Le calcul vit dans ``node_image.state_fingerprint`` : il est PARTAGÉ avec
        ``AIHImageCanvas`` (mêmes entrées, même contrat de cache — parité
        mécanique, verrouillée par un test).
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
        """Lit le dessin stocké, le convertit si besoin, rend ``(IMAGE, MASK)``.

        N'ÉCRIT JAMAIS : la seule écriture est l'envoi du téléphone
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
            raise ValueError(f"AIH Phone Canvas: invalid image_file ({exc}).")
        if not os.path.isfile(path):
            raise ValueError(NO_IMAGE_MESSAGE)
        return path

    @staticmethod
    def _mask_tensor(image):
        """``MASK`` = ``1 - alpha`` si l'image porte un alpha, sinon des zéros.

        ``image`` est déjà normalisée par ``node_image.load_image`` (``RGB`` ou
        ``RGBA``) : toute autre forme est traitée comme opaque. Sur cette node,
        un fond TRANSPARENT (défaut de la page de dessin) produit donc un masque
        qui couvre tout ce qui n'a pas été peint.
        """
        if image.mode == "RGBA":
            alpha = np.asarray(image.getchannel("A"), dtype=np.float32)
            return torch.from_numpy((1.0 - alpha / 255.0).astype(np.float32)).unsqueeze(0)
        return torch.zeros((1, image.size[1], image.size[0]))


# === ComfyUI node registration =============================================
# Une seule clé par node (décision utilisateur : aucun alias legacy, sinon la
# recherche « Add Node » affiche le node deux fois).
NODE_CLASS_MAPPINGS = {
    "AIHPhoneCanvas": AIHPhoneCanvas,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "AIHPhoneCanvas": "AIH Phone Canvas",
}

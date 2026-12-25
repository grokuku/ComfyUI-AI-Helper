# === Holaf Utilities - ADAPTATEUR PIL ↔ image_edits.render (renderer UNIQUE) ===
"""Pont entre les images Pillow du pack et le portage Python NORMATIF de la
brique ``holaf-image-editor`` (:mod:`.image_edits`).

Pourquoi ce module : le pack manipule des ``PIL.Image`` (vignettes, export)
alors que ``image_edits.render`` est un noyau PUR, sans dépendance, qui prend
des TABLEAUX d'octets RGBA + des masques ``{clé: {gray, w, h}}`` (même périmètre
que la brique JS, 0 LSB de parité). Ce fichier est le SEUL endroit où la
conversion a lieu : les deux sites d'appel du pack (vignette et export) passent
désormais par ici — un seul renderer, donc un seul rendu.

CHANGEMENT DE RENDU ASSUMÉ (décision utilisateur, aucune image éditée à ce
jour) : les ``.edt`` existants sont relus par le même schéma v2, mais rendus par
la brique (pivot de contraste 128 fixe, box blur entier, LUT de teinte) et NON
plus par les anciens noyaux Pillow (pivot = moyenne, ``ImageEnhance``,
``GaussianBlur``). Voir ``docs/RENDERER_CHANGE_NOTE.md`` et la route
``POST /holaf/images/edits/reset-thumbnails`` pour remettre à zéro les vignettes
des médias ``has_edit_file = 1``.

Notes :
  * l'image d'entrée n'est JAMAIS mutée (``render`` copie le tampon) ;
  * sans édition (``edit_data`` vide / sans contrôle ni crop), l'image est
    rendue TELLE QUELLE (aucune conversion de mode) ;
  * comme la brique, une dimension hors :data:`image_edits.CONTROL_LIMITS`
    lève ``ValueError`` (l'appelant décide : échec explicite, jamais un rendu
    silencieusement différent).
"""
from __future__ import annotations

import logging

from PIL import Image

from . import image_edits

logger = logging.getLogger(__name__)

#: Version du renderer utilisé (exposée dans les capacités de l'API web).
RENDERER_LABEL = f"holaf-image-editor {image_edits.VERSION}"


def pil_to_rgba(image):
    """``PIL.Image`` → ``(bytearray RGBA, w, h)`` (aucune mutation de l'entrée)."""
    if image.mode != "RGBA":
        image = image.convert("RGBA")
    return bytearray(image.tobytes()), image.width, image.height


def masks_to_engine(mask_images):
    """``{clé: PIL.Image 'L'}`` → ``{clé: {"gray": bytes, "w", "h"}}``.

    Les clés sont les références ``file`` des contrôles ``mask`` (convention du
    pack : ``edit/<base>_mask_<id>.png``), exactement ce que ``_find_mask`` de
    ``image_edits`` attend. Une entrée sans dimension exploitable est ignorée.
    Le masque est converti en niveaux de gris ``L`` s'il ne l'est pas déjà.
    """
    out = {}
    if not isinstance(mask_images, dict):
        return out
    for key, mask in mask_images.items():
        if key == "__legacy__":
            # Format pré-refactor (masque unique) : plus produit par l'UI ni lu
            # par _load_edit_mask ; la brique ne connaît que les masques de
            # segment référencés par un contrôle ``mask``.
            continue
        if not isinstance(mask, Image.Image):
            continue
        gray = mask if mask.mode == "L" else mask.convert("L")
        out[key] = {
            "gray": bytearray(gray.tobytes()),
            "w": gray.width,
            "h": gray.height,
        }
    return out


def render_edits_pil(image, edit_data, mask_images=None):
    """Applique ``edit_data`` (``.edt`` v1/v2/plat) à ``image`` via la brique.

    Retourne une NOUVELLE ``PIL.Image`` RGBA (ou ``image`` inchangée quand il
    n'y a rien à appliquer : ``edit_data`` non dict, sans contrôle et sans crop).
    """
    import json

    if not isinstance(edit_data, dict):
        return image
    # Rien à appliquer : ne pas convertir le mode (no-op strict pour les
    # médias sans édition, même si le .edt est un objet vide).
    if not edit_data.get("controls") and not edit_data.get("crop"):
        if not any(
            key in edit_data
            for key in ("brightness", "contrast", "saturation", "hue")
        ):
            return image

    rgba, w, h = pil_to_rgba(image)
    result = image_edits.render(rgba, w, h, edit_data, masks_to_engine(mask_images))
    for warning in result.get("warnings") or ():
        logger.info("[Holaf-EditRenderer] %s", json.dumps(warning, ensure_ascii=False))
    return Image.frombytes("RGBA", (result["w"], result["h"]), bytes(result["rgba"]))

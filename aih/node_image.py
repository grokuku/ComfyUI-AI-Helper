# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it under
# the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""node_image.py — logique de la node autonome « AIH Image Canvas ».

La node ``AIHImageCanvas`` (``nodes/holaf_image_canvas.py``) est un « mix »
Resolution Preset v2 + Load Image + éditeur miniPaint : elle possède SON image
(aucun lien avec la galerie), l'ouvre dans l'éditeur ``/minipaint/`` servi
same-origin par le pack, et la restitue en sortie.

Ce module porte ce que la node ET les routes HTTP partagent — jamais l'inverse
(il n'importe ni ``torch`` ni ``aiohttp``) :

  1. **RÉSOLUTION CIBLE — source unique du calcul** : :func:`target_size`
     appelle ``HolafResolutionPresetV2.get_resolution(...)[:2]`` (aucune
     recopie de la formule ni des tables ``MASTER_RESOLUTIONS`` /
     ``ASPECT_RATIOS``). Le front ne recalcule RIEN : il interroge
     ``GET /aih/node-image/size``. Le ratio « Random » est REFUSÉ ici : la
     node n'est pas un tirage aléatoire mais une cible d'édition stable ;
  2. **STOCKAGE** : ``<user_root>/data/node_images/img_<alnum>.png``
     (accesseur :func:`holaf_user_paths.resolved_node_images`), nom de base seul
     validé par :data:`NAME_RE` + confinement ``commonpath`` ;
  3. **VALIDATION** : magie PNG, plafond d'octets
     (``AIH_NODE_IMAGE_MAX_BYTES``, défaut 64 Mio), ``Image.open().verify()``
     et borne de pixels (:data:`MAX_IMAGE_PIXELS`) — un fichier refusé ne
     laisse AUCUN résidu sur le disque ;
  4. **CONVERSION** (:func:`convert`) : ``scale`` (étirement), ``crop``
     (``ImageOps.fit`` centré) et ``letterbox`` (``thumbnail`` puis collage
     centré sur canevas NOIR opaque). Appliquée à l'ouverture de l'éditeur
     (GET avec ``w``/``h``), en filet à la sauvegarde (POST) et en mémoire dans
     ``execute()`` si le fichier stocké n'est pas à la résolution cible.
"""

import importlib
import io
import logging
import os
import re
import sys
import tempfile

from PIL import Image, ImageOps

try:  # import à plat (aih/__init__.py a mis la racine du pack dans sys.path)
    import holaf_user_paths as _user_paths
except ImportError:  # pragma: no cover - pack importé comme package
    from .. import holaf_user_paths as _user_paths

# ── Constantes ─────────────────────────────────────────────────────────

logger = logging.getLogger("Holaf.NodeImage")

#: Racine du pack (ce module vit dans ``<pack>/aih/``).
_PACK_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

#: Dossier ``nodes/`` du pack (modules de nodes importés à plat par convention).
_NODES_DIR = os.path.join(_PACK_ROOT, "nodes")

#: Nom de base d'une image de node : ``img_ab12cd34.png``. AUCUN séparateur de
#: chemin, AUCUN point autre que l'extension, longueur bornée → un nom validé
#: ne peut pas désigner autre chose qu'un fichier du dossier ``node_images/``.
NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}\.png$")

#: Signature PNG (8 octets) : tout corps téléversé doit commencer par elle.
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

#: Modes de conversion acceptés (ordre = ordre du COMBO côté node).
RESIZE_MODES = ("letterbox", "crop", "scale")

#: Mode par défaut (aucune déformation, aucune perte : barres noires).
DEFAULT_RESIZE_MODE = "letterbox"

#: Plafond d'octets par image, surchargeable par variable d'environnement.
ENV_MAX_BYTES = "AIH_NODE_IMAGE_MAX_BYTES"
DEFAULT_MAX_BYTES = 64 * 1024 * 1024  # 64 Mio

#: Plancher du plafond : une valeur absurde (``0``, ``1``) ne doit pas rendre
#: la node inutilisable (une image PNG valide fait au moins quelques centaines
#: d'octets) — on BORNE BAS plutôt que de tout refuser.
MIN_MAX_BYTES = 64 * 1024

#: Dimensions acceptées pour une image stockée (miroir du garde-fou par côté de
#: la Resolution Preset v2 : 16384 px) et borne de pixels (anti « bombe de
#: décompression » : Pillow alloue w×h×canaux en mémoire).
MAX_SIDE = 16384
MAX_IMAGE_PIXELS = 128 * 1024 * 1024  # 134 Mpx

#: Noms de widgets de résolution réutilisés TELS QUELS depuis la node v2.
RESOLUTION_WIDGETS = ("model_type", "use_hd", "megapixels", "multiple_of", "orientation")


# ── Erreurs (portent le code HTTP attendu par les routes) ───────────────

class NodeImageError(Exception):
    """Erreur de la node canvas (message lisible, ``code`` HTTP associé)."""

    code = 400

    def __init__(self, message, code=None):
        super().__init__(message)
        if code is not None:
            self.code = code


class InvalidName(NodeImageError):
    """Nom de fichier refusé (traversée, extension, longueur, caractères)."""

    code = 403


class InvalidImage(NodeImageError):
    """Corps refusé : pas un PNG, image illisible ou dimensions démesurées."""

    code = 400


class ImageTooLarge(NodeImageError):
    """Corps au-delà du plafond d'octets."""

    code = 413


# ── Réutilisation de la node Resolution Preset v2 (source unique) ────────

_preset_module_cache = None


def _preset_module():
    """Module de la node Resolution Preset v2 (chargé PARESSEUSEMENT).

    L'import est PARESSEUX à dessein : le module v2 importe ``torch``, que les
    routes HTTP (``/aih/node-image/size``) n'ont aucune raison de charger au
    démarrage de ComfyUI.

    Deux noms sont tentés, dans cet ordre :
      1. ``holaf_resolution_preset_v2`` — l'import À PLAT des nodes du pack
         (``nodes/`` sur ``sys.path``) ;
      2. ``nodes.holaf_resolution_preset_v2`` — l'import package (tests).
    """
    global _preset_module_cache
    if _preset_module_cache is None:
        if _NODES_DIR not in sys.path:
            sys.path.insert(0, _NODES_DIR)
        try:
            module = importlib.import_module("holaf_resolution_preset_v2")
        except ImportError:
            module = importlib.import_module("nodes.holaf_resolution_preset_v2")
        _preset_module_cache = module
    return _preset_module_cache


def reset_preset_cache():
    """Oublie le module v2 mémorisé (utile aux tests, jamais au runtime)."""
    global _preset_module_cache
    _preset_module_cache = None


def resolution_input_specs():
    """Widgets de résolution réutilisés TELS QUELS depuis la node v2.

    Returns:
        dict: ``{nom: (type, options)}`` pour ``model_type``, ``use_hd``,
        ``megapixels``, ``multiple_of`` et ``orientation`` — copies
        superficielles, pour qu'un appelant ne puisse pas muter les options de
        la node v2.
    """
    required = _preset_module().HolafResolutionPresetV2.INPUT_TYPES()["required"]
    return {
        name: (required[name][0], dict(required[name][1]))
        for name in RESOLUTION_WIDGETS
    }


def ratio_options():
    """Ratios sélectionnables dans cette node : les cinq ratios, SANS « Random ».

    « Random » n'a aucun sens ici : la node vise une résolution d'édition
    stable (le canvas et le fichier stocké doivent garder la même taille d'un
    rechargement à l'autre).
    """
    return list(_preset_module().FIVE_RATIOS)


def aspect_ratio_default():
    """Défaut du widget ``aspect_ratio`` (repris de la v2, « Random » exclu)."""
    ratios = ratio_options()
    required = _preset_module().HolafResolutionPresetV2.INPUT_TYPES()["required"]
    default = str(dict(required["aspect_ratio"][1]).get("default", ""))
    if default in ratios:
        return default
    return ratios[0]


def target_size(model_type, use_hd, megapixels, multiple_of, aspect_ratio, orientation):
    """Résolution CIBLE (``(width, height)``) de la node canvas.

    Délègue intégralement à ``HolafResolutionPresetV2.get_resolution(...)[:2]``
    (SOURCE UNIQUE de la formule, des tables et des arrondis). ``use_image_ratio``
    est faux (la node n'a pas d'image d'entrée à mesurer) et ``image`` est
    ``None``.

    Raises:
        NodeImageError: ratio hors des cinq valeurs admises (dont « Random »).
    """
    module = _preset_module()
    ratio = str(aspect_ratio)
    if ratio not in module.FIVE_RATIOS:
        raise NodeImageError(
            "aspect_ratio invalide : '%s' (attendu : %s)"
            % (ratio, ", ".join(module.FIVE_RATIOS))
        )
    width, height, _label = module.HolafResolutionPresetV2().get_resolution(
        str(model_type),
        bool(use_hd),
        float(megapixels),
        int(multiple_of),
        ratio,
        bool(orientation),
        False,
        None,
    )
    return int(width), int(height)


# ── Paramètres de résolution reçus par HTTP ─────────────────────────────

_TRUE_WORDS = frozenset({"1", "true", "yes", "on", "y", "t"})
_FALSE_WORDS = frozenset({"0", "false", "no", "off", "n", "f", ""})


def _as_bool(raw, name):
    """Convertit une valeur de requête en booléen (formes admises strictes)."""
    if isinstance(raw, bool):
        return raw
    text = str(raw).strip().lower()
    if text in _TRUE_WORDS:
        return True
    if text in _FALSE_WORDS:
        return False
    raise NodeImageError("%s invalide : '%s' (attendu : true/false)" % (name, raw))


def parse_resolution_params(query):
    """Lit les 6 paramètres de résolution d'une query HTTP.

    Les VALEURS PAR DÉFAUT sont celles des widgets de la node (les mêmes que
    ``HolafResolutionPresetV2.INPUT_TYPES``) : une query partielle (ou vide) ne
    change donc rien à la résolution d'un workflow existant.

    Args:
        query: mapping (``request.query`` ou simple ``dict``).

    Returns:
        dict: les 6 arguments nommés de :func:`target_size`.

    Raises:
        NodeImageError: valeur illisible (message prêt à afficher, HTTP 400).
    """
    specs = resolution_input_specs()
    aspect_default = aspect_ratio_default()

    def raw(name, default=None):
        spec = specs.get(name)
        fallback = spec[1]["default"] if spec else default
        try:
            value = query.get(name)
        except Exception:  # pragma: no cover - mapping exotique
            value = None
        if value is None:
            return fallback
        text = str(value).strip()
        return fallback if text == "" else text

    try:
        megapixels = float(raw("megapixels"))
    except (TypeError, ValueError):
        raise NodeImageError("megapixels invalide : '%s'" % raw("megapixels"))
    try:
        multiple_of = int(float(raw("multiple_of")))
    except (TypeError, ValueError):
        raise NodeImageError("multiple_of invalide : '%s'" % raw("multiple_of"))

    return {
        "model_type": str(raw("model_type")),
        "use_hd": _as_bool(raw("use_hd"), "use_hd"),
        "megapixels": megapixels,
        "multiple_of": multiple_of,
        "aspect_ratio": str(raw("aspect_ratio", aspect_default)),
        "orientation": _as_bool(raw("orientation"), "orientation"),
    }


def parse_target_size(width, height):
    """Valide une taille cible FOURNIE PAR LE CLIENT (``(width, height)``).

    Réutilise les bornes de :func:`_check_dimensions` (côté max ``MAX_SIDE`` et
    budget de pixels) : une taille absurde est refusée AVANT toute allocation.

    Raises:
        NodeImageError: valeur non numérique, nulle ou démesurée.
    """
    try:
        target_w, target_h = int(width), int(height)
    except (TypeError, ValueError):
        raise NodeImageError("largeur/hauteur invalides")
    _check_dimensions((target_w, target_h))
    return target_w, target_h


def state_fingerprint(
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
    """Empreinte BON MARCHÉ de l'état d'une node canvas (clé de cache ComfyUI).

    PARTAGÉE par ``AIHImageCanvas`` (``nodes/holaf_image_canvas.py``) et
    ``AIHPhoneCanvas`` (``nodes/holaf_phone_canvas.py``) : les deux nodes ont
    les MÊMES entrées et le MÊME contrat de cache — un seul calcul, donc une
    parité mécanique (un test compare les deux empreintes).

    Elle change dès que : ``revision`` change (sauvegarde / dessin reçu), le
    fichier est réécrit (taille/mtime), ou la résolution cible change
    (``model_type``, ``use_hd``, ``megapixels``, ``multiple_of``,
    ``aspect_ratio``, ``orientation``). Fichier absent ou nom invalide → suffixe
    ``missing`` (une première sauvegarde invalide donc bien le cache).

    Returns:
        str: empreinte déterministe, jamais vide.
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
        path = path_for(str(image_file or "").strip())
    except NodeImageError:
        parts.append("missing")
        return "-".join(parts)
    if not os.path.isfile(path):
        parts.append("missing")
        return "-".join(parts)
    try:
        stat = os.stat(path)
        parts.append(f"{stat.st_size}:{stat.st_mtime_ns}")
        width, height = target_size(
            model_type, use_hd, megapixels, multiple_of, aspect_ratio, orientation
        )
        parts.append(f"{width}x{height}")
    except Exception:  # pragma: no cover - défense : jamais casser le cache
        logger.warning("[AIH NodeImage] empreinte d'état dégradée", exc_info=True)
        parts.append("unreadable")
    return "-".join(parts)


def parse_resize_mode(raw):
    """Valide un mode de conversion (défaut : ``letterbox``)."""
    mode = str(raw or DEFAULT_RESIZE_MODE).strip().lower()
    if mode not in RESIZE_MODES:
        raise NodeImageError(
            "mode invalide : '%s' (attendu : %s)" % (raw, ", ".join(RESIZE_MODES))
        )
    return mode


def max_bytes():
    """Plafond d'octets par image (``AIH_NODE_IMAGE_MAX_BYTES``, défaut 64 Mio).

    Lu à CHAQUE appel : la variable d'environnement prend effet sans redémarrage
    (et un test peut l'abaisser sans toucher au code).
    """
    raw = os.environ.get(ENV_MAX_BYTES, "")
    value = DEFAULT_MAX_BYTES
    if raw:
        try:
            value = int(str(raw).strip())
        except (TypeError, ValueError):
            value = DEFAULT_MAX_BYTES
    return max(MIN_MAX_BYTES, value)


# ── Stockage ───────────────────────────────────────────────────────────

def node_images_dir(root=None):
    """Dossier des images de la node (``<user_root>/data/node_images``)."""
    return _user_paths.resolved_node_images(root)


def is_valid_name(name):
    """True si ``name`` est un nom de base acceptable (``img_ab12cd34.png``)."""
    return isinstance(name, str) and bool(NAME_RE.match(name))


def validate_name(name):
    """Valide un nom de fichier ; lève :class:`InvalidName` sinon.

    Refuse explicitement (message dédié) toute tentative de traversée : le nom
    est un NOM DE BASE, jamais un chemin.
    """
    if not isinstance(name, str) or not name:
        raise InvalidName("nom d'image manquant")
    if "/" in name or "\\" in name or ".." in name or "\x00" in name:
        raise InvalidName("nom d'image refusé (chemin interdit)")
    if not NAME_RE.match(name):
        raise InvalidName(
            "nom d'image invalide : '%s' (attendu : [A-Za-z0-9_-]{1,64}.png)" % name
        )
    return name


def path_for(name, root=None):
    """Chemin absolu de ``<node_images>/<name>``, confiné au dossier.

    DOUBLE barrière (motif ``minipaint_routes._vendor_file``) :
      1. :func:`validate_name` refuse ``/``, ``\\``, ``..`` et tout caractère
         hors ``[A-Za-z0-9_-]`` ;
      2. confinement ``realpath`` + ``os.path.commonpath`` (ce que le premier
         test ne voit pas : lien symbolique, casse exotique).

    Raises:
        InvalidName: nom invalide ou sortie du dossier.
    """
    validate_name(name)
    base = node_images_dir(root)
    try:
        base_real = os.path.realpath(base)
        target = os.path.realpath(os.path.join(base_real, name))
    except OSError as exc:  # pragma: no cover - défense
        raise InvalidName("chemin d'image illisible : %s" % exc)
    if os.path.dirname(target) != base_real:
        raise InvalidName("nom d'image hors du dossier des images de node")
    return target


def exists(name, root=None):
    """L'image ``name`` est-elle présente dans le dossier de la node ?"""
    try:
        return os.path.isfile(path_for(name, root))
    except InvalidName:
        return False


# ── Validation PNG ─────────────────────────────────────────────────────

def check_png_magic(data):
    """Vérifie la signature PNG des premiers octets (``InvalidImage`` sinon)."""
    if not isinstance(data, (bytes, bytearray)) or bytes(data[:8]) != PNG_MAGIC:
        raise InvalidImage("le corps n'est pas un PNG (signature absente)")


def _check_dimensions(size):
    """Borne les dimensions déclarées (anti bombe de décompression)."""
    try:
        width, height = int(size[0]), int(size[1])
    except (TypeError, ValueError, IndexError):
        raise InvalidImage("dimensions illisibles")
    if width <= 0 or height <= 0:
        raise InvalidImage("dimensions nulles")
    if width > MAX_SIDE or height > MAX_SIDE:
        raise InvalidImage(
            "image trop grande : %dx%d (maximum %d px par côté)" % (width, height, MAX_SIDE)
        )
    if width * height > MAX_IMAGE_PIXELS:
        raise InvalidImage(
            "image trop grande : %dx%d dépasse %d pixels" % (width, height, MAX_IMAGE_PIXELS)
        )


def normalize(img):
    """Ramène une image PIL à ``RGB`` (ou ``RGBA`` si elle porte un alpha)."""
    mode = img.mode
    if mode in ("RGB", "RGBA"):
        return img
    if mode == "P" and "transparency" in img.info:
        return img.convert("RGBA")
    if mode in ("LA", "PA", "La", "RGBa"):
        return img.convert("RGBA")
    return img.convert("RGB")


def _load(source):
    """Ouvre, borne et valide ``source`` (chemin OU octets) ; ``InvalidImage`` sinon."""
    is_bytes = isinstance(source, (bytes, bytearray))

    def opener():
        return io.BytesIO(source) if is_bytes else source

    try:
        with Image.open(opener()) as probe:
            _check_dimensions(probe.size)
            probe.verify()
        with Image.open(opener()) as image:
            image.load()
            return normalize(image.copy())
    except NodeImageError:
        raise
    except Exception as exc:  # PIL lève des types variés (OSError, SyntaxError…)
        raise InvalidImage("image PNG invalide : %s" % exc)


def load_image(path):
    """Ouvre et VALIDE une image stockée (``InvalidImage`` si elle est illisible).

    ``Image.open`` ne décode aucun pixel : la borne de dimensions est vérifiée
    AVANT tout chargement mémoire, puis ``verify()`` contrôle l'intégrité du
    fichier. L'image rendue est normalisée (``RGB``/``RGBA``) et DÉTACHÉE du
    fichier (le descripteur est refermé).
    """
    try:
        with open(path, "rb") as handle:
            magic = handle.read(8)
    except OSError as exc:
        raise InvalidImage("image illisible : %s" % exc)
    check_png_magic(magic)
    return _load(path)


def load_image_bytes(data):
    """Même contrat que :func:`load_image` pour un corps reçu par HTTP."""
    check_png_magic(bytes(data[:8]))
    return _load(bytes(data))


# ── Conversion ─────────────────────────────────────────────────────────

def convert(img, width, height, mode=DEFAULT_RESIZE_MODE):
    """Ramène ``img`` à ``width`` × ``height`` selon ``mode``.

    * ``scale``     : étirement (``resize`` LANCZOS) — déforme si le ratio change ;
    * ``crop``      : ``ImageOps.fit`` centré (recadre, ne déforme pas) ;
    * ``letterbox`` : l'image est réduite pour tenir dans la cible
      (``thumbnail``, jamais agrandie), puis collée au CENTRE d'un canevas NOIR
      OPAQUE de la taille demandée — les barres sont donc noires, et l'alpha
      éventuel de la source est composé dans la zone image.

    La sortie a EXACTEMENT la taille demandée (sauf si la source y est déjà).
    """
    mode = parse_resize_mode(mode)
    target_w, target_h = int(width), int(height)
    if target_w <= 0 or target_h <= 0:
        raise NodeImageError("résolution cible invalide : %dx%d" % (target_w, target_h))
    _check_dimensions((target_w, target_h))

    source = normalize(img)
    if source.size == (target_w, target_h):
        return source

    if mode == "scale":
        return source.resize((target_w, target_h), Image.LANCZOS)

    if mode == "crop":
        return ImageOps.fit(
            source, (target_w, target_h), method=Image.LANCZOS, centering=(0.5, 0.5)
        )

    # letterbox
    fitted = source.copy()
    fitted.thumbnail((target_w, target_h), Image.LANCZOS)
    canvas = Image.new("RGB", (target_w, target_h), (0, 0, 0))
    left = (target_w - fitted.width) // 2
    top = (target_h - fitted.height) // 2
    if fitted.mode == "RGBA":
        # L'alpha de la zone image est composé sur le noir (bords opaques).
        canvas.paste(fitted, (left, top), fitted)
    else:
        canvas.paste(fitted, (left, top))
    return canvas


# ── Écriture atomique ──────────────────────────────────────────────────

def write_atomic(path, data):
    """Écrit ``data`` (octets) dans ``path`` : tmp + fsync + ``os.replace``.

    Un lecteur concurrent voit soit l'ancien fichier, soit le nouveau — jamais
    un fichier tronqué. En cas d'échec, le fichier temporaire est supprimé :
    aucun résidu dans le dossier.

    Returns:
        str: ``path``.
    """
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".aih-node-image-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:  # pragma: no cover - déjà déplacé ou supprimé
            pass
        raise
    try:  # durabilité de l'entrée de dossier (best-effort, non bloquant)
        dir_fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError:  # pragma: no cover - système de fichiers sans fsync dossier
        pass
    return path


def png_bytes(img):
    """Encode une image PIL en PNG (octets)."""
    buffer = io.BytesIO()
    img.save(buffer, format="PNG")
    return buffer.getvalue()


def stat_info(path):
    """Métadonnées d'une image stockée : ``{width, height, mtime, rev}``.

    ``rev`` est un jeton de fraîcheur CÔTÉ SERVEUR (``st_mtime_ns``) : il change
    à chaque écriture, sans dépendre de l'horloge du navigateur.
    """
    stat = os.stat(path)
    with Image.open(path) as probe:
        width, height = probe.size
    return {
        "width": int(width),
        "height": int(height),
        "mtime": float(stat.st_mtime),
        "rev": int(stat.st_mtime_ns),
    }

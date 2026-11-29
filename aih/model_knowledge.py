# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""model_knowledge.py — base de connaissance des modèles (Phase A).

BUT : savoir ce qu'est un fichier de modèle (rôle dans la pile, famille de
base, nombre de canaux latents) SANS charger un seul tenseur, pour que Blobby
arrête de proposer une VAE incompatible ou un text encoder de la mauvaise
famille.

Principes (contraintes dures du chantier) :

  * **Aucune dépendance** : ``json``, ``struct``, ``os``, ``sqlite3`` seulement.
    Jamais ``safetensors``, jamais ``torch``, jamais ``numpy``. Le header
    safetensors est lu à la main (8 octets de longueur + JSON).
  * **Aucune écriture dans ``models/``** : ce module ne fait que lire.
  * **Lecture BORNÉE** : un header absurdement grand est refusé (plafond
    ``SAFETENSORS_MAX_HEADER_BYTES``) ; un GGUF n'est lu que sur
    ``GGUF_MAX_BYTES`` au-delà de son entête fixe. Un fichier hostile ne peut
    ni saturer la mémoire ni faire crasher le scan.
  * **``.ckpt`` / ``.pt`` / ``.pth`` / ``.bin`` ne sont JAMAIS désérialisés**
    (``pickle`` = exécution de code arbitraire, et sans ``torch`` de toute
    façon illisible) : on retombe sur le NOM de fichier.
  * **La métadonnée est un bonus, les tenseurs priment.** Chez l'utilisateur
    réel, ``__metadata__`` est souvent réduit à ``{'format': 'pt'}`` : toute la
    détection repose sur les noms de tenseurs, puis sur le nom de fichier.

Le bug corrigé ici (mesuré sur les données réelles) : une détection en
PRÉFIXE ne trouve rien, parce que dans un checkpoint les tenseurs sont
PRÉFIXÉS (``model.diffusion_model.double_blocks.*``,
``first_stage_model.decoder.conv_in.weight``, ``cond_stage_model.…``). Toute
la détection est donc en SOUS-CHAÎNE (cf. :class:`TensorIndex`).
"""

import json
import os
import struct

# ─── Plafonds (durs) ─────────────────────────────────────────────────────────

#: Longueur maximale du JSON de header safetensors acceptée. Au-delà on refuse
#: (header corrompu ou hostile) : on ne charge JAMAIS 200 Mo de JSON.
SAFETENSORS_MAX_HEADER_BYTES = 200_000_000

#: Plafond de lecture d'un en-tête GGUF (entête fixe + bloc clé/valeur).
#: Mesuré : ``qwen3-vl-4b-instruct-heretic-q8_0.gguf`` provoque un
#: ``MemoryError`` si on lit tout ; au-delà du plafond on rend ``unknown``.
GGUF_MAX_BYTES = 16 * 1024 * 1024

#: En dessous de cette taille, un fichier de ``vae/`` est une VAE de
#: PRÉVISUALISATION (``taesd_decoder``, ``taesdxl_decoder`` : 0,00 Go) : jamais
#: proposée comme VAE de rendu.
VAE_APPROX_MAX_BYTES = 100 * 1024 * 1024

#: Marqueur de rôle « VAE de prévisualisation » (jamais proposé comme VAE).
ROLE_VAE_APPROX = "vae_approx"

# ─── Rôles de pile ───────────────────────────────────────────────────────────

#: Catégorie ComfyUI (dossier) → rôle de pile. Les deux noms historiques et
#: modernes pointent le MÊME dossier chez l'utilisateur :
#: ``text_encoders``/``clip`` et ``diffusion_models``/``unet``.
MODEL_TYPE_ROLE = {
    "checkpoints": "checkpoint",
    "vae": "vae",
    "vae_approx": ROLE_VAE_APPROX,
    "text_encoders": "text_encoder",
    "clip": "text_encoder",
    "diffusion_models": "diffusion_model",
    "unet": "diffusion_model",
    "loras": "lora",
    "upscale_models": "upscale",
    "controlnet": "controlnet",
    "clip_vision": "clip_vision",
    "audio_encoders": "audio_encoder",
    "embeddings": "embedding",
    "style_models": "style_model",
    "photomaker": "photomaker",
    "gligen": "gligen",
    "hypernetworks": "hypernetwork",
    "svd": "diffusion_model",
    "ipadapter": "ipadapter",
    "animatediff_models": "animatediff",
    "animatediff_motion_lora": "lora",
    "diffusers": "diffusion_model",
}

#: Extensions reconnues par le scan (``.gguf`` inclus — il manquait au scanner
#: historique ``KNOWN_MODEL_EXTENSIONS`` de ``nodes/holaf_model_manager.py``).
MODEL_FILE_EXTENSIONS = frozenset(
    {".safetensors", ".sft", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".onnx"}
)

#: Extensions volontairement NON désérialisées (pickle) : repli par nom.
OPAQUE_EXTENSIONS = frozenset({".ckpt", ".pt", ".pth", ".bin"})

#: Suffixes de VAE de prévisualisation (0,00–0,02 Go chez l'utilisateur).
VAE_APPROX_NAME_MARKERS = ("taesd", "taesdxl", "taeltx", "vae_approx", "vae-approx")


# ─── Décision canaux latents → famille ──────────────────────────────────────
#
# Table MESURÉE chez l'utilisateur (``decoder.conv_in.weight`` ``shape[1]``) :
#
#   4   → SDXL (sdxl_vae, sdxl_vae_fp16_Fix, TRCVAE, kohakuXLBeta_VAE) et
#         SDXL-compatibles (playgroundV2_VAE, pixart_sigma_vae) — et SD1.5,
#         SD2.x : 4 canaux NE distingue PAS SD1.5 de SDXL ;
#   16  → Flux (ae.safetensors « Flux.1-AE », ultrafluxVAE) et HiDream ;
#   32  → Flux 2 (flux2-vae), MoS, Sana ;
#   128 → LTX 2.5.
#
# C'est un INDICE, jamais une conclusion : le discriminant fiable reste la
# famille (metadata + nom + marqueurs de tenseurs).
LATENT_CHANNELS_FAMILIES = {
    4: ("sdxl", "sd15", "sd2", "playground", "pixart"),
    16: ("flux", "hidream", "sd3"),
    32: ("flux2", "mos", "sana"),
    128: ("ltxv",),
}

#: Canaux latents ATTENDUS d'une famille de modèle (None = non mesuré ici :
#: aucune conclusion n'est tirée, on ne devine pas).
FAMILY_LATENT_CHANNELS = {
    "sd15": 4,
    "sd2": 4,
    "sdxl": 4,
    "playground": 4,
    "pixart": 4,
    "sd3": 16,
    "flux": 16,
    "hidream": 16,
    "flux2": 32,
    "mos": 32,
    "sana": 32,
    "ltxv": 128,
}

#: Profil court par famille : canaux attendus + text encoders attendus.
#: Sert aux « hints » rendus par l'outil Blobby (``vae_hint``/``te_hint``) et
#: au validateur de pile. Une famille absente = aucune assertion.
FAMILY_PROFILE = {
    "sd15": {"channels": 4, "te": "clip_l"},
    "sd2": {"channels": 4, "te": "clip_l"},
    "sdxl": {"channels": 4, "te": "clip_l+clip_g"},
    "playground": {"channels": 4, "te": "clip_l+clip_g"},
    "pixart": {"channels": 4, "te": "t5"},
    "sd3": {"channels": 16, "te": "clip_l+t5"},
    "flux": {"channels": 16, "te": "clip_l+t5"},
    "hidream": {"channels": 16, "te": "clip_l+t5"},
    "flux2": {"channels": 32, "te": "t5"},
    "mos": {"channels": 32, "te": "t5"},
    "sana": {"channels": 32, "te": "t5"},
    "ltxv": {"channels": 128, "te": "t5"},
    "wan": {"te": "umt5"},
    "hunyuan": {"te": "clip_l+t5"},
    "mochi": {"te": "t5"},
    "qwen_image": {"te": "qwen"},
    "kolors": {"te": "clip_l+clip_g"},
}

#: Groupes de compatibilité VAE : deux familles du même groupe partagent le
#: même espace latent (VAE interchangeables). Volontairement MINIMAL : on
#: n'ajoute que ce qui est mesuré/sûr. Une famille absente = pas de conclusion.
VAE_COMPAT_GROUPS = {
    "sd1x": ("sd15", "sd2"),
    "sdxl": ("sdxl", "playground", "pixart"),
    "sd3": ("sd3",),
    "flux": ("flux",),
    "hidream": ("hidream",),
    "flux2": ("flux2",),
    "mos": ("mos",),
    "sana": ("sana",),
    "ltxv": ("ltxv",),
}


def vae_compat_group(family):
    """Groupe de compatibilité VAE d'une famille, ou ``None``."""
    if not family:
        return None
    for group, families in VAE_COMPAT_GROUPS.items():
        if family in families:
            return group
    return None


# ─── Repli par NOM de fichier ────────────────────────────────────────────────
#
# Transcription NORMALISÉE des règles de ``MODEL_FAMILY_KEYWORDS``
# (``nodes/holaf_model_manager.py``, règles de repli déjà écrites) étendue aux
# familles mesurées chez l'utilisateur. Ordre = priorité (du plus spécifique au
# plus général : « flux2 » avant « flux », « qwen_image » avant « qwen »,
# « umt5 » avant « t5 »).
#
# Note : ``MODEL_FAMILY_KEYWORDS`` rend un libellé d'affichage (« SDXL »,
# « Flux ») destiné à l'UI ; ici on normalise en identifiant de FAMILLE utilisé
# par le validateur de pile. Les deux tables sont verrouillées par un test qui
# vérifie que chaque libellé historique a une correspondance normalisée.
FILENAME_FAMILY_RULES = (
    # Vidéo et modèles récents (avant les règles génériques)
    ("ltxv", ("ltxv", "ltx-video", "ltx_video", "ltx2", "ltx-2", "ltx_2", "ltx")),
    ("wan", ("wan2.2", "wan2.1", "wan2", "wan_2", "wan-2", "wanx")),
    ("hunyuan", ("hunyuan",)),
    ("mochi", ("mochi",)),
    ("sana", ("sana",)),
    ("mos", ("moss",)),
    ("ace", ("ace_", "ace-", "ace1", "ace-step")),
    ("flux2", ("flux2", "flux-2", "flux.2")),
    ("flux", ("flux",)),
    ("hidream", ("hidream", "hi-dream", "hi_dream")),
    ("sd3", ("sd3", "sd_3", "stable-diffusion-3", "stable_diffusion_3")),
    ("sdxl", (
        "sdxl", "sd_xl", "sdxl_turbo", "sdxlturbo", "sdxl_lightning",
        "sdxllightning", "pony", "illustrious", "noobai", "hotshotxl",
    )),
    ("sd2", ("sd2.1", "sd21", "sd2.0", "sd20", "768-v", "stable-diffusion-2")),
    ("sd15", (
        "sd1.5", "sd15", "sd_15", "v1-5", "v1.5", "sd-1.5",
        # VAEs canoniques SD1.5 que rien d'autre ne nomme :
        "vae-ft-mse", "vae-ft-ema", "840000", "kl-f8", "anything-v3",
    )),
    ("sd1x", ("sd1",)),
    ("playground", ("playground",)),
    ("pixart", ("pixart",)),
    ("kolors", ("kolors",)),
    ("aura", ("auraflow", "aura-flow", "aura_flow")),
    ("cascade", ("stable_cascade", "stablecascade", "wuerstchen")),
    ("deepfloyd", ("deepfloyd",)),
    ("kandinsky", ("kandinsky",)),
    ("qwen_image", ("qwen_image", "qwen-image", "qwenimage")),
    # Text encoders (un nom de TE arrive surtout dans text_encoders/ et clip/)
    ("umt5", ("umt5",)),
    ("t5", ("t5xxl", "t5-xl", "t5_xxl", "t5")),
    ("clip_g", ("clip_g", "clip-g", "clipg", "clip_l_g")),
    ("clip_l", ("clip_l", "clip-l", "clipl")),
    ("clip_vision", ("clip_vision", "clipvision", "sigclip", "vit-l", "vit-h")),
    ("qwen", ("qwen",)),
    ("gemma", ("gemma",)),
    ("llama", ("llama",)),
    ("mistral", ("mistral",)),
)

#: Libellé d'affichage de ``MODEL_FAMILY_KEYWORDS`` → famille normalisée.
#: (Sert au test de cohérence entre les deux tables ; aucune donnée perdue.)
LEGACY_LABEL_FAMILY = {
    "Hunyuan-DiT": "hunyuan",
    "Hunyuan": "hunyuan",
    "Flux": "flux",
    "Kolors": "kolors",
    "Playground v2.5": "playground",
    "Playground v2": "playground",
    "Playground": "playground",
    "PixArt-Σ": "pixart",
    "PixArt-α": "pixart",
    "PixArt": "pixart",
    "Stable Cascade": "cascade",
    "Würstchen": "cascade",
    "AuraFlow": "aura",
    "DeepFloyd IF": "deepfloyd",
    "Kandinsky 3.x": "kandinsky",
    "Kandinsky 2.x": "kandinsky",
    "Kandinsky": "kandinsky",
    "SDXL Turbo": "sdxl",
    "SDXL Lightning": "sdxl",
    "SDXL": "sdxl",
    "Pony": "sdxl",
    "SD 2.1": "sd2",
    "SD 2.0": "sd2",
    "SD 2.x": "sd2",
    "SD 1.5": "sd15",
    "SD 1.x": "sd1x",
    "SVD XT": "svd",
    "SVD": "svd",
    "AnimateDiff": "animatediff",
    "HotshotXL": "sdxl",
    "VideoCrafter": "videocrafter",
    "Latte": "latte",
    "OpenSora": "opensora",
    "SSD-1B": "sdxl",
    "SegMoE": "segmoe",
    "Yamer": "yamer",
    "LCM": "lcm",
    "Hyper-SD": "hyper_sd",
}


def family_from_filename(filename, model_type=None):
    """Famille normalisée déduite du NOM de fichier (repli obligatoire).

    Rend ``None`` quand aucun motif ne correspond (jamais « Autre » : le
    validateur distingue « inconnu » de « générique »).
    """
    if not filename:
        return None
    lowered = str(filename).replace("\\", "/").rsplit("/", 1)[-1].lower()
    for family, keywords in FILENAME_FAMILY_RULES:
        for keyword in keywords:
            if keyword in lowered:
                return family
    return None


# ─── Marqueurs de tenseurs (SOUS-CHAÎNE, jamais préfixe) ─────────────────────

#: Règle de détection : (famille, groupes de marqueurs) — la règle matche quand
#: CHAQUE groupe a au moins un marqueur présent. Les marqueurs sont cherchés en
#: SOUS-CHAÎNE (dans un checkpoint ils sont préfixés).
TENSOR_FAMILY_RULES = (
    ("flux", (("double_blocks.",), ("single_blocks.",))),
    ("sd3", (("joint_blocks.",),)),
    ("t5", (("encoder.block.",),)),
    ("clip", (("text_model.encoder.layers.",),)),
    ("llm", (("model.layers.",), ("self_attn", "embed_tokens"))),
)

#: Marqueurs structurels complémentaires (rôle, pas famille).
MARKER_EMBEDDED_VAE = "first_stage_model."
MARKER_EMBEDDED_TE = "cond_stage_model."
MARKER_CLIP_G = "text_projection"  # CLIP-G (ViT-bigG) et pas CLIP-L

#: Suffixe du tenseur qui porte le nombre de canaux latents d'une VAE. Couvre
#: ``decoder.conv_in.weight`` ET ses formes préfixées
#: (``first_stage_model.decoder.conv_in.weight``).
LATENT_CHANNELS_SUFFIX = "decoder.conv_in.weight"


class TensorIndex:
    """Index des noms de tenseurs d'un header safetensors.

    Le bug corrigé : chercher les marqueurs en PRÉFIXE renvoie toujours faux
    dans un checkpoint, où ils sont préfixés
    (``model.diffusion_model.double_blocks.0.img_attn.qkv.weight``). Ici toute
    recherche est en SOUS-CHAÎNE, mais sans le balayage naïf O(noms × marqueurs) :

      1. **une seule passe** sur les noms pour collecter l'ensemble des
         SEGMENTS (découpe sur ``.``) — l'ensemble est très petit devant le
         nombre de tenseurs (quelques centaines de segments pour 8000
         tenseurs) ;
      2. **pré-filtre en O(1)** : tout marqueur contenu dans un nom est contenu
         dans l'un de ses segments (un marqueur sans point, ou dont le point
         final ferme un segment). Le pré-filtre ``tête_de_marqueur in
         segments_joints`` est donc une condition NÉCESSAIRE : quand il est
         faux, aucun balayage n'est fait ;
      3. **balayage des noms** seulement quand le pré-filtre passe (rare : les
         marqueurs effectivement présents), avec mémoïsation par marqueur.
    """

    __slots__ = ("names", "count", "_segment_blob", "_cache")

    def __init__(self, names):
        self.names = names if isinstance(names, list) else list(names or ())
        self.count = len(self.names)
        segments = set()
        for name in self.names:
            if not name:
                continue
            for segment in str(name).split("."):
                if segment:
                    segments.add(segment)
        # Séparateur '\n' : un marqueur ne peut pas chevaucher deux segments.
        self._segment_blob = "\n".join(sorted(segments))
        self._cache = {}

    def contains(self, marker):
        """Vrai si ``marker`` apparaît en SOUS-CHAÎNE dans au moins un nom."""
        if not marker:
            return False
        cached = self._cache.get(marker)
        if cached is not None:
            return cached
        lead = marker.split(".", 1)[0]
        if lead and lead not in self._segment_blob:
            # Condition nécessaire violée : aucun balayage (cas courant).
            self._cache[marker] = False
            return False
        found = False
        for name in self.names:
            if name and marker in name:
                found = True
                break
        self._cache[marker] = found
        return found

    def any_of(self, markers):
        return any(self.contains(m) for m in markers)

    def all_of(self, groups):
        return all(self.any_of(g) for g in groups)


def build_tensor_index(header):
    """Construit le :class:`TensorIndex` d'un header savetensors (hors métadonnées)."""
    if not isinstance(header, dict):
        return TensorIndex(())
    return TensorIndex([k for k in header.keys() if k != "__metadata__"])


# ─── Lecture des headers ─────────────────────────────────────────────────────

def read_safetensors_header(path, max_header_bytes=None):
    """Lit le header JSON d'un ``.safetensors`` SANS charger un tenseur.

    Format : 8 octets little-endian ``<Q`` = N (longueur du JSON), puis N
    octets de JSON UTF-8 ``{nom_tenseur: {dtype, shape, data_offsets},
    "__metadata__": {...}}``.

    Returns:
        ``(header, header_bytes, error)`` — ``header`` vaut ``None`` en cas
        d'échec, ``error`` est alors un code court (``short``,
        ``header_too_large``, ``bad_json``, ``not_object``, ``io_error``).
    """
    if max_header_bytes is None:
        # LU À L'APPEL (jamais une valeur figée dans la signature) : le plafond
        # reste réglable et testable.
        max_header_bytes = SAFETENSORS_MAX_HEADER_BYTES
    try:
        with open(path, "rb") as handle:
            prefix = handle.read(8)
            if len(prefix) != 8:
                return None, None, "short"
            (length,) = struct.unpack("<Q", prefix)
            if length <= 0 or length > max_header_bytes:
                # Header absurde (corrompu ou hostile) : refus AVANT lecture.
                return None, 8, "header_too_large"
            raw = handle.read(length)
            if len(raw) != length:
                return None, 8 + len(raw), "short"
    except OSError:
        return None, None, "io_error"
    try:
        header = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None, 8 + len(raw), "bad_json"
    if not isinstance(header, dict):
        return None, 8 + len(raw), "not_object"
    return header, 8 + len(raw), None


#: Types de valeurs GGUF scalaires : (taille, kind). ``None`` = type non géré
#: (tableau/chaîne) : le parsing s'arrête là, sans erreur.
_GGUF_SCALARS = {
    0: (1, "u8"), 1: (1, "i8"), 2: (2, "u16"), 3: (2, "i16"),
    4: (4, "u32"), 5: (4, "i32"), 6: (4, "f32"), 7: (1, "bool"),
    10: (8, "u64"), 11: (8, "i64"), 12: (8, "f64"),
}
_GGUF_STRING = 8
_GGUF_ARRAY = 9


def read_gguf_metadata(path, max_bytes=None):
    """Lit l'en-tête GGUF en LECTURE BORNÉE (``max_bytes``).

    Le plafond est la correction du ``MemoryError`` mesuré sur
    ``qwen3-vl-4b-instruct-heretic-q8_0.gguf`` : au-delà, on rend ce qu'on a
    (souvent ``general.architecture`` et ``general.name``, qui sont en tête de
    fichier) avec ``error='cap'`` — jamais de crash, jamais de lecture totale.

    Returns:
        ``(kv, header_bytes, error)`` — ``kv`` = dict des clés/valeurs
        scalaires ou chaînes lues avant le plafond.
    """
    kv = {}
    if max_bytes is None:
        # LU À L'APPEL : le plafond GGUF est une constante du module, pas une
        # valeur figée dans la signature.
        max_bytes = GGUF_MAX_BYTES
    try:
        with open(path, "rb") as handle:
            fixed = handle.read(24)
            if len(fixed) != 24 or fixed[:4] != b"GGUF":
                return None, None, "magic"
            version = struct.unpack("<I", fixed[4:8])[0]
            kv_count = struct.unpack("<Q", fixed[16:24])[0]
            # UNE seule lecture bornée : le plafond est structurel.
            buffer = handle.read(max_bytes)
    except OSError:
        return None, None, "io_error"
    kv["version"] = version
    offset = 0
    error = None
    if len(buffer) >= max_bytes:
        # Le fichier dépasse le plafond : on parse ce qui est dans la fenêtre.
        error = "cap"
    for _ in range(min(int(kv_count), 4096)):
        parsed = _gguf_parse_kv(buffer, offset)
        if parsed is None:
            error = error or "truncated"
            break
        key, value, offset = parsed
        if key:
            kv[key] = value
    return kv, 24 + offset, error


def _gguf_read_string(buffer, offset):
    if offset + 8 > len(buffer):
        return None
    (length,) = struct.unpack("<Q", buffer[offset:offset + 8])
    offset += 8
    if length > len(buffer) - offset:
        return None
    try:
        value = buffer[offset:offset + length].decode("utf-8", "replace")
    except Exception:  # pragma: no cover - decode tolérant
        return None
    return value, offset + length


def _gguf_parse_kv(buffer, offset):
    """Parse une paire clé/valeur ; ``None`` si elle sort de la fenêtre lue."""
    key_part = _gguf_read_string(buffer, offset)
    if key_part is None:
        return None
    key, offset = key_part
    if offset + 4 > len(buffer):
        return None
    (value_type,) = struct.unpack("<I", buffer[offset:offset + 4])
    offset += 4
    if value_type == _GGUF_STRING:
        value_part = _gguf_read_string(buffer, offset)
        if value_part is None:
            return None
        value, offset = value_part
        return key, value, offset
    scalar = _GGUF_SCALARS.get(value_type)
    if scalar is None:
        # Tableau (tokens, merges…) ou type inconnu : on s'arrête proprement.
        return None
    size, kind = scalar
    if offset + size > len(buffer):
        return None
    chunk = buffer[offset:offset + size]
    if kind == "f32":
        value = struct.unpack("<f", chunk)[0]
    elif kind == "f64":
        value = struct.unpack("<d", chunk)[0]
    elif kind == "bool":
        value = chunk[0] != 0
    else:
        value = int.from_bytes(chunk, "little", signed=kind.startswith("i"))
    return key, value, offset + size


# ─── Métadonnées safetensors ─────────────────────────────────────────────────

METADATA_KEYS = (
    "modelspec.architecture",
    "ss_base_model_version",
    "modelspec.title",
    "general.architecture",
)


def header_metadata(header):
    """Extrait ``__metadata__`` (dict) d'un header safetensors, ou ``{}``."""
    if not isinstance(header, dict):
        return {}
    meta = header.get("__metadata__")
    return meta if isinstance(meta, dict) else {}


def selected_metadata(meta):
    """Ne garde que les clés utiles (``METADATA_KEYS``), valeurs en ``str``."""
    out = {}
    if not isinstance(meta, dict):
        return out
    for key in METADATA_KEYS:
        value = meta.get(key)
        if isinstance(value, (str, int, float)) and str(value).strip():
            out[key] = str(value).strip()
    return out


def latent_channels_from_header(header):
    """Canaux latents d'une VAE depuis ``…decoder.conv_in.weight`` ``shape[1]``.

    ``endswith`` couvre les formes préfixées
    (``first_stage_model.decoder.conv_in.weight``) — c'est le correctif du
    second piège mesuré (un ``conv_in`` préfixé n'était pas trouvé).
    """
    if not isinstance(header, dict):
        return None
    for key, spec in header.items():
        if key == "__metadata__" or not str(key).endswith(LATENT_CHANNELS_SUFFIX):
            continue
        shape = spec.get("shape") if isinstance(spec, dict) else None
        if isinstance(shape, (list, tuple)) and len(shape) >= 2:
            try:
                channels = int(shape[1])
            except (TypeError, ValueError):
                continue
            if channels > 0:
                return channels
    return None


def _family_from_metadata(meta):
    """Famille déduite de ``__metadata__`` (bonus rare mais décisif)."""
    if not isinstance(meta, dict) or not meta:
        return None
    parts = []
    for key in ("modelspec.architecture", "ss_base_model_version",
                "modelspec.title", "general.architecture", "format"):
        value = meta.get(key)
        if isinstance(value, (str, int, float)):
            parts.append(str(value))
    return family_from_filename(" ".join(parts)) if parts else None


def _family_from_tensors(index, filename):
    """Famille déduite des marqueurs de tenseurs (SOUS-CHAÎNE), puis affinée."""
    if index is None:
        return None
    for family, groups in TENSOR_FAMILY_RULES:
        if not index.all_of(groups):
            continue
        if family == "clip":
            return "clip_g" if index.contains(MARKER_CLIP_G) else "clip_l"
        if family == "t5":
            # UMT5 (Wan) a la MÊME structure que T5 : seul le nom discrimine.
            named = family_from_filename(filename)
            return "umt5" if named == "umt5" else "t5"
        if family == "llm":
            named = family_from_filename(filename)
            if named in ("qwen", "gemma", "llama", "mistral", "qwen_image"):
                return named
            return "llm"
        return family
    return None


# ─── Rôle de pile ───────────────────────────────────────────────────────────

def is_preview_vae(filename, size_bytes=None):
    """Vrai pour une VAE de PRÉVISUALISATION (jamais proposée comme VAE)."""
    lowered = str(filename or "").replace("\\", "/").rsplit("/", 1)[-1].lower()
    for marker in VAE_APPROX_NAME_MARKERS:
        if marker in lowered:
            return True
    return size_bytes is not None and size_bytes >= 0 and size_bytes < VAE_APPROX_MAX_BYTES


def stack_role_for(model_type, filename=None, size_bytes=None):
    """Rôle de pile d'un fichier.

    Une VAE de prévisualisation (nom ``taesd*``/``taeltx*``/``vae_approx`` ou
    taille < 100 Mo) est TOUJOURS rangée en ``vae_approx``, quelle que soit sa
    catégorie : chez l'utilisateur ``taesd_decoder`` et ``taesdxl_decoder``
    vivent dans ``vae/`` et ne doivent JAMAIS être proposés comme VAE.
    """
    role = MODEL_TYPE_ROLE.get(str(model_type or "").strip().lower(), "unknown")
    if role == "vae" and is_preview_vae(filename, size_bytes):
        return ROLE_VAE_APPROX
    return role


def hints_for(stack_role, base_family, latent_channels):
    """(``vae_hint``, ``te_hint``) — phrases COURTES pour l'outil Blobby."""
    profile = FAMILY_PROFILE.get(base_family) or {}
    channels = profile.get("channels")
    te = profile.get("te")
    vae_hint = None
    te_hint = None
    if stack_role in ("checkpoint", "diffusion_model"):
        if channels:
            vae_hint = "%d canaux (%s)" % (channels, base_family)
        if te:
            te_hint = te
    elif stack_role == "vae":
        if latent_channels:
            vae_hint = "%d canaux" % latent_channels
        if base_family and base_family != "unknown":
            vae_hint = (vae_hint + " · %s" % base_family) if vae_hint else base_family
    elif stack_role == ROLE_VAE_APPROX:
        vae_hint = "prévisualisation (rendu dégradé)"
    elif stack_role == "text_encoder":
        te_hint = base_family if base_family not in (None, "unknown") else "text encoder"
    return vae_hint, te_hint


# ─── Analyse d'un fichier ───────────────────────────────────────────────────

def analyze_model_file(path, model_type=None, stat_result=None):
    """Analyse STRUCTURALE d'un fichier de modèle (aucun tenseur chargé).

    Returns:
        dict: ``{stack_role, base_family, latent_channels, meta_source,
        meta_error, header_bytes, has_embedded_vae, has_embedded_te,
        size_bytes, mtime, metadata}``.

        ``meta_source`` : ``'safetensors'`` (header lu), ``'gguf'`` (entête
        lu), ``'name'`` (repli nom de fichier), ``'unknown'`` (rien conclu).
    """
    filename = os.path.basename(str(path or ""))
    lowered = filename.lower()
    extension = os.path.splitext(lowered)[1]

    size_bytes = None
    mtime = None
    if stat_result is not None:
        size_bytes = getattr(stat_result, "st_size", None)
        mtime = getattr(stat_result, "st_mtime", None)
    else:
        try:
            info = os.stat(path)
            size_bytes = info.st_size
            mtime = info.st_mtime
        except OSError:
            size_bytes = None
            mtime = None

    stack_role = stack_role_for(model_type, filename, size_bytes)
    result = {
        "stack_role": stack_role,
        "base_family": "unknown",
        "latent_channels": None,
        "meta_source": "unknown",
        "meta_error": None,
        "header_bytes": None,
        "has_embedded_vae": False,
        "has_embedded_te": False,
        "size_bytes": size_bytes,
        "mtime": mtime,
        "metadata": {},
    }

    header = None
    tensor_index = None

    if extension in (".safetensors", ".sft"):
        header, header_bytes, error = read_safetensors_header(path)
        result["header_bytes"] = header_bytes
        if error:
            result["meta_error"] = error
        else:
            result["meta_source"] = "safetensors"
            meta = header_metadata(header)
            result["metadata"] = selected_metadata(meta)
            tensor_index = build_tensor_index(header)
            result["latent_channels"] = latent_channels_from_header(header)
            result["has_embedded_vae"] = tensor_index.contains(MARKER_EMBEDDED_VAE)
            result["has_embedded_te"] = tensor_index.contains(MARKER_EMBEDDED_TE)
    elif extension == ".gguf":
        kv, header_bytes, error = read_gguf_metadata(path)
        result["header_bytes"] = header_bytes
        if kv is None:
            result["meta_error"] = error
        else:
            result["meta_source"] = "gguf"
            if error:
                result["meta_error"] = error
            result["metadata"] = selected_metadata(kv)
    elif extension in OPAQUE_EXTENSIONS:
        # JAMAIS de pickle : un .ckpt illisible sans torch, et un pickle est du
        # code exécutable. Repli par nom de fichier uniquement.
        result["meta_error"] = "opaque_format"
    elif extension == ".onnx":
        result["meta_error"] = "opaque_format"
    else:
        result["meta_error"] = "unsupported_extension"

    # Famille : tenseurs → métadonnées → nom de fichier (ordre de fiabilité).
    family = _family_from_tensors(tensor_index, filename)
    if family:
        result["base_family"] = family
    else:
        family = _family_from_metadata(result["metadata"])
        if family:
            result["base_family"] = family
        else:
            family = family_from_filename(filename)
            if family:
                result["base_family"] = family
                if result["meta_source"] == "unknown":
                    result["meta_source"] = "name"

    return result


# ─── Racines et catégories ──────────────────────────────────────────────────

def comfy_base_path():
    """``folder_paths.base_path`` si ComfyUI est chargé, sinon ``None``."""
    try:
        import folder_paths  # import PARESSEUX : ce module reste testable seul
        base = getattr(folder_paths, "base_path", None)
        if isinstance(base, str) and base:
            return os.path.normpath(base)
    except Exception:
        pass
    return None


def model_category_dirs(base_path=None):
    """``[(catégorie, dossier absolu)]`` à analyser, dédoublonnés.

    Source : ``folder_paths`` quand il est chargé (catégories DÉCLARÉES, y
    compris celles de ``extra_model_paths.yaml``) ; on y ajoute les
    sous-dossiers de ``<models>/`` que ComfyUI ne déclare pas encore
    (``vae_approx``, ``audio_encoders``…). À défaut : ``<base>/models/*``.
    """
    pairs = []
    seen = set()

    declared = {}
    models_dir = None
    try:
        import folder_paths
        for key in sorted(getattr(folder_paths, "folder_names_and_paths", {}) or {}):
            try:
                for directory in folder_paths.get_folder_paths(key) or []:
                    if isinstance(directory, str) and directory:
                        declared.setdefault(os.path.normpath(directory), key)
            except Exception:
                continue
        models_dir = getattr(folder_paths, "models_dir", None)
    except Exception:
        models_dir = None

    if isinstance(base_path, str) and base_path:
        models_dir = models_dir or os.path.join(base_path, "models")

    def _add(category, directory):
        key = os.path.normcase(os.path.abspath(directory))
        if key in seen:
            return
        seen.add(key)
        pairs.append((category, os.path.abspath(directory)))

    for directory in sorted(declared):
        _add(declared[directory], directory)

    if isinstance(models_dir, str) and models_dir:
        try:
            with os.scandir(models_dir) as entries:
                for entry in entries:
                    try:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                    except OSError:
                        continue
                    _add(entry.name, entry.path)
        except OSError:
            pass

    return pairs


def canonical_model_path(abs_path, base_path=None):
    """``path_canon`` d'un fichier (relatif à la base ComfyUI, ``/`` séparé).

    MÊME règle que ``scan_and_update_db()`` pour ne jamais créer deux lignes
    pour un même fichier.
    """
    base = base_path or comfy_base_path()
    abs_path = os.path.normpath(abs_path)
    if base:
        try:
            return os.path.relpath(abs_path, os.path.normpath(base)).replace(os.sep, "/")
        except ValueError:
            pass
    return abs_path.replace(os.sep, "/")


# ─── Persistance (table ``models``) ─────────────────────────────────────────

#: Colonnes de connaissance ajoutées à ``models`` (migration idempotente).
#:
#: Les six premières sont celles du chantier. ``has_embedded_vae`` est la
#: SEPTIÈME, ajoutée parce qu'aucune des six ne peut porter le marqueur
#: ``first_stage_model.`` dont la règle 5 du validateur a besoin (un rôle
#: ``checkpoint`` ne dit rien de la présence d'une VAE embarquée).
MODEL_KNOWLEDGE_COLUMNS = (
    ("stack_role", "TEXT"),
    ("base_family", "TEXT"),
    ("latent_channels", "INTEGER"),
    ("meta_source", "TEXT"),
    ("meta_error", "TEXT"),
    ("header_bytes", "INTEGER"),
    ("has_embedded_vae", "INTEGER DEFAULT 0"),
)

#: Tolérance sur ``local_mtime`` (secondes) : un mtime identique à l'aller et au
#: retour SQLite est EXACT, mais certains systèmes de fichiers rendent une
#: précision mouvante. 1 ms est très en dessous de la granularité utile.
MTIME_TOLERANCE = 1e-3


def ensure_model_knowledge_columns(conn):
    """Ajoute les colonnes de connaissance si elles manquent (idempotent).

    La migration par intersection de colonnes de ``holaf_database`` crée déjà
    les colonnes sur une base neuve ; ce filet garantit qu'une base migrée
    (ou créée par une version antérieure) les obtient AUSSI. ``ALTER TABLE ADD
    COLUMN`` est sûr et bon marché.

    Returns:
        list[str]: noms des colonnes effectivement ajoutées.
    """
    added = []
    cursor = conn.cursor()
    cursor.execute("PRAGMA table_info(models)")
    existing = {row[1] for row in cursor.fetchall()}
    if not existing:
        return added
    for name, sql_type in MODEL_KNOWLEDGE_COLUMNS:
        if name in existing:
            continue
        cursor.execute("ALTER TABLE models ADD COLUMN %s %s" % (name, sql_type))
        added.append(name)
    if added:
        conn.commit()
    return added


def lookup_model_row(conn, name, model_type=None):
    """Ligne de connaissance d'un modèle, par NOM de fichier (widget ComfyUI).

    Le widget porte un nom ComfyUI (``ae.safetensors`` ou
    ``XL/sdxl_vae.safetensors``) : on essaie le ``name`` (basename) puis un
    suffixe de ``path_canon``. Aucune exception ne remonte (table absente).
    """
    wanted = str(name or "").replace("\\", "/").strip()
    if not wanted:
        return None
    basename = wanted.rsplit("/", 1)[-1]
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT name, type, stack_role, base_family, latent_channels, "
            "meta_source, meta_error, header_bytes, size_bytes, local_mtime, "
            "path_canon, has_embedded_vae FROM models"
        )
        rows = cursor.fetchall()
    except Exception:
        return None
    suffix_match = None
    for row in rows:
        row_name = row[0]
        if row_name and str(row_name).lower() == basename.lower():
            return _row_to_dict(row)
        path_canon = row[10] or ""
        if suffix_match is None and path_canon.lower().endswith("/" + wanted.lower()):
            suffix_match = row
    return _row_to_dict(suffix_match) if suffix_match is not None else None


def _row_to_dict(row):
    return {
        "name": row[0],
        "type": row[1],
        "stack_role": row[2],
        "base_family": row[3],
        "latent_channels": row[4],
        "meta_source": row[5],
        "meta_error": row[6],
        "header_bytes": row[7],
        "size_bytes": row[8],
        "local_mtime": row[9],
        "path_canon": row[10],
        "has_embedded_vae": bool(row[11]) if len(row) > 11 else False,
    }


def is_row_stale(row, size_bytes, mtime):
    """Vrai si la ligne doit être réécrite (taille ou mtime différents).

    Les deux critères comptent : un fichier remplacé par un autre de MÊME
    taille (cas réel d'un ré-export) n'est détecté que par le mtime.
    """
    if row is None:
        return True
    stored_size = row["size_bytes"]
    stored_mtime = row["local_mtime"]
    if stored_size is None or stored_mtime is None:
        return True
    try:
        if int(stored_size) != int(size_bytes):
            return True
    except (TypeError, ValueError):
        return True
    try:
        return abs(float(stored_mtime) - float(mtime)) > MTIME_TOLERANCE
    except (TypeError, ValueError):
        return True


def upsert_model_knowledge(conn, path_canon, name, model_type, analysis,
                           size_bytes=None, mtime=None):
    """Écrit (ou rafraîchit) la ligne ``models`` d'un fichier analysé.

    INVARIANT : si rien n'a changé (taille, mtime ET connaissance déjà
    renseignée), AUCUNE écriture n'a lieu — c'est la correction du scanner
    historique qui était INSERT-only (donc jamais invalidé).

    Returns:
        str: ``'inserted'`` | ``'updated'`` | ``'unchanged'``.
    """
    ensure_model_knowledge_columns(conn)
    cursor = conn.cursor()
    cursor.execute(
        "SELECT id, size_bytes, local_mtime, stack_role, base_family, "
        "latent_channels, meta_source FROM models WHERE path_canon = ?",
        (path_canon,),
    )
    existing = cursor.fetchone()
    size_bytes = analysis.get("size_bytes") if size_bytes is None else size_bytes
    mtime = analysis.get("mtime") if mtime is None else mtime

    if existing is not None and existing[3]:
        # Connaissance DÉJÀ renseignée : on n'écrit que si le fichier a bougé.
        row = {"size_bytes": existing[1], "local_mtime": existing[2]}
        if not is_row_stale(row, size_bytes, mtime):
            return "unchanged"

    values = (
        analysis.get("stack_role"),
        analysis.get("base_family"),
        analysis.get("latent_channels"),
        analysis.get("meta_source"),
        analysis.get("meta_error"),
        analysis.get("header_bytes"),
        1 if analysis.get("has_embedded_vae") else 0,
    )
    if existing is None:
        cursor.execute(
            "INSERT INTO models (name, path_canon, type, family, size_bytes, "
            "local_mtime, last_scanned_at, created_at, stack_role, base_family, "
            "latent_channels, meta_source, meta_error, header_bytes, "
            "has_embedded_vae) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                name, path_canon, model_type, analysis.get("base_family"),
                size_bytes, mtime, analysis.get("mtime") or 0.0,
                analysis.get("mtime") or 0.0,
            ) + values,
        )
        conn.commit()
        return "inserted"

    cursor.execute(
        "UPDATE models SET size_bytes = ?, local_mtime = ?, stack_role = ?, "
        "base_family = ?, latent_channels = ?, meta_source = ?, meta_error = ?, "
        "header_bytes = ?, has_embedded_vae = ?, last_scanned_at = ? "
        "WHERE path_canon = ?",
        (size_bytes, mtime) + values + (analysis.get("mtime") or 0.0, path_canon),
    )
    conn.commit()
    return "updated"


def fetch_model_knowledge(conn, model_type=None, search=None, limit=None,
                          role=None):
    """Liste compacte des connaissances (sans ``metadata_json`` — jamais lu).

    Returns:
        dict: ``{items: [...], total: int, omitted: int}``.
    """
    sql = (
        "SELECT name, type, stack_role, base_family, latent_channels, "
        "meta_source, meta_error, header_bytes, size_bytes "
        "FROM models"
    )
    clauses = []
    params = []
    if model_type:
        clauses.append("LOWER(type) = LOWER(?)")
        params.append(model_type)
    if role:
        clauses.append("stack_role = ?")
        params.append(role)
    if search:
        clauses.append("LOWER(name) LIKE ?")
        params.append("%" + str(search).lower() + "%")
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY type COLLATE NOCASE, name COLLATE NOCASE"
    try:
        cursor = conn.cursor()
        cursor.execute(sql, tuple(params))
        rows = cursor.fetchall()
    except Exception:
        return {"items": [], "total": 0, "omitted": 0}

    items = []
    for row in rows:
        vae_hint, te_hint = hints_for(row[2], row[3], row[4])
        items.append({
            "name": row[0],
            "type": row[1],
            "role": row[2],
            "family": row[3] or "unknown",
            "channels": row[4],
            "meta_source": row[5],
            "meta_error": row[6],
            "vae_hint": vae_hint,
            "te_hint": te_hint,
        })
    total = len(items)
    if limit is not None and limit >= 0 and total > limit:
        return {"items": items[:limit], "total": total, "omitted": total - limit}
    return {"items": items, "total": total, "omitted": 0}

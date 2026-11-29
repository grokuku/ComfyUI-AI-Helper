"""Fabriques de FICHIERS DE MODÈLE SYNTHÉTIQUES (hors réseau, sans torch).

Ces aides ne construisent que des EN-TÊTES : aucune donnée de tenseur réelle,
donc des fichiers de quelques dizaines d'octets (sauf quand un test veut une
taille réaliste, auquel cas ``size_bytes`` crée un fichier creux par
``os.truncate`` — zéro octet réellement écrit).

Pourquoi ici et pas dans une fixture pytest : trois fichiers de test en ont
besoin (connaissance, validateur, worker) et pytest ne collecte que
``test_*.py``.

Aucune dépendance : ``json`` + ``struct`` + ``os``.
"""

import json
import os
import struct


def safetensors(path, tensors, metadata=None, size_bytes=None, pad=64):
    """Écrit un ``.safetensors`` synthétique (header seul).

    Args:
        path: chemin du fichier.
        tensors: ``{nom: shape}`` (les données ne sont jamais écrites).
        metadata: contenu de ``__metadata__`` (``None`` ⇒ absent).
        size_bytes: taille logique finale (fichier CREUX via ``os.truncate``).
        pad: octets de remplissage après le header.
    """
    header = {}
    for name, shape in tensors.items():
        header[name] = {"dtype": "F16", "shape": list(shape), "data_offsets": [0, 0]}
    if metadata is not None:
        header["__metadata__"] = metadata
    blob = json.dumps(header).encode("utf-8")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(struct.pack("<Q", len(blob)))
        handle.write(blob)
        handle.write(b"\x00" * pad)
    if size_bytes is not None:
        os.truncate(path, size_bytes)
    return path


def raw_safetensors(path, payload, declared_length=None):
    """Écrit un ``.safetensors`` avec un header BRUT (corrompu) et sa longueur.

    ``declared_length`` permet de déclarer une longueur ABSURDE (header plus
    grand que le fichier, ou plus grand que le plafond de lecture).
    """
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    length = len(payload) if declared_length is None else declared_length
    with open(path, "wb") as handle:
        handle.write(struct.pack("<Q", length))
        handle.write(payload)
    return path


def gguf_string(value):
    raw = value.encode("utf-8")
    return struct.pack("<Q", len(raw)) + raw


#: Types de valeurs GGUF utilisés par les fabriques (cf. spec GGUF).
GGUF_TYPE_STRING = 8
GGUF_TYPE_INT32 = 5
GGUF_TYPE_ARRAY = 9


def gguf(path, entries, version=3, n_tensors=0, trailing=0, trailing_byte=b"\x00"):
    """Écrit un ``.gguf`` synthétique (entête fixe + paires clé/valeur).

    Args:
        entries: liste de ``(clé, valeur)`` — str, int ou ``("array", items)``.
        trailing: nombre d'octets ajoutés APRÈS les clés (simule un gros modèle
            dont le bloc de tenseurs est énorme).
    """
    body = b""
    for key, value in entries:
        body += gguf_string(key)
        if isinstance(value, str):
            body += struct.pack("<I", GGUF_TYPE_STRING) + gguf_string(value)
        elif isinstance(value, bool):
            body += struct.pack("<I", 7) + bytes([1 if value else 0])
        elif isinstance(value, int):
            body += struct.pack("<I", GGUF_TYPE_INT32) + struct.pack("<i", value)
        elif isinstance(value, tuple) and value and value[0] == "array":
            items = value[1]
            body += struct.pack("<I", GGUF_TYPE_ARRAY)
            body += struct.pack("<I", GGUF_TYPE_STRING) + struct.pack("<Q", len(items))
            for item in items:
                body += gguf_string(item)
        else:  # pragma: no cover - garde-fou de fabrique
            raise ValueError("valeur GGUF non gérée: %r" % (value,))
    data = (
        b"GGUF"
        + struct.pack("<I", version)
        + struct.pack("<Q", n_tensors)
        + struct.pack("<Q", len(entries))
        + body
        + trailing_byte * trailing
    )
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(data)
    return path


def pickle_bomb(path, marker_path):
    """``.ckpt`` qui ÉCRIRAIT ``marker_path`` s'il était désérialisé.

    Sert de preuve : une analyse qui oserait ``pickle.load`` sur un ``.ckpt``
    créerait le marqueur. Il ne doit JAMAIS apparaître.
    """
    import pickle  # uniquement côté test : c'est la CHARGE hostile

    class _Bomb:
        def __reduce__(self):
            return (open, (marker_path, "w"))

    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as handle:
        pickle.dump({"state_dict": _Bomb()}, handle)
    return path


def sqlite_models_table(connection):
    """Crée la table ``models`` d'ORIGINE (v13, sans colonnes de connaissance)."""
    connection.execute("""
        CREATE TABLE models (
            id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, path_canon TEXT NOT NULL UNIQUE,
            type TEXT, family TEXT, size_bytes INTEGER, sha256 TEXT, description TEXT, tags TEXT,
            metadata_json TEXT, last_scanned_at REAL, created_at REAL, notes TEXT,
            is_user_managed BOOLEAN DEFAULT 0, is_disabled BOOLEAN DEFAULT 0, download_url TEXT,
            cover_image_path TEXT, remote_source TEXT, local_mtime REAL
        )
    """)
    return connection

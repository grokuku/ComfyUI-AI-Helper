# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# PARITÉ DU COSINUS SÉMANTIQUE (aih/embedding_engine.py).
#
# Verrouille la correction de performance du cosinus :
#   • cosine_similarity_normed(v1, norm(v1), v2, norm(v2)) donne EXACTEMENT
#     (au bit près) le résultat de cosine_similarity(v1, v2) — y compris
#     vecteurs nuls, vides, unitaires, négatifs, longueurs différentes ;
#   • search() calcule la norme de la requête UNE fois et une norme par ligne
#     (pas une par comparaison), et renvoie exactement les mêmes résultats
#     que l'ancienne implémentation (référence in-line dans ce fichier).
#
# Aucune dépendance réseau / modèle : embed_texts est monkeypatché et la base
# local_embeddings est un fichier SQLite temporaire.

import math
import random
import sqlite3
import struct
import sys
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
if str(PACKAGE_DIR) not in sys.path:
    sys.path.insert(0, str(PACKAGE_DIR))

from aih import embedding_engine as eng  # noqa: E402


# ── (1) Parité au bit près ───────────────────────────────────────────────

CASES = [
    ([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]),        # identiques
    ([1.0, 0.0], [0.0, 1.0]),                  # orthogonaux
    ([1.0, 0.0], [-1.0, 0.0]),                 # opposés
    ([1.0, 0.0], [-1.0, 1.0]),                 # négatif partiel
    ([3.0, 4.0], [-4.0, 3.0]),                 # norme non triviale
    ([1.0, 2.0, 3.0], [-1.0, -2.0, -3.0]),     # colinéaires négatifs
    ([0.5, 0.5, 0.5, 0.5], [0.5, -0.5, 0.5, -0.5]),
    ([1e-9, 2e-9], [2e-9, 1e-9]),              # très petits
    ([1e10, 2e10], [2e10, 1e10]),              # très grands
    ([1.0, 2.0, 3.0], [1.0, 2.0]),             # longueurs différentes
    ([1.0], [1.0]),
]


@pytest.mark.parametrize("vec_a,vec_b", CASES)
def test_parite_exacte(vec_a, vec_b):
    expected = eng.cosine_similarity(vec_a, vec_b)
    got = eng.cosine_similarity_normed(
        vec_a, eng.vector_norm(vec_a), vec_b, eng.vector_norm(vec_b))
    assert got == expected
    assert math.copysign(1.0, got) == math.copysign(1.0, expected)


def test_vecteurs_nuls_et_vides():
    for a, b in [([0.0, 0.0], [1.0, 0.0]),
                 ([1.0, 0.0], [0.0, 0.0]),
                 ([0.0, 0.0], [0.0, 0.0]),
                 ([], []),
                 ([], [1.0])]:
        assert eng.cosine_similarity_normed(
            a, eng.vector_norm(a), b, eng.vector_norm(b)) == 0.0
        assert eng.cosine_similarity(a, b) == 0.0
    assert eng.vector_norm([0.0, 0.0]) == 0.0
    assert eng.vector_norm([]) == 0.0


def test_vecteurs_unite():
    for axis in range(4):
        a = [0.0] * 4
        a[axis] = 1.0
        for axis2 in range(4):
            b = [0.0] * 4
            b[axis2] = 1.0
            assert eng.cosine_similarity_normed(
                a, eng.vector_norm(a), b, eng.vector_norm(b)
            ) == eng.cosine_similarity(a, b)


def test_parite_aleatoire_384d():
    """300 paires pseudo-aléatoires (dim 384) + 50 quasi colinéaires."""
    rng = random.Random(4321)
    for _ in range(300):
        dim = rng.choice([8, 64, 384])
        a = [rng.uniform(-1.0, 1.0) for _ in range(dim)]
        b = [rng.uniform(-1.0, 1.0) for _ in range(dim)]
        assert eng.cosine_similarity_normed(
            a, eng.vector_norm(a), b, eng.vector_norm(b)
        ) == eng.cosine_similarity(a, b)
    for _ in range(50):
        base = [rng.gauss(0, 1) for _ in range(384)]
        other = [x + rng.gauss(0, 0.05) for x in base]
        assert eng.cosine_similarity_normed(
            base, eng.vector_norm(base), other, eng.vector_norm(other)
        ) == eng.cosine_similarity(base, other)


def test_vector_norm_est_la_norme_de_cosine_similarity():
    """L'expression reste ``** 0.5`` (math.sqrt diffère sur le dernier bit)."""
    for vec in ([1.0, 2.0, 3.0], [0.5] * 7, [3.0, 4.0]):
        assert eng.vector_norm(vec) == sum(a * a for a in vec) ** 0.5


def test_cosine_similarity_inchangee():
    assert eng.cosine_similarity([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]) == pytest.approx(1.0)
    assert eng.cosine_similarity([1.0, 0.0], [0.0, 1.0]) == 0.0
    assert eng.cosine_similarity([1.0, 0.0], [-1.0, 0.0]) == pytest.approx(-1.0)


# ── (2) search() : mêmes résultats, normes hors boucle ───────────────────

DIM = 4


class _FakeStore:
    """store minimal : une connexion SQLite temporaire."""

    def __init__(self, path):
        self.path = path

    def get_conn(self):
        conn = sqlite3.connect(str(self.path))
        conn.row_factory = sqlite3.Row
        return conn


def _blob(vec):
    return struct.pack("<%df" % len(vec), *[float(x) for x in vec])


@pytest.fixture()
def search_env(tmp_path, monkeypatch):
    """Base temporaire + moteur configuré + embed_texts mocké."""
    db = tmp_path / "aihelper.db"
    conn = sqlite3.connect(str(db))
    conn.execute(
        "CREATE TABLE local_embeddings ("
        "entity_type TEXT, entity_id TEXT, model_fingerprint TEXT, "
        "dim INTEGER, embedding BLOB)"
    )
    vectors = {
        "1": [1.0, 0.0, 0.0, 0.0],
        "2": [0.9, 0.1, 0.0, 0.0],   # proche de la requête
        "3": [0.0, 1.0, 0.0, 0.0],   # orthogonal
        "4": [-1.0, 0.0, 0.0, 0.0],  # opposé
        "5": [0.0, 0.0, 0.0, 0.0],   # vecteur nul
    }
    fp = "fp-test"
    for eid, vec in vectors.items():
        conn.execute(
            "INSERT INTO local_embeddings VALUES (?, ?, ?, ?, ?)",
            ("keywords", eid, fp, DIM, _blob(vec)),
        )
    conn.commit()
    conn.close()

    monkeypatch.setattr(eng, "store", _FakeStore(db))
    monkeypatch.setattr(eng, "get_fingerprint", lambda: fp)
    monkeypatch.setattr(eng, "get_dim", lambda: DIM)
    monkeypatch.setattr(eng, "_source", "embedded")
    monkeypatch.setattr(eng, "_dim", DIM)
    query_vec = [1.0, 0.2, 0.0, 0.0]
    monkeypatch.setattr(eng, "embed_texts", lambda texts: [list(query_vec)])
    return {"vectors": vectors, "query_vec": query_vec}


def test_search_identique_a_la_reference(search_env):
    """Les résultats de search() sont exactement ceux du calcul direct.

    La référence repart des vecteurs tels que search() les voit : relus depuis
    le BLOB float32 (où ils ont été arrondis), d'où le passage par _unpack_blob.
    """
    q = search_env["query_vec"]
    expected = []
    for eid, vec in search_env["vectors"].items():
        unpacked = eng._unpack_blob(_blob(vec), DIM)
        sim = eng.cosine_similarity(q, unpacked)
        if sim >= 0.5:
            expected.append({"id": int(eid), "score": sim})
    expected.sort(key=lambda r: r["score"], reverse=True)

    got = eng.search("keywords", "requête", limit=10, min_score=0.5)
    assert got == expected
    # le vecteur nul (score 0.0) et l'opposé (-1.0) sont écartés par min_score
    assert {r["id"] for r in got} == {1, 2}


def test_search_normes_hors_boucle(search_env, monkeypatch):
    """vector_norm : 1 appel pour la requête + 1 par ligne (pas par paire)."""
    calls = {"n": 0}
    real_norm = eng.vector_norm

    def counted_norm(vec):
        calls["n"] += 1
        return real_norm(vec)

    monkeypatch.setattr(eng, "vector_norm", counted_norm)
    got = eng.search("keywords", "requête", limit=10, min_score=0.5)
    assert got
    # 1 (requête) + 5 (lignes) = 6 ; une implémentation qui recalculerait la
    # norme de la requête par ligne en ferait 11.
    assert calls["n"] == 6


def test_search_utilise_la_variante_normee(search_env, monkeypatch):
    """search() passe par cosine_similarity_normed (plus cosine_similarity)."""
    seen = {"normed": 0, "legacy": 0}
    real_normed = eng.cosine_similarity_normed
    real_legacy = eng.cosine_similarity

    def counted_normed(*args):
        seen["normed"] += 1
        return real_normed(*args)

    def counted_legacy(*args):
        seen["legacy"] += 1
        return real_legacy(*args)

    monkeypatch.setattr(eng, "cosine_similarity_normed", counted_normed)
    monkeypatch.setattr(eng, "cosine_similarity", counted_legacy)
    got = eng.search("keywords", "requête", limit=10, min_score=0.5)
    assert got
    assert seen["normed"] == 5
    assert seen["legacy"] == 0

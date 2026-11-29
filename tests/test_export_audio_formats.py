"""Export WAV/MP3 — BUG LATENT : l'UI offrait WAV/MP3, le backend répondait 400.

Contexte (bug réel, jamais couvert par un test) : ``prepare_export_route``
validait ``export_format`` contre une whitelist SANS les formats audio
(``['png', 'jpg', 'tiff', 'mp4', 'gif']``) alors que :

  * l'UI du pack propose WAV et MP3 dès qu'un média audio est sélectionné
    (``js/image_viewer/image_viewer_actions.js``, groupe audio du dialogue
    d'export) ;
  * le transcodage ffmpeg correspondant EXISTE DÉJÀ dans la route (branche
    ``is_audio`` : copie si même format, sinon ``libmp3lame`` pour mp3 / PCM
    pour wav).

Conséquence : choisir MP3 ou WAV dans l'UI renvoyait **400 « Invalid export
format »** — l'export audio était impossible depuis l'interface.

Ce fichier verrouille, dans cet ordre :

  1. la PARITÉ STRICTE UI ↔ backend des formats d'export (les valeurs des
     radios du dialogue d'export doivent être EXACTEMENT la whitelist
     serveur) — MUTANT M1 : re-verrouiller la whitelist sans wav/mp3 ⇒ ROUGE ;
     la même comparaison couvre désormais les IMAGES (png/jpg/webp/tiff),
     symétriquement ;
  2. l'acceptation réelle de ``wav`` (copie) et ``mp3`` (transcodage) sur un
     média audio, avec fichier produit ;
  3. les règles NÉGATIVES : format inconnu ⇒ 400 (comportement historique
     conservé) ; format incohérent avec le type de média (mp3 sur une image)
     ⇒ 400 avec un message clair — MUTANT M3 : retirer ce contrôle ⇒ ROUGE ;
  4. la NON-RÉGRESSION des replis historiques : vidéo + format image ⇒ mp4,
     audio + format image ⇒ wav (le code le faisait déjà, on ne l'invente pas).

Usage : PYTHON=/projects/AI-Helper/.venv/bin/python ./run_tests.sh
"""

import asyncio
import importlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import types
import wave
from pathlib import Path

import pytest
from PIL import Image

PACK_DIR = Path(__file__).resolve().parent.parent
UI_ACTIONS = PACK_DIR / "js" / "image_viewer" / "image_viewer_actions.js"

# Modules lourds absents du venv de dev (ComfyUI n'est pas là, aiofiles non plus).
# On les remplace par des stubs MINIMAUX le temps de l'import des VRAIS modules
# du pack : la route testée n'utilise que ``get_output_directory`` et
# ``aiofiles.open`` (métadonnées sidecar, non exercées ici).
_ROOT_PKG = "aih_pack_under_test"

# Racine factice des données « utilisateur » : holaf_utils crée son dossier
# temporaire À L'IMPORT (sous la racine utilisateur) — elle doit donc pointer
# hors du dépôt, jamais dans custom_nodes.
_STUB_USER_ROOT = Path(tempfile.mkdtemp(prefix="aih_pack_stub_user_"))


def _install_stubs():
    if "folder_paths" not in sys.modules:
        stub = types.ModuleType("folder_paths")
        stub.base_path = str(_STUB_USER_ROOT)
        stub.get_user_directory = lambda: str(_STUB_USER_ROOT / "user")
        stub.get_output_directory = lambda: str(_STUB_USER_ROOT / "output")
        stub.get_temp_directory = lambda: str(_STUB_USER_ROOT / "temp")
        stub.get_input_directory = lambda: str(_STUB_USER_ROOT / "input")
        stub.get_filename_list = lambda *a, **k: []
        stub.get_folder_paths = lambda *a, **k: []
        stub.get_full_path = lambda *a, **k: ""
        sys.modules["folder_paths"] = stub
    if "aiofiles" not in sys.modules:
        aio_stub = types.ModuleType("aiofiles")

        class _AsyncOpen:
            def __init__(self, *a, **k):
                self._a, self._k = a, k

            async def __aenter__(self):
                import builtins
                self._fh = builtins.open(*self._a, **self._k)
                return self._fh

            async def __aexit__(self, *exc):
                self._fh.close()

        aio_stub.open = lambda *a, **k: _AsyncOpen(*a, **k)
        sys.modules["aiofiles"] = aio_stub


_CACHE = {}


def pack_modules():
    """Importe les VRAIS modules du pack (route + logic + holaf_utils).

    ``holaf_image_viewer_backend`` utilise des imports relatifs remontant à la
    racine du pack (``from .. import holaf_database``) : on expose cette racine
    comme package parent synthétique pour que les imports se résolvent, sans
    toucher au code du pack.
    """
    if _CACHE:
        return _CACHE
    _install_stubs()
    if _ROOT_PKG not in sys.modules:
        root = types.ModuleType(_ROOT_PKG)
        root.__path__ = [str(PACK_DIR)]
        sys.modules[_ROOT_PKG] = root
    # Le ``__init__.py`` du sous-package importe TOUTES les routes (donc
    # ``worker`` → ``watchdog``, absent du venv de dev). On expose donc le
    # dossier comme package SYNTHÉTIQUE : l'initialisation est court-circuitée
    # et seuls les modules réellement utilisés par la route sont chargés.
    sub_name = f"{_ROOT_PKG}.holaf_image_viewer_backend"
    if sub_name not in sys.modules:
        sub = types.ModuleType(sub_name)
        sub.__path__ = [str(PACK_DIR / "holaf_image_viewer_backend")]
        sys.modules[sub_name] = sub
    _CACHE["export_routes"] = importlib.import_module(
        f"{_ROOT_PKG}.holaf_image_viewer_backend.routes.export_routes")
    _CACHE["logic"] = importlib.import_module(f"{_ROOT_PKG}.holaf_image_viewer_backend.logic")
    _CACHE["holaf_utils"] = importlib.import_module(f"{_ROOT_PKG}.holaf_utils")
    return _CACHE


# ── Utilitaires ─────────────────────────────────────────────────────────────

class _FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


class _Env:
    def __init__(self, tmp_path, modules):
        self.tmp_path = tmp_path
        self.out_dir = tmp_path / "output"
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.export_root = tmp_path / "exports"
        self.export_root.mkdir(parents=True, exist_ok=True)
        self.export_routes = modules["export_routes"]
        self.logic = modules["logic"]
        self.holaf_utils = modules["holaf_utils"]

    # — création de médias réels —
    def make_png(self, name="image.png"):
        path = self.out_dir / name
        Image.new("RGB", (8, 8), (200, 30, 30)).save(path, format="PNG")
        return name

    def make_wav(self, name="sound.wav"):
        path = self.out_dir / name
        with wave.open(str(path), "wb") as fh:
            fh.setnchannels(1)
            fh.setsampwidth(2)
            fh.setframerate(8000)
            fh.writeframes(b"\x00\x00" * 1600)  # 0,2 s de silence
        return name

    def make_touch(self, name):
        path = self.out_dir / name
        path.write_bytes(b"\x00" * 32)
        return name

    # — appel de la route réelle —
    def run(self, payload):
        return asyncio.run(self.export_routes.prepare_export_route(_FakeRequest(payload)))

    def manifest_of(self, response_json):
        export_id = response_json["export_id"]
        manifest_path = self.export_root / export_id / "manifest.json"
        return json.loads(manifest_path.read_text(encoding="utf-8"))

    def exported_files(self, response_json):
        export_id = response_json["export_id"]
        base = self.export_root / export_id
        return sorted(
            str(p.relative_to(base)).replace(os.sep, "/")
            for p in base.rglob("*") if p.is_file() and p.name != "manifest.json"
        )


@pytest.fixture()
def env(tmp_path, monkeypatch):
    modules = pack_modules()
    env = _Env(tmp_path, modules)
    monkeypatch.setattr(env.export_routes.folder_paths, "get_output_directory", lambda: str(env.out_dir))
    monkeypatch.setattr(env.holaf_utils, "TEMP_EXPORT_DIR", str(env.export_root))
    return env


def _payload(paths, export_format, **extra):
    body = {"paths_canon": paths, "export_format": export_format}
    body.update(extra)
    return body


def _body(response):
    return json.loads(response.text)


# ── 1. Parité stricte UI ↔ backend ─────────────────────────────────────────

def _ui_export_formats():
    """Formats réellement proposés par le dialogue d'export du pack."""
    source = UI_ACTIONS.read_text(encoding="utf-8")
    values = re.findall(r'name="export-format"\s+value="([a-z0-9]+)"', source)
    assert values, "aucun champ export-format trouvé dans le dialogue d'export"
    return values


def test_ui_and_backend_export_formats_match_exactly(env):
    """[M1] La whitelist serveur == les radios du dialogue d'export (2 sens)."""
    route = env.export_routes
    ui = _ui_export_formats()
    assert len(ui) == len(set(ui)), f"format dupliqué dans l'UI : {ui}"

    # Comparaison EXACTE (ordre indifférent) : ni format offert et refusé
    # (« WAV/MP3 → 400 », le bug), ni format accepté et jamais offert.
    assert sorted(ui) == sorted(route.EXPORT_FORMATS), (
        f"PARITÉ ROMPUE — UI={sorted(ui)} backend={sorted(route.EXPORT_FORMATS)}"
    )


def test_every_accepted_format_has_a_real_producer(env):
    """Aucun format accepté sans transcodage réel derrière lui."""
    route = env.export_routes
    per_type = (
        set(route.EXPORT_IMAGE_FORMATS) | set(route.EXPORT_VIDEO_FORMATS)
        | set(route.EXPORT_AUDIO_FORMATS)
    )
    assert set(route.EXPORT_FORMATS) == per_type
    assert set(route.EXPORT_IMAGE_FORMATS) == {"png", "jpg", "webp", "tiff"}
    assert set(route.EXPORT_VIDEO_FORMATS) == {"mp4", "gif"}
    assert set(route.EXPORT_AUDIO_FORMATS) == {"wav", "mp3"}
    # Les trois familles sont disjointes (un format = un seul producteur).
    assert not (set(route.EXPORT_IMAGE_FORMATS) & set(route.EXPORT_VIDEO_FORMATS))
    assert not (set(route.EXPORT_IMAGE_FORMATS) & set(route.EXPORT_AUDIO_FORMATS))
    assert not (set(route.EXPORT_VIDEO_FORMATS) & set(route.EXPORT_AUDIO_FORMATS))


def _ui_const_list(source, name):
    """Liste de chaînes MAJUSCULES d'une constante JS ``const NAME = [...]``."""
    match = re.search(rf"const {name} = \[(.*?)\];", source, re.S)
    assert match, f"constante {name} introuvable dans le dialogue d'export"
    return set(re.findall(r"'([A-Z0-9]+)'", match.group(1)))


def test_ui_media_type_lists_match_backend(env):
    """[DÉRIVE] Les listes de TYPES de l'UI == logic.VIDEO_FORMATS/AUDIO_FORMATS.

    L'UI classait une vidéo comme « image » dès qu'elle n'était pas MP4/WEBM
    (MKV, AVI, MOV, M4V) : elle proposait donc PNG/JPG/TIFF pour une sélection
    100 % vidéo, alors que le backend, lui, transcode ces formats en mp4.
    Parité vérifiée dans les DEUX sens : aucun type connu du backend ne doit
    manquer côté UI, et l'UI ne doit pas en inventer.
    """
    source = UI_ACTIONS.read_text(encoding="utf-8")
    ui_video = _ui_const_list(source, "EXPORT_VIDEO_FORMATS")
    ui_audio = _ui_const_list(source, "EXPORT_AUDIO_FORMATS")

    backend_video = {ext.lstrip(".").upper() for ext in env.logic.VIDEO_FORMATS}
    backend_audio = {ext.lstrip(".").upper() for ext in env.logic.AUDIO_FORMATS}

    assert ui_video == backend_video, f"vidéo — UI={sorted(ui_video)} backend={sorted(backend_video)}"
    assert ui_audio == backend_audio, f"audio — UI={sorted(ui_audio)} backend={sorted(backend_audio)}"
    assert not (ui_video & ui_audio), "un format ne peut pas être à la fois vidéo et audio"


# ── 2. Acceptation réelle de l'audio ────────────────────────────────────────

def test_wav_export_copies_the_file(env):
    """wav → wav : même format, simple copie (aucun ffmpeg requis)."""
    name = env.make_wav()
    response = env.run(_payload([name], "wav"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["status"] == "ok"
    assert body["errors"] == []
    assert env.exported_files(body) == ["sound.wav"]
    manifest = env.manifest_of(body)
    assert [entry["path"] for entry in manifest] == ["sound.wav"]
    assert manifest[0]["size"] > 0


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg absent : transcodage réel impossible")
def test_wav_to_mp3_produces_a_real_mp3(env, tmp_path):
    """wav → mp3 : la route transcode (libmp3lame) et produit un vrai MP3."""
    name = env.make_wav()
    response = env.run(_payload([name], "mp3", export_options={"mp3_bitrate": 128}))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == [], body["errors"]
    assert env.exported_files(body) == ["sound.mp3"]

    produced = env.export_root / body["export_id"] / "sound.mp3"
    assert produced.stat().st_size > 0
    probe = shutil.which("ffprobe")
    if probe:
        import subprocess
        info = subprocess.run(
            [probe, "-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", str(produced)],
            capture_output=True, text=True, timeout=30,
        )
        assert "mp3" in info.stdout.strip(), info.stdout + info.stderr


def test_mp3_transcode_command_uses_libmp3lame_and_bitrate(env, monkeypatch):
    """Commande ffmpeg construite pour mp3 : encodeur + débit demandé.

    (Indépendant de la présence de ffmpeg : on remplace le lanceur pour voir la
    commande ET produire le fichier attendu par le manifest.)
    """
    name = env.make_wav()
    calls = []

    class _FakeProc:
        def __init__(self, cmd, **kwargs):
            calls.append(list(cmd))
            with open(cmd[-1], "wb") as fh:
                fh.write(b"ID3fake-mp3")
            self.returncode = 0

        def communicate(self, timeout=None):
            return b"", b""

    fake_subprocess = types.SimpleNamespace(Popen=_FakeProc, PIPE=subprocess.PIPE)
    monkeypatch.setattr(env.export_routes, "subprocess", fake_subprocess)
    monkeypatch.setattr(env.logic, "get_ffmpeg_path", lambda: "/usr/bin/ffmpeg")

    response = env.run(_payload([name], "mp3", export_options={"mp3_bitrate": 224}))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == [], body["errors"]
    assert len(calls) == 1
    cmd = calls[0]
    assert cmd[0] == "/usr/bin/ffmpeg"
    assert "libmp3lame" in cmd
    assert "224k" in cmd
    assert cmd[-1].endswith("sound.mp3")
    assert env.exported_files(body) == ["sound.mp3"]


# ── 3. Contrôles négatifs ──────────────────────────────────────────────────

def test_unknown_format_is_still_rejected(env):
    """[M2] Un format hors union reste refusé en 400 (non-régression)."""
    name = env.make_wav()
    response = env.run(_payload([name], "flac"))

    assert response.status == 400, _body(response)
    assert "Invalid export format" in _body(response)["message"]


def test_mp3_on_an_image_is_rejected_with_a_clear_message(env):
    """[M3] mp3 sur un PNG : format incohérent avec le type → 400 explicite."""
    name = env.make_png()
    response = env.run(_payload([name], "mp3"))

    assert response.status == 400, _body(response)
    message = _body(response)["message"]
    assert "mp3" in message
    assert name in message
    assert "png" in message  # rappelle les formats image valides


def test_mp4_on_an_image_is_rejected_too(env):
    """Symétrie : un format vidéo sur une image n'a aucun producteur."""
    name = env.make_png()
    response = env.run(_payload([name], "mp4"))

    assert response.status == 400, _body(response)
    assert name in _body(response)["message"]


def test_mixed_image_and_audio_rejects_audio_format(env):
    """Sélection mixte (image + audio) + mp3 : l'image ne peut pas suivre → 400."""
    image = env.make_png()
    audio = env.make_wav()
    response = env.run(_payload([image, audio], "mp3"))

    assert response.status == 400, _body(response)
    assert image in _body(response)["message"]


def test_empty_selection_is_still_rejected(env):
    response = env.run(_payload([], "mp3"))
    assert response.status == 400
    assert "No images selected" in _body(response)["message"]


# ── 4. Non-régression des formats déjà acceptés ─────────────────────────────

def test_png_export_is_unchanged(env):
    name = env.make_png()
    response = env.run(_payload([name], "png"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == []
    assert env.exported_files(body) == ["image.png"]


def test_jpg_export_is_unchanged(env):
    name = env.make_png()
    response = env.run(_payload([name], "jpg"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == []
    assert env.exported_files(body) == ["image.jpg"]


def test_video_falls_back_to_mp4_exactly_as_before(env, monkeypatch):
    """Vidéo + format image : repli mp4 historique, inchangé (aucun 400)."""
    name = env.make_touch("clip.mkv")
    seen = {}

    def _fake_transcode(source_abs, dest_abs, edit_data, format_ext, export_options=None):
        seen["format_ext"] = format_ext
        with open(dest_abs, "wb") as fh:
            fh.write(b"\x00\x00fake-mp4")

    monkeypatch.setattr(env.logic, "transcode_video_with_edits", _fake_transcode)

    response = env.run(_payload([name], "png"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == [], body["errors"]
    assert seen["format_ext"] == "mp4"
    assert env.exported_files(body) == ["clip.mp4"]


def test_audio_falls_back_to_wav_exactly_as_before(env):
    """Audio + format image : repli wav historique, inchangé (aucun 400)."""
    name = env.make_wav()
    response = env.run(_payload([name], "png"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert body["errors"] == [], body["errors"]
    assert env.exported_files(body) == ["sound.wav"]


def test_video_keeps_gif(env, monkeypatch):
    """gif reste honoré pour une vidéo (déjà accepté hier)."""
    name = env.make_touch("clip.mp4")
    seen = {}

    def _fake_transcode(source_abs, dest_abs, edit_data, format_ext, export_options=None):
        seen["format_ext"] = format_ext
        with open(dest_abs, "wb") as fh:
            fh.write(b"GIF89a")

    monkeypatch.setattr(env.logic, "transcode_video_with_edits", _fake_transcode)

    response = env.run(_payload([name], "gif"))

    assert response.status == 200, _body(response)
    assert seen["format_ext"] == "gif"
    assert env.exported_files(_body(response)) == ["clip.gif"]


def test_invalid_path_keeps_per_item_error_semantics(env):
    """Un chemin invalide reste une erreur PAR ITEM (200 + errors[]), pas un 400."""
    name = env.make_png()
    response = env.run(_payload([name, "../escape.png"], "png"))

    assert response.status == 200, _body(response)
    body = _body(response)
    assert [entry["path"] for entry in body["errors"]] == ["../escape.png"]
    assert env.exported_files(body) == ["image.png"]

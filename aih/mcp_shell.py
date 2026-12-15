# Copyright (C) Holaf — ComfyUI-AI-Helper.
# SPDX-License-Identifier: GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License, version 3 or any later
# version. <https://www.gnu.org/licenses/>

"""mcp_shell.py — Outil MCP ``shell_run`` (LOT ④) : exécution de commandes DURCIE.

⚠️ Ce module n'est **PAS un clone de ``run_shell``** (``POST /aih/blobby/exec``,
qui reste **bit pour bit inchangé** pour Blobby). Il corrige, une par une, les
faiblesses auditée de cette route historique :

.. list-table::
   :header-rows: 1

   * - Faiblesse de ``/aih/blobby/exec``
     - Ici
   * - ``timeout=15`` codé en dur
     - paramétrable, défaut 15 s, **plafond 120 s** (réglages d'interface)
   * - aucune borne de sortie (stdout+stderr concaténés en entier)
     - **plafond d'octets** par flux + ``truncated`` / ``stdout_bytes`` /
       ``stderr_bytes`` explicites — **jamais de coupe silencieuse**
   * - ``stdin`` non redirigé
     - **``subprocess.DEVNULL`` obligatoire** : aucune commande ne peut attendre
       une saisie
   * - ``cwd`` non spécifié (hérite du process ComfyUI)
     - **explicite**, borné à une **racine configurable**, refus de sortie
   * - ``env`` complet hérité
     - **environnement minimal explicite** (liste blanche)
   * - aucun journal
     - **journal structuré** : commande tronquée, ``cwd``, durée, code retour,
       ``truncated``, client demandeur
   * - aucune détection de commande interactive (⇒ attente jusqu'au timeout)
     - **refus lisible** AVANT exécution (``vim``, ``top``, ``less``, ``ssh``
       sans ``-T``…)
   * - code retour concaténé dans le texte (ou perdu)
     - **champ ``returncode`` toujours présent** ; timeout ⇒ **erreur MCP**
   * - ``shell=True`` sans contrôle de groupe de processus
     - ``start_new_session`` ⇒ **le groupe entier est tué** au timeout

``shell=True`` ou ``argv[]`` ? — **``shell=True`` est conservé, et c'est un
choix assumé.** Justification :

1. **aucun gain de sécurité de l'autre côté** : un appelant qui peut exécuter
   ``argv[]`` peut toujours lancer ``/bin/bash -c '<chaîne>'`` ; la barrière
   réelle est la **permission ``shell``** (fail-closed, révocable) et les gardes
   de ce module (racine ``cwd``, ``env`` minimal, plafonds), pas la forme de
   l'argument ;
2. **valeur d'usage** : l'outil sert à un agent qui enchaîne des commandes
   composées (``grep … | head``, ``ls -la && du -sh *``) ; imposer ``argv[]``
   casserait ces usages sans rien protéger ;
3. **compatibilité** : le comportement observable reste proche de la route
   historique que les utilisateurs connaissent, ce qui rend le durcissement
   explicable — seules les **faiblesses** listées ci-dessus changent.

Corollaire assumé : ``shell=True`` ⇒ les méta-caractères (``|``, ``&&``,
redirections) sont interprétés. C'est **documenté dans la description de
l'outil** vue par le LLM, et c'est pour cela que la détection de commande
interactive analyse la chaîne **segment par segment** (elle ne peut pas se
contenter du premier mot).
"""

import json
import logging
import os
import shlex
import signal
import subprocess
import threading
import time

try:  # import à plat (tests) / relatif (package aih)
    from aih import mcp_gateway
    from aih.mcp_outils import (
        ArgumentsInvalides,
        _arg_entier,
        _arg_texte,
        _echec,
        _resultat,
        outil_mcp,
    )
except ImportError:  # pragma: no cover - package aih
    from .. import mcp_gateway  # type: ignore
    from ..mcp_outils import (  # type: ignore
        ArgumentsInvalides,
        _arg_entier,
        _arg_texte,
        _echec,
        _resultat,
        outil_mcp,
    )

# ── Réglages (TOUS éditables dans l'onglet « AIH · MCP ») ───────────────

#: Racine autorisée du ``cwd`` (chaîne vide ⇒ racine par défaut du pack).
CLE_RACINE = "blobbyMcpShellRoot"
#: Délai par défaut d'une commande (secondes).
CLE_DELAI = "blobbyMcpShellTimeout"
#: Délai MAXIMAL qu'un appelant peut demander (secondes).
CLE_DELAI_MAX = "blobbyMcpShellTimeoutMax"
#: Plafond d'octets retenus par flux (stdout et stderr séparément).
CLE_SORTIE = "blobbyMcpShellOutputMax"

#: Délai par défaut (secondes) — même valeur que la route historique.
DELAI_DEFAUT = 15
#: Plafond ABSOLU du délai : la valeur est bornée par le réglage, lui-même
#: plafonné ici (un réglage ne peut pas ouvrir une commande éternelle).
DELAI_PLATEFOND = 120
DELAI_MIN = 1

#: Plafond de sortie par défaut (64 Kio) et bornes du réglage.
SORTIE_DEFAUT = 64 * 1024
SORTIE_MIN = 1024
SORTIE_PLATEFOND = 1024 * 1024

#: Longueur maximale acceptée d'une commande (caractères).
MAX_COMMANDE = 4000
#: Longueur maximale acceptée d'un ``cwd`` (caractères).
MAX_CWD = 1024

#: Taille des blocs lus dans les tuyaux (octets).
BLOC_LECTURE = 8192
#: Attente maximale des threads de lecture après la fin du processus (s).
ATTENTE_LECTURE = 2.0

#: Durée de commande journalisée (caractères) : jamais la commande entière
#: (une commande peut contenir un secret passé en argument).
JOURNAL_COMMANDE_MAX = 120


def _reglages():
    """Lecture défensive de ``blobby.json`` (source unique : ``mcp_gateway``)."""
    try:
        return mcp_gateway.lire_reglages()
    except Exception as e:  # pragma: no cover - chemin défensif
        logging.warning(f"[MCP][shell] réglages illisibles: {e}")
        return {}


def racine_par_defaut():
    """Racine proposée quand le réglage est vide : dossier de ComfyUI.

    ``folder_paths.base_path`` (le dossier d'installation de ComfyUI) est le
    répertoire de travail historique de la route shell : on le garde comme
    défaut pour ne pas casser les habitudes — mais il est désormais **visible
    et modifiable** dans l'interface. Hors runtime ComfyUI (tests, CLI), repli
    sur le répertoire courant du process.
    """
    try:
        import folder_paths  # type: ignore

        base = getattr(folder_paths, "base_path", None)
        if isinstance(base, str) and base and os.path.isdir(base):
            return os.path.abspath(base)
    except Exception:
        pass
    try:
        return os.path.abspath(os.getcwd())
    except Exception:  # pragma: no cover - cwd supprimé
        return os.path.abspath(os.sep)


def _entier_borne(valeur, defaut, mini, maxi):
    """Entier EFFECTIF d'un réglage (valeur illisible ⇒ ``defaut``, borné)."""
    if isinstance(valeur, bool) or valeur is None:
        return defaut
    if isinstance(valeur, float) and valeur.is_integer():
        valeur = int(valeur)
    if isinstance(valeur, str) and valeur.strip().lstrip("-").isdigit():
        valeur = int(valeur.strip())
    if not isinstance(valeur, int):
        return defaut
    return max(mini, min(maxi, valeur))


def _racine_effective(valeur):
    """Chemin ABSOLU de la racine autorisée (réglage vide/illisible ⇒ défaut)."""
    if isinstance(valeur, str) and valeur.strip():
        candidat = os.path.abspath(os.path.expanduser(valeur.strip()))
        if os.path.isdir(candidat):
            return candidat
    return racine_par_defaut()


def reglages_shell():
    """Réglages EFFECTIFS du shell (relus à CHAQUE appel, jamais mis en cache).

    Returns:
        dict: ``{racine, racine_defaut, delai_defaut, delai_max, sortie_max}``.
        Un réglage absent ou illisible prend son défaut (fail-safe) ; les
        entiers sont bornés par les plafonds du module.
    """
    donnees = _reglages()
    brut_racine = donnees.get(CLE_RACINE)
    racine = _racine_effective(brut_racine)

    delai_max = _entier_borne(
        donnees.get(CLE_DELAI_MAX), DELAI_PLATEFOND, DELAI_MIN, DELAI_PLATEFOND
    )
    delai_defaut = _entier_borne(
        donnees.get(CLE_DELAI), DELAI_DEFAUT, DELAI_MIN, DELAI_PLATEFOND
    )
    # Un défaut supérieur au plafond demandé serait incohérent : on le ramène.
    if delai_defaut > delai_max:
        delai_defaut = delai_max
    return {
        "racine": racine,
        "racine_defaut": not (isinstance(brut_racine, str) and brut_racine.strip()),
        "delai_defaut": delai_defaut,
        "delai_max": delai_max,
        "sortie_max": _entier_borne(
            donnees.get(CLE_SORTIE), SORTIE_DEFAUT, SORTIE_MIN, SORTIE_PLATEFOND
        ),
    }


#: Catalogue des réglages du shell exposé à l'interface (SOURCE UNIQUE).
#:
#: ⚠️ L'onglet « AIH · MCP » construit ses contrôles À PARTIR de cette liste :
#: ajouter un réglage ici sans son contrôle (et inversement) casse le test de
#: couverture UI. Aucune clé de ``blobby.json`` n'est écrite en dur côté client.
REGLAGES_CATALOGUE = (
    {
        "id": "racine",
        "cle": CLE_RACINE,
        "type": "chemin",
        "defaut": "",
        "min": None,
        "max": None,
        "label_key": "settings.mcpShellRoot",
        "help_key": "settings.mcpShellRootHint",
    },
    {
        "id": "delai_defaut",
        "cle": CLE_DELAI,
        "type": "entier",
        "defaut": DELAI_DEFAUT,
        "min": DELAI_MIN,
        "max": DELAI_PLATEFOND,
        "label_key": "settings.mcpShellTimeout",
        "help_key": "settings.mcpShellTimeoutHint",
    },
    {
        "id": "delai_max",
        "cle": CLE_DELAI_MAX,
        "type": "entier",
        "defaut": DELAI_PLATEFOND,
        "min": DELAI_MIN,
        "max": DELAI_PLATEFOND,
        "label_key": "settings.mcpShellTimeoutMax",
        "help_key": "settings.mcpShellTimeoutMaxHint",
    },
    {
        "id": "sortie_max",
        "cle": CLE_SORTIE,
        "type": "entier",
        "defaut": SORTIE_DEFAUT,
        "min": SORTIE_MIN,
        "max": SORTIE_PLATEFOND,
        "label_key": "settings.mcpShellOutput",
        "help_key": "settings.mcpShellOutputHint",
    },
)

#: Index du catalogue par identifiant.
REGLAGE_PAR_ID = {entree["id"]: entree for entree in REGLAGES_CATALOGUE}


def etat_reglages_shell():
    """Réglages EFFECTIFS + métadonnées de contrôle, pour l'interface web."""
    effectifs = reglages_shell()
    etat = []
    for entree in REGLAGES_CATALOGUE:
        identifiant = entree["id"]
        valeur = effectifs.get(identifiant)
        if identifiant == "racine":
            valeur_rendue = "" if effectifs["racine_defaut"] else effectifs["racine"]
        else:
            valeur_rendue = valeur
        etat.append({
            "id": identifiant,
            "key": entree["cle"],
            "type": entree["type"],
            "value": valeur_rendue,
            "default": entree["defaut"],
            "min": entree["min"],
            "max": entree["max"],
            "label_key": entree["label_key"],
            "help_key": entree["help_key"],
            "effective": effectifs[identifiant] if identifiant != "racine"
            else effectifs["racine"],
        })
    return etat


def definir_reglages_shell(demandes):
    """Écrit des réglages du shell (VALIDÉS tous ensemble avant la 1ʳᵉ écriture).

    Args:
        demandes: ``{identifiant: valeur}`` — identifiants du catalogue.

    Returns:
        list: l'état effectif relu après écriture (même forme que
        :func:`etat_reglages_shell`).

    Raises:
        ValueError: identifiant inconnu, type invalide, valeur hors bornes ou
            répertoire de racine inexistant (message toujours lisible).
    """
    if not isinstance(demandes, dict) or not demandes:
        raise ValueError("réglages doit être un objet non vide")
    inconnues = sorted(set(demandes) - set(REGLAGE_PAR_ID))
    if inconnues:
        raise ValueError("réglage(s) inconnu(s): " + ", ".join(inconnues))

    a_ecrire = {}
    for identifiant, valeur in demandes.items():
        entree = REGLAGE_PAR_ID[identifiant]
        if entree["type"] == "chemin":
            if valeur is None:
                a_ecrire[entree["cle"]] = ""
                continue
            if not isinstance(valeur, str):
                raise ValueError(f"réglage '{identifiant}' : chemin attendu")
            texte = valeur.strip()
            if not texte:
                a_ecrire[entree["cle"]] = ""
                continue
            chemin = os.path.abspath(os.path.expanduser(texte))
            if not os.path.isdir(chemin):
                raise ValueError(
                    f"réglage '{identifiant}' : répertoire introuvable ({chemin})"
                )
            a_ecrire[entree["cle"]] = chemin
            continue
        # Entier : booléens refusés (True n'est pas 1), texte numérique toléré.
        if isinstance(valeur, bool) or valeur is None:
            raise ValueError(f"réglage '{identifiant}' : entier attendu")
        if isinstance(valeur, float) and valeur.is_integer():
            valeur = int(valeur)
        if isinstance(valeur, str) and valeur.strip().lstrip("-").isdigit():
            valeur = int(valeur.strip())
        if not isinstance(valeur, int):
            raise ValueError(f"réglage '{identifiant}' : entier attendu")
        if valeur < entree["min"] or valeur > entree["max"]:
            raise ValueError(
                f"réglage '{identifiant}' : {valeur} hors bornes "
                f"[{entree['min']}, {entree['max']}]"
            )
        a_ecrire[entree["cle"]] = valeur

    for cle, valeur in a_ecrire.items():
        mcp_gateway.ecrire_reglage(cle, valeur)
    return etat_reglages_shell()


# ── Refus (erreurs LISIBLES, jamais un timeout) ─────────────────────────


class RefusShell(Exception):
    """Refus d'exécution : ``code`` machine + ``message`` lisible."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)


# ── Détection des commandes INTERACTIVES ───────────────────────────────

#: Exécutables qui ouvrent un terminal interactif : sans TTY, ils échouent ou
#: bouclent jusqu'au timeout. On les refuse AVANT exécution (erreur lisible).
INTERACTIFS = frozenset({
    "vim", "vi", "nvim", "view", "vimdiff", "nano", "pico", "emacs", "ed",
    "micro", "joe", "mcedit",
    "less", "more", "most", "pg", "man", "info", "pager",
    "top", "htop", "atop", "btop", "iotop", "nmon", "watch", "cmatrix",
    "ncdu", "mc", "ranger", "nnn", "vifm", "tmux", "screen", "script",
    "dialog", "whiptail", "fzf", "peco",
    "ssh", "ftp", "sftp", "telnet", "nc", "ncat", "netcat", "socat",
    "sqlite3", "mysql", "psql", "redis-cli", "mongo", "passwd", "su",
    "login",
    "python", "python3", "ipython", "node", "irb", "ghci",
    "bash", "sh", "zsh", "fish", "csh", "ksh", "dash", "pwsh", "powershell",
})

#: Préfixes transparents : ``sudo vim`` doit être détecté comme ``vim``.
PREFIXES = frozenset({
    "sudo", "doas", "env", "nice", "ionice", "nohup", "command", "exec",
    "stdbuf", "time", "timeout", "builtin", "setsid", "chrt", "unbuffer",
    "xargs",
})

#: Opérateurs de composition (un nouveau segment commence après chacun).
OPERATEURS = frozenset({
    "|", "||", "&&", "&", ";", ";;", "\n", "(", ")", "{", "}", "|&", "!", ">",
    ">>", "<", "<<", "2>", "2>>", "&>",
})

#: Options (des préfixes transparents) qui consomment la valeur suivante :
#: sans cela, « sudo -u root top » serait lu comme la commande « root ».
OPTIONS_A_VALEUR = frozenset({
    "-u", "-g", "-n", "-c", "-p", "-U", "-C", "-I", "-P", "-L", "-s",
    "-d", "-E", "-i", "-o", "-e", "-t", "-r", "-D", "--user", "--group",
    "--unset", "--processes", "--max-args", "--replace",
})

#: Options qui rendent un exécutable « interactif » (REPL / shell).
_OPTIONS_INTERACTIVES = frozenset({"-i", "--interactive"})

#: Options qui rendent ``ssh`` NON interactif (le seul cas autorisé).
_SSH_NON_INTERACTIF = frozenset({"-T", "-oBatchMode=yes", "-o", "batchmode=yes"})


def _segments(commande):
    """Découpe une ligne de commande en segments (opérateurs compris).

    Utilise :func:`shlex.shlex` avec ``punctuation_chars`` pour que ``a|b``
    (sans espaces) soit bien vu comme deux commandes distinctes. En cas de
    syntaxe illisible (guillemet non fermé), on renvoie la chaîne entière comme
    un seul segment : la détection reste prudente, l'exécution tranchera.
    """
    try:
        analyseur = shlex.shlex(commande, posix=True, punctuation_chars=True)
        analyseur.whitespace_split = True
        jetons = list(analyseur)
    except ValueError:
        return [[commande]]
    segments = []
    courant = []
    for jeton in jetons:
        if jeton in OPERATEURS or set(jeton) <= set("|&;<>(){}"):
            if courant:
                segments.append(courant)
            courant = []
            continue
        courant.append(jeton)
    if courant:
        segments.append(courant)
    return segments


def _depouiller(segment):
    """Retire affectations et préfixes transparents, renvoie (mot, reste)."""
    jetons = list(segment)
    while jetons:
        tete = jetons[0]
        # Affectation d'environnement (VAR=valeur cmd).
        if "=" in tete and not tete.startswith("-"):
            nom = tete.split("=", 1)[0]
            if nom.isidentifier():
                jetons.pop(0)
                continue
        base = os.path.basename(tete.strip("\"'"))
        if base in PREFIXES:
            jetons.pop(0)
            # Les options du préfixe, et la durée d'un éventuel ``timeout``.
            if base == "timeout" and jetons:
                jetons.pop(0)  # durée
            while jetons and jetons[0].startswith("-"):
                option = jetons.pop(0)
                if option in OPTIONS_A_VALEUR and jetons:
                    jetons.pop(0)  # valeur de l'option (ex. « -u root »)
            continue
        break
    if not jetons:
        return "", []
    return os.path.basename(jetons[0].strip("\"'")), jetons[1:]


def detecter_commande_interactive(commande):
    """Raison lisible si la commande ouvrirait un terminal, sinon ``None``.

    Le shell MCP n'a **pas de terminal** (``stdin=DEVNULL``) : sans ce refus,
    ``vim`` ou ``top`` échoueraient salement ou consommeraient tout le délai.
    """
    for segment in _segments(commande):
        mot, reste = _depouiller(segment)
        if not mot:
            continue
        if mot in _OPTIONS_INTERACTIVES:
            continue
        if mot not in INTERACTIFS:
            continue
        if mot in ("bash", "sh", "zsh", "fish", "csh", "ksh", "dash",
                   "python", "python3", "ipython", "node", "irb", "ghci",
                   "pwsh", "powershell"):
            # Un interpréteur n'est refusé que s'il ouvre un REPL.
            if any(opt in _OPTIONS_INTERACTIVES for opt in reste):
                return (
                    f"« {mot} {' '.join(reste)} » ouvrirait un interpréteur "
                    "interactif : le shell MCP n'a pas de terminal."
                )
            if mot in ("python", "python3", "node", "irb", "ghci") and not reste:
                return (
                    f"« {mot} » sans script ni « -c » attendrait des lignes sur "
                    "l'entrée standard, qui est fermée (DEVNULL)."
                )
            continue
        if mot == "ssh":
            if not (_SSH_NON_INTERACTIF & set(reste)):
                return (
                    "« ssh » sans « -T » ouvrirait une session interactive : "
                    "utilisez « ssh -T » (mode non interactif) pour une commande "
                    "distante."
                )
            continue
        return (
            f"commande interactive refusée : « {mot} ». Le shell MCP n'a pas de "
            "terminal (entrée standard fermée) — utilisez une commande non "
            "interactive (cat, sed, grep, head…)."
        )
    return None


# ── Résolution du ``cwd`` (borné à la racine) ──────────────────────────


def resoudre_cwd(demande, racine):
    """Chemin absolu du répertoire d'exécution, GARANTI sous ``racine``.

    Accepte un chemin relatif (résolu depuis la racine) ou absolu, mais refuse
    tout ce qui sort de la racine — y compris via ``..`` ou un lien symbolique
    (comparaison sur les chemins RÉELS).

    Raises:
        RefusShell: ``cwd_hors_racine`` ou ``cwd_introuvable``.
    """
    racine_reele = os.path.realpath(racine)
    if not demande:
        return racine_reele
    candidat = demande if os.path.isabs(demande) else os.path.join(racine_reele, demande)
    candidat = os.path.realpath(candidat)
    try:
        commun = os.path.commonpath([candidat, racine_reele])
    except ValueError:  # lecteurs différents (Windows) ⇒ hors racine
        commun = ""
    if commun != racine_reele:
        raise RefusShell(
            "cwd_hors_racine",
            f"cwd refusé : « {demande} » sort de la racine autorisée "
            f"({racine_reele}). Modifiez la racine dans l'onglet « AIH · MCP » "
            "si ce répertoire doit être accessible.",
        )
    if not os.path.isdir(candidat):
        raise RefusShell(
            "cwd_introuvable", f"cwd introuvable ou non répertoire : « {demande} »"
        )
    return candidat


# ── Environnement minimal ───────────────────────────────────────────────


def env_minimal(cwd=None):
    """Environnement EXPLICITE de la commande (jamais hérité en bloc).

    Liste blanche volontairement courte : de quoi faire fonctionner un binaire
    (``PATH``, ``HOME``, locale, ``TERM`` non interactif) sans exposer au client
    MCP les secrets du process ComfyUI (jetons d'API, ``*_KEY``, ``HF_TOKEN``…).
    """
    def _valeur(nom, defaut=""):
        valeur = os.environ.get(nom)
        return valeur if isinstance(valeur, str) and valeur else defaut

    env = {
        "PATH": _valeur("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": _valeur("HOME", os.path.expanduser("~")),
        "LANG": _valeur("LANG", "C.UTF-8"),
        "LC_ALL": _valeur("LC_ALL", ""),
        "TERM": "dumb",
        "SHELL": interpreter_shell() or "/bin/sh",
        "PYTHONIOENCODING": "utf-8",
        "AIH_MCP_SHELL": "1",
    }
    if cwd:
        env["PWD"] = cwd
    return {cle: valeur for cle, valeur in env.items() if valeur}


def interpreter_shell():
    """Interpréteur utilisé par ``shell=True`` (identique à la route historique)."""
    if os.name == "nt":  # pragma: no cover - Windows : cmd.exe par défaut
        return None
    shell = os.environ.get("SHELL", "/bin/sh")
    if os.path.exists("/bin/bash"):
        shell = "/bin/bash"
    return shell


# ── Exécution bornée ───────────────────────────────────────────────────


class _Flux:
    """Collecte bornée d'un flux (stdout ou stderr) sans charger en mémoire."""

    def __init__(self, plafond):
        self.plafond = max(0, int(plafond))
        self.total = 0
        self._garde = bytearray()
        self._verrou = threading.Lock()
        self.fini = False

    def ajouter(self, bloc):
        with self._verrou:
            self.total += len(bloc)
            manque = self.plafond - len(self._garde)
            if manque > 0:
                self._garde.extend(bloc[:manque])

    def texte(self):
        with self._verrou:
            return bytes(self._garde).decode("utf-8", "replace")

    @property
    def tronque(self):
        with self._verrou:
            return self.total > len(self._garde)


def _pomper(flux, etat):
    """Thread de lecture : draine le tuyau en ne gardant que le plafond."""
    try:
        while True:
            bloc = flux.read(BLOC_LECTURE)
            if not bloc:
                break
            etat.ajouter(bloc)
    except Exception:  # pragma: no cover - tuyau fermé brutalement
        pass
    finally:
        etat.fini = True
        try:
            flux.close()
        except Exception:  # pragma: no cover
            pass


def _tuer_groupe(proc):
    """Tue TOUT le groupe de processus (``shell=True`` crée des enfants).

    Un simple ``proc.kill()`` ne tuerait que le shell : ``sh -c 'sleep 99'``
    laisserait ``sleep`` vivant. D'où ``start_new_session=True`` à la création.
    """
    try:
        if os.name != "nt" and hasattr(os, "killpg"):
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        else:  # pragma: no cover - Windows
            proc.kill()
    except Exception:  # pragma: no cover - déjà mort
        try:
            proc.kill()
        except Exception:
            pass


def executer_commande(commande, cwd=None, delai=None, sortie_max=None,
                      demandeur="-"):
    """Exécute ``commande`` dans un ``cwd`` déjà validé, avec toutes les bornes.

    Args:
        commande: ligne de commande (``shell=True``).
        cwd: répertoire d'exécution ABSOLU (déjà borné à la racine).
        delai: délai en secondes (déjà validé).
        sortie_max: plafond d'octets PAR FLUX.
        demandeur: identité du client MCP (journal structuré seulement).

    Returns:
        dict: résultat complet — ``returncode``, ``timed_out``, ``truncated``,
        ``stdout_bytes``/``stderr_bytes``, ``duration_ms``, textes bornés.

    Raises:
        RefusShell: commande interactive ou argument invalide (AVANT lancement).
    """
    if not isinstance(commande, str) or not commande.strip():
        raise RefusShell("commande_vide", "commande vide")
    if len(commande) > MAX_COMMANDE:
        raise RefusShell(
            "commande_trop_longue",
            f"commande trop longue ({len(commande)} > {MAX_COMMANDE} caractères)",
        )

    raison = detecter_commande_interactive(commande)
    if raison:
        _journaliser(commande, cwd, 0, None, False, demandeur, refus=True)
        raise RefusShell("commande_interactive", raison)

    plafond = SORTIE_DEFAUT if sortie_max is None else int(sortie_max)
    plafond = max(SORTIE_MIN, min(SORTIE_PLATEFOND, plafond))
    delai = DELAI_DEFAUT if delai is None else float(delai)

    shell = interpreter_shell()
    options = {}
    if os.name == "nt":  # pragma: no cover - Windows
        options["creationflags"] = getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )
    else:
        options["start_new_session"] = True

    sortie, erreur = _Flux(plafond), _Flux(plafond)
    debut = time.monotonic()
    proc = None
    try:
        proc = subprocess.Popen(
            commande,
            shell=True,
            executable=shell,
            cwd=cwd,
            env=env_minimal(cwd),
            stdin=subprocess.DEVNULL,          # ⚠️ plus jamais d'attente de saisie
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=False,
            bufsize=0,
            **options,
        )
        lecteurs = [
            threading.Thread(target=_pomper, args=(proc.stdout, sortie), daemon=True),
            threading.Thread(target=_pomper, args=(proc.stderr, erreur), daemon=True),
        ]
        for lecteur in lecteurs:
            lecteur.start()
        expire = False
        try:
            code = proc.wait(timeout=delai)
        except subprocess.TimeoutExpired:
            expire = True
            _tuer_groupe(proc)
            try:
                code = proc.wait(timeout=5)
            except subprocess.TimeoutExpired:  # pragma: no cover - rétif
                code = None
        for lecteur in lecteurs:
            lecteur.join(ATTENTE_LECTURE)
    except FileNotFoundError as e:
        raise RefusShell("interpreteur_introuvable", f"interpréteur introuvable : {e}")
    except OSError as e:
        raise RefusShell("lancement_impossible", f"lancement impossible : {e}")

    duree_ms = int((time.monotonic() - debut) * 1000)
    tronque = sortie.tronque or erreur.tronque
    _journaliser(commande, cwd, duree_ms, code, tronque, demandeur,
                 refus=False, expire=expire)
    return {
        "command": commande,
        "cwd": cwd,
        "shell": shell or "cmd.exe",
        "timeout_s": delai,
        "duration_ms": duree_ms,
        "returncode": code,
        "timed_out": expire,
        "truncated": tronque,
        "output_max_bytes": plafond,
        "stdout_bytes": sortie.total,
        "stderr_bytes": erreur.total,
        "stdout": sortie.texte(),
        "stderr": erreur.texte(),
        "ok": (code == 0) and not expire,
    }


def _journaliser(commande, cwd, duree_ms, code, tronque, demandeur,
                 refus=False, expire=False):
    """Journal STRUCTURÉ (jamais la commande entière : elle peut porter un secret)."""
    extrait = commande if len(commande) <= JOURNAL_COMMANDE_MAX else (
        commande[:JOURNAL_COMMANDE_MAX] + "…"
    )
    try:
        logging.info(
            "[MCP][shell] refuse=%s client=%s cwd=%s duration_ms=%d rc=%s "
            "truncated=%s timed_out=%s command=%s",
            refus, demandeur or "-", cwd or "-", duree_ms,
            "-" if code is None else code, tronque, expire, extrait.replace("\n", " "),
        )
    except Exception:  # pragma: no cover - journalisation jamais bloquante
        pass


# ── Outil MCP ──────────────────────────────────────────────────────────

_PROP_COMMANDE = {
    "type": "string",
    "description": (
        "Ligne de commande exécutée par le shell (interprétée : pipes, « && », "
        "redirections et variables y fonctionnent). L'entrée standard est FERMÉE "
        "et les programmes interactifs (vim, top, less…) sont refusés."
    ),
}
_PROP_CWD = {
    "type": "string",
    "description": (
        "Répertoire d'exécution, RELATIF à la racine autorisée (ou absolu s'il "
        "est sous cette racine). Refusé hors racine. Défaut : la racine."
    ),
}
_PROP_DELAI = {
    "type": "number",
    "minimum": DELAI_MIN,
    "description": (
        f"Délai en secondes (défaut {DELAI_DEFAUT}, plafond paramétrable — "
        f"{DELAI_PLATEFOND} s au maximum). Dépassement ⇒ erreur explicite, "
        "jamais un succès vide."
    ),
}

def _refus_json(code, message, **details):
    charge = {"code": code, "error": message}
    charge.update(details)
    return _echec(json.dumps(charge, ensure_ascii=False, indent=2))


@outil_mcp(
    "shell_run",
    "Exécute une commande shell NON interactive sur la machine ComfyUI et "
    "renvoie code retour, sortie bornée et durée. Bornes imposées par le "
    "serveur : délai maximal, plafond d'octets (champ « truncated » explicite), "
    "répertoire d'exécution confiné à une racine configurable, environnement "
    "minimal, entrée standard fermée. Les programmes interactifs sont refusés.",
    {
        "type": "object",
        "properties": {
            "command": _PROP_COMMANDE,
            "cwd": _PROP_CWD,
            "timeout": _PROP_DELAI,
        },
        "required": ["command"],
        "additionalProperties": False,
    },
    "shell",
)
def _outil_shell_run(arguments):
    """``shell_run`` — toute la robustesse est dans :func:`executer_commande`."""
    reglages = reglages_shell()
    commande = _arg_texte(arguments, "command", max_longueur=MAX_COMMANDE)
    cwd_demande = _arg_texte(arguments, "cwd", requis=False, max_longueur=MAX_CWD)
    delai = _arg_entier(arguments, "timeout", requis=False, defaut=None)

    if delai is None:
        delai = reglages["delai_defaut"]
    elif delai > reglages["delai_max"]:
        # ⚠️ Refus AVANT lancement : le plafond est un réglage d'interface.
        return _refus_json(
            "delai_hors_bornes",
            f"timeout {delai} s dépasse le plafond autorisé "
            f"({reglages['delai_max']} s) — modifiable dans l'onglet « AIH · MCP ».",
            timeout_s=delai,
            timeout_max_s=reglages["delai_max"],
        )
    elif delai < DELAI_MIN:
        return _refus_json(
            "delai_hors_bornes", f"timeout trop court ({delai} s < {DELAI_MIN} s)"
        )

    try:
        cwd = resoudre_cwd(cwd_demande, reglages["racine"])
        resultat = executer_commande(
            commande,
            cwd=cwd,
            delai=delai,
            sortie_max=reglages["sortie_max"],
            demandeur=mcp_gateway.client_courant(),
        )
    except RefusShell as refus:
        return _refus_json(refus.code, refus.message)

    if resultat["timed_out"]:
        # ⚠️ Timeout = ERREUR MCP explicite (jamais un « succès vide »).
        return _refus_json(
            "delai_depasse",
            f"commande interrompue après {resultat['timeout_s']} s "
            "(délai dépassé) — code retour indisponible.",
            cwd=resultat["cwd"],
            duration_ms=resultat["duration_ms"],
            timed_out=True,
            truncated=resultat["truncated"],
            stdout_bytes=resultat["stdout_bytes"],
            stderr_bytes=resultat["stderr_bytes"],
            stdout=resultat["stdout"],
            stderr=resultat["stderr"],
        )
    return _resultat(resultat)


#: Noms déclarés par ce module (vérifié par les tests : aucun oubli silencieux).
NOMS_OUTILS = ("shell_run",)

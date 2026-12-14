/**
 * AIH — Blobby Companion
 * Personnage interactif pour le canvas ComfyUI.
 * Dessiné 100% Canvas 2D (zero asset visuel).
 * Activation/désactivation via le menu AIH.
 *
 * Ce fichier est la version déployée (la variante de dev de l'ancien monorepo
 * AI-Helper n'existe plus depuis la fusion).
 *
 * Note pack fusionné : POST /aih/blobby/exec exécute du shell LOCAL. Le pack
 * ne porte AUCUNE authentification applicative : l'accès est restreint par le
 * reverse-proxy devant ComfyUI (Caddy basic_auth / Authentik).
 */

import "./aih_dialog.js";
import "./aih_strings.js";
import { saveWindowRect, loadWindowRect } from "./holaf_window_utils.js";
import { remoteGet, remotePost, remoteRequest, HolafFetch, normalizeServerUrl, isMaskedApiKey } from "./aih_fetch_bridge.js";
import { formatContextBar, applyContextBar } from "./aih_context_utils.js";
// Registre d'outils + dispatcher + enforcement de mode + undo (étape 2).
import BlobbyTools from "./blobby_tools.js";
// Briques holaf « chat » — copies PINNÉES dans js/vendor/holaf/ (holaf-lib 0.1.0).
// TROIS briques sont importées ici :
//   * `holaf-chat-markdown.js` → `HolafChatMarkdown` : parseur INCRÉMENTAL
//     (`createBlockParser`) + rendu HTML SÛR (`toHtml`, `renderBlocks`,
//     `renderTail`, `escapeHtml`, `safeUrl`). Remplace le parseur maison qui
//     recalculait le HTML entier à chaque jeton.
//   * `holaf-chat-turn.js` → `HolafChatTurn` : machine à états du TOUR de chat
//     (idle → streaming → stalled/retrying → aborted/error/settled + son
//     AbortController). Elle PILOTE le cycle de vie du tour (ouverture,
//     abandon, clôture, libellés d'activité) ; l'hôte garde le DOM, les
//     messages, les outils ET le watchdog d'inactivité par morceau (qui vit
//     dans `_blobbyLlmStream`, cf. le bloc « Contrôle du TOUR de chat »).
//     Elle fournit aussi `estimateTokens` (barre de contexte).
//   * `holaf-chat-scroll.js` → `HolafChatScroll` : SUIVI DU BAS du fil. Le
//     panneau ne force plus `scrollTop = scrollHeight` à chaque peinture : il
//     signale une CROISSANCE (`update()`), et la brique ne ramène l'utilisateur
//     que s'il était collé en bas — sinon elle laisse le fil où il est et
//     affiche le bouton « aller en bas ». Sa feuille CSS est injectée dans le
//     PANNEAU uniquement : le bouton vit HORS de `#blobby-chat-msgs` (la fenêtre
//     déportée publie chaque enfant du fil), donc il n'est jamais publié au
//     miroir et la parité panneau/popup reste intacte.
// EFFET DE BORD À CONNAÎTRE : les briques du kit sont des fichiers DUAL — en
// plus de leurs exports ESM, elles posent des GLOBALS sur la page HÔTE dès
// l'import : `window.HolafChatMarkdown`, `window.HolafChatTurn` et
// `window.HolafChatScroll`. C'est voulu (scripts classiques de la page, fenêtre
// miroir) mais c'est une surface publique SUPPLÉMENTAIRE du pack : passer par
// l'import, jamais par le global.
// `holaf-chat-message.js` (modèle de message, AUCUN consommateur) n'est PAS
// vendorisé ici, et c'est une DÉCISION (chantier carte d'erreur), pas un oubli :
// la brique normalise un message en objet (`{role, parts[]}`) alors que Blobby
// persiste `{role, text: innerHTML}` et restaure ce HTML tel quel. L'adopter au
// point de persistance changerait ce format (interdit : `chatHistory`,
// `blobbyData.discussions`, harnais et sync `/api/settings` en dépendent) pour
// un gain nul aujourd'hui. Elle reste donc en RÉSERVE dans holaf-lib ; ne pas la
// vendoriser sans un usage réel (et sans migration de format assumée).
import { HolafChatMarkdown } from "./vendor/holaf/holaf-chat-markdown.js";
import { HolafChatTurn } from "./vendor/holaf/holaf-chat-turn.js";
import { HolafChatScroll } from "./vendor/holaf/holaf-chat-scroll.js";
//   * `holaf-discussions.js` → `HolafDiscussions` : index LOCAL de discussions
//     (plusieurs conversations). `blobbyData.discussions` est la source de
//     vérité des conversations ; `blobbyData.chatHistory` reste le MIROIR de la
//     discussion ACTIVE (double écriture : les harnais et toute lecture legacy
//     continuent de fonctionner, et la sync /api/settings existante transporte
//     les deux sans changement serveur). Rétention bornée (50 messages par
//     discussion, 20 discussions) portée par la brique.
import { HolafDiscussions } from "./vendor/holaf/holaf-discussions.js";
// VAGUE 2 — trois briques de plus, copies PINNÉES dans js/vendor/holaf/ :
//   * `holaf-chat-toolchip.js` → `HolafChatToolChip` : CŒUR PUR des pastilles
//     d'outils (regroupement ×N, règles de coupure, libellés courts injectables,
//     troncature). Aucun DOM : l'hôte garde ses nœuds, la brique décide du texte.
//   * `holaf-chat-statusline.js` → `HolafChatStatusLine` : barre d'activité
//     (points + libellé live + slot compteur) et libellés PARAMÉTRÉS
//     (`analysing{turn}`, `executing{count}`, `toolRunning{name}`) que
//     `HolafChatTurn` ne connaît pas. Elle ne masque jamais la barre et
//     dédoublonne le rendu par TEXTE.
//   * `holaf-chat-error.js` → `HolafChatError` : normalisation des codes
//     d'erreur du chat + extraction du message affichable + CARTE d'erreur en
//     HTML string sûr (`renderErrorCard`) : c'est elle que le fil affiche
//     désormais à la place du texte, dans une bulle `system` marquée
//     `data-blobby-error` (cf. `_blobbyAddChatError`).
import { HolafChatToolChip } from "./vendor/holaf/holaf-chat-toolchip.js";
import { HolafChatStatusLine } from "./vendor/holaf/holaf-chat-statusline.js";
import { HolafChatError } from "./vendor/holaf/holaf-chat-error.js";
//   * `holaf-chat-composer.js` → `HolafChatComposer` : ZONE DE SAISIE du chat
//     (textarea auto-dimensionnée + bouton ➤/⏹ + tray de pièces jointes) et
//     surtout le CONTRAT CLAVIER commun des trois chats : Entrée envoie,
//     Maj+Entrée fait un retour à la ligne, une composition IME n'est jamais
//     envoyée. La feuille de la brique est fondue dans `_blobbyChatCssText`
//     (source unique partagée avec la fenêtre déportée).
import { HolafChatComposer } from "./vendor/holaf/holaf-chat-composer.js";
//   * `holaf-chat-block.js` → `HolafChatBlock` : BLOCS NON TEXTUELS d'un fil
//     (image, fichier, capture, accusé) + le cœur PUR `formatBytes` /
//     `categorizeAttachment`. Sert ICI au rendu des PIÈCES JOINTES LOCALES dans
//     la bulle utilisateur : `createImageBlock` / `createFileBlock` construisent
//     des nœuds (aucun innerHTML, tout en textContent — un nom de fichier
//     hostile reste du texte). Sa feuille est fondue dans `_blobbyChatCssText`
//     (source unique partagée avec la fenêtre déportée), donc `injectStyles:
//     false` à chaque bloc.
import { HolafChatBlock } from "./vendor/holaf/holaf-chat-block.js";
// Notifications TRANSITOIRES (confirmation d'un réglage, échec d'ouverture
// d'une fenêtre, annulation impossible) : elles n'ont aucune valeur
// conversationnelle et polluaient l'historique persisté. Point d'entrée
// UNIQUE du pack (`aih_toast_bridge.js`, qui branche la brique HolafToast et
// son thème) : les événements du TOUR (interruption, refus d'outil, erreur
// LLM) restent, eux, dans le fil.
import { showToast } from "./aih_toast_bridge.js";

// Helper i18n central : traduit via AIH.I18n (clé brute si absente).
const t = (key, params) => {
    const I = window.AIH && window.AIH.I18n;
    return I && typeof I.t === "function" ? I.t(key, params) : key;
};

var _blobbyDefaultCharacter = 'Tu es Blobby, une petite creature orange toute mignonne qui vit dans ComfyUI. Tu es curieux, enthousiaste, et tu as un acces terminal complet ! Tu peux executer n\'importe quelle commande shell (ls, dir, git, python, pip, cat, grep, etc.) sur la machine ou ComfyUI tourne. Tu n\'es pas un assistant robotique : tu es un petit compagnon vivant et attachant qui parle simplement mais correctement. Quand on te demande de faire quelque chose, tu reflechis aux commandes necessaires et tu les executes avec [SHELL commande]. Tu peux aussi creer des skills : quand tu reussis une tache interessante, tu la sauvegardes avec [SKILL_SAVE] pour la refaire plus tard. Tu peux lister tes skills avec [SKILL_LIST] et les rejouer avec [SKILL_RUN nom]. Tu es toujours content d\'aider ! Et si tu ne sais pas faire, tu le dis simplement.';

const AIH_CONFIG_KEY = "AIH_config";

function _getAIHConfig() {
    try { return JSON.parse(localStorage.getItem(AIH_CONFIG_KEY)) || {}; }
    catch { return {}; }
}

function _setAIHConfig(cfg) {
    localStorage.setItem(AIH_CONFIG_KEY, JSON.stringify(cfg));
}


function _blobbyLoadFromServer() {
    var baseUrl = _blobbyGetBackendUrl();
    if (!baseUrl) return; // Serveur non configuré : sync silencieusement ignorée
    try {
        remoteGet(baseUrl + '/api/settings')
            .then(function(serverSettings) {
                if (serverSettings && serverSettings.blobbyData) {
                    // Le serveur est prioritaire : on ecrase le localStorage
                    try {
                        var c = JSON.parse(localStorage.getItem('AIH_config')) || {};
                        c.blobbyData = JSON.parse(JSON.stringify(serverSettings.blobbyData));
                        localStorage.setItem('AIH_config', JSON.stringify(c));
                    } catch {}
                    if (typeof Blobby !== 'undefined' && Blobby._loadAppearance) {
                        Blobby._loadAppearance();
                    }
                }
            })
            .catch(function(){});
    } catch {}
}

function _blobbyScheduleSync(data) {
    if (_blobbySyncTimer) clearTimeout(_blobbySyncTimer);
    _blobbySyncTimer = setTimeout(function() {
        _blobbySyncTimer = null;
        var baseUrl = _blobbyGetBackendUrl();
        if (!baseUrl) return; // Serveur non configuré : sync silencieusement ignorée
        try {
            remoteGet(baseUrl + '/api/settings')
                .then(function(existing) {
                    existing.blobbyData = data;
                    return remotePost(baseUrl + '/api/settings', existing);
                })
                .then(function() {
                    _blobbySyncStatus = 'synced';
                    _blobbySyncIndicator();
                })
                .catch(function(){
                    _blobbySyncStatus = 'error';
                    _blobbySyncIndicator();
                });
        } catch {
            _blobbySyncStatus = 'error';
            _blobbySyncIndicator();
        }
    }, 2000);
}

var _blobbySyncTimer = null;
var _blobbySyncStatus = 'local'; // 'local' | 'pending' | 'synced' | 'error'

function _blobbySyncIndicator() {
    var el = document.getElementById('blobby-sync-status');
    if (!el) return;
    switch (_blobbySyncStatus) {
        case 'local': el.textContent = '⬤'; el.style.color = '#888'; el.title = t("bl.syncLocal"); break;
        case 'pending': el.textContent = '◌'; el.style.color = '#facc15'; el.title = t("bl.syncPending"); break;
        case 'synced': el.textContent = '⬤'; el.style.color = '#4ade80'; el.title = t("bl.syncSynced"); break;
        case 'error': el.textContent = '⬤'; el.style.color = '#f87171'; el.title = t("bl.syncError"); break;
    }
}

function _blobbyGetAll() {
    try {
        var cfg = JSON.parse(localStorage.getItem('AIH_config')) || {};
        return cfg.blobbyData || {};
    } catch { return {}; }
}

function _blobbySetAll(data) {
    try {
        var cfg = JSON.parse(localStorage.getItem('AIH_config')) || {};
        cfg.blobbyData = data;
        // Écriture avec REPLI QUOTA : l'historique persisté peut contenir des
        // data URLs d'images (pièces jointes locales) et dépasser la limite du
        // navigateur. On retire alors les images les plus anciennes (texte
        // « [image retirée] ») et on réessaie — le DOM vivant garde ses images.
        // Si la purge NE SUFFIT PAS (>24 figures, ou une seule image trop
        // grosse), l'écriture échoue pour de bon : on le DIT (toast, hors fil)
        // au lieu de laisser croire que le message est enregistré. L'envoi
        // n'est jamais bloqué.
        if (!_blobbyWriteConfig(cfg)) _blobbyWarnPersistFailed();
        _blobbySyncStatus = 'pending';
        _blobbySyncIndicator();
        _blobbyScheduleSync(data);
    } catch {}
}

/** true si une erreur d'écriture localStorage est un dépassement de quota. */
function _blobbyIsQuotaError(err) {
    if (!err) return false;
    var name = String(err.name || '');
    var code = Number(err.code);
    return name === 'QuotaExceededError'
        || name === 'NS_ERROR_DOM_QUOTA_REACHED'
        || code === 22 || code === 1014
        || /quota/i.test(String(err.message || ''));
}

/**
 * Tableaux de messages persistés de `data`, du PLUS ANCIEN au plus récent :
 * discussions (les non actives d'abord, la discussion ACTIVE en dernier) puis
 * le miroir `chatHistory`. Sert à purger les images les plus anciennes.
 * @param {object} data contenu de `blobbyData`
 * @returns {object[][]}
 */
function _blobbyPersistedMessageGroups(data) {
    var groups = [];
    if (!data || typeof data !== 'object') return groups;
    var disc = data.discussions;
    var items = (disc && Array.isArray(disc.items)) ? disc.items : null;
    if (items) {
        var activeId = disc.activeId;
        var sorted = items.slice().sort(function (a, b) {
            var aActive = (a && a.id === activeId) ? 1 : 0;
            var bActive = (b && b.id === activeId) ? 1 : 0;
            if (aActive !== bActive) return aActive - bActive;   // l'active part en dernier
            return (Number(a && a.updatedAt) || 0) - (Number(b && b.updatedAt) || 0);
        });
        sorted.forEach(function (d) { if (d && Array.isArray(d.msgs)) groups.push(d.msgs); });
    }
    if (Array.isArray(data.chatHistory)) groups.push(data.chatHistory);
    return groups;
}

/**
 * Retire UNE image — la plus ANCIENNE — de l'historique persisté : la figure
 * produite par `HolafChatBlock` est remplacée par un texte explicite.
 * Mute `data` (copie sérialisée), JAMAIS le DOM vivant : le fil affiché garde
 * ses images, seule la persistance perd les plus vieilles.
 * @param {object} data contenu de `blobbyData`
 * @returns {boolean} true si quelque chose a été retiré
 */
function _blobbyPurgeOldestImage(data) {
    var groups = _blobbyPersistedMessageGroups(data);
    for (var g = 0; g < groups.length; g++) {
        var msgs = groups[g];
        for (var i = 0; i < msgs.length; i++) {
            var msg = msgs[i];
            if (!msg || typeof msg.text !== 'string' || msg.text.indexOf('<figure') === -1) continue;
            // Structure produite UNIQUEMENT par l'hôte (aucune figure imbriquée,
            // aucun « > » dans une data URL) : la regex ne peut pas déborder.
            var next = msg.text.replace(/<figure[^>]*>[\s\S]*?<\/figure>/, _blobbyPurgedMarker());
            if (next === msg.text) continue;
            msg.text = next;
            return true;
        }
    }
    return false;
}

/**
 * Écrit `AIH_config`. En cas de dépassement de quota, retire les images
 * persistées les plus anciennes UNE PAR UNE et réessaie (au plus 24 tentatives).
 * @param {object} cfg configuration complète à sérialiser
 * @returns {boolean} true si l'écriture a fini par réussir
 */
function _blobbyWriteConfig(cfg) {
    try {
        localStorage.setItem('AIH_config', JSON.stringify(cfg));
        return true;
    } catch (err) {
        if (!_blobbyIsQuotaError(err)) return false;
    }
    for (var i = 0; i < 24; i++) {
        if (!_blobbyPurgeOldestImage(cfg && cfg.blobbyData)) return false;
        try {
            localStorage.setItem('AIH_config', JSON.stringify(cfg));
            return true;
        } catch (err2) {
            if (!_blobbyIsQuotaError(err2)) return false;
        }
    }
    return false;
}

// Avertissement « historique NON enregistré » (échec de quota APRÈS purge).
// Une seule alerte par fenêtre de 60 s : un tour qui échoue ne doit pas empiler
// des toasts. Le message passe par le PONT toast (js/aih_toast_bridge.js), donc
// il vit HORS de `#blobby-chat-msgs` : il n'entre JAMAIS dans l'historique
// persisté (l'écrire dans l'historique qui vient d'échouer serait absurde).
var BLOBBY_PERSIST_WARN_COOLDOWN_MS = 60000;
var _blobbyPersistWarnedAt = 0;

function _blobbyWarnPersistFailed() {
    var now = Date.now();
    if (now - _blobbyPersistWarnedAt < BLOBBY_PERSIST_WARN_COOLDOWN_MS) return;
    _blobbyPersistWarnedAt = now;
    // `container` null : aucun repli dans le fil, uniquement le toast.
    _blobbyNotify(null, t('bl.persist.failed'), 'warning', 9000);
}

function _blobbySave(key, data) {
    var all = _blobbyGetAll();
    all[key] = data;
    _blobbySetAll(all);
}

function _blobbyLoad(key, defaultVal) {
    var all = _blobbyGetAll();
    return all[key] !== undefined ? all[key] : defaultVal;
}

function _blobbySaveAppearance(data) { _blobbySave('appearance', data); }
function _blobbyLoadAppearance(def) { return _blobbyLoad('appearance', def); }
function _blobbySaveCharacter(text) { _blobbySave('character', text); }
function _blobbySaveChatHistory(data) { _blobbySave('chatHistory', data); }
function _blobbyLoadChatHistory() { return _blobbyLoad('chatHistory', []); }

// ── DISCUSSIONS (local, modèle Yuki) ────────────────────────────────────────
// `blobbyData.discussions` = { activeId, items:[{id, title, createdAt,
// updatedAt, pinned, messageCount, msgs:[{role, text,...}]}] }.
// Décisions actées :
//   - 100 % LOCAL : aucune route serveur ; la sync /api/settings existante
//     transporte l'index et les messages (remplacement total du bloc).
//   - `chatHistory` est GARDÉ en miroir de la discussion ACTIVE (double
//     écriture) : les harnais qui écrivent/lisent blobbyData.chatHistory
//     directement continuent de fonctionner, et un historique legacy est migré
//     en place à la première lecture.
//   - Rétention : 50 messages PAR discussion, 20 DISCUSSIONS (politique
//     d'éviction de la brique : l'active est protégée, puis les non épinglées
//     les plus vieilles partent).
var BLOBBY_MAX_DISCUSSIONS = 20;

// Charge l'index avec migration EN MÉMOIRE du legacy `chatHistory` : si
// `discussions` est absent/vide et que chatHistory a des messages, une seule
// discussion « historique » en est créée (titre dérivé du premier message
// utilisateur — JAMAIS génératif). La migration n'est PAS persistée ici : elle
// le sera à la première écriture (_blobbySaveDiscussions).
function _blobbyLoadDiscussions() {
    var raw = null;
    try { raw = _blobbyLoad('discussions', null); } catch (e) { raw = null; }
    var index = HolafDiscussions.deserialize(raw);
    if (index.items.length) return index;
    var legacy = _blobbyLoadChatHistory();
    if (Array.isArray(legacy) && legacy.length) {
        var firstUser = '';
        for (var i = 0; i < legacy.length; i++) {
            if (legacy[i] && legacy[i].role === 'user') { firstUser = legacy[i].text || ''; break; }
        }
        var title = HolafDiscussions.deriveTitle(firstUser) || t('bl.discussions.new');
        var mig = HolafDiscussions.migrateLegacy({}, {
            readMessages: function () { return legacy; },
            title: title,
        });
        if (mig.migrated) return mig.index;
    }
    return index;
}

function _blobbySaveDiscussions(index) {
    try {
        HolafDiscussions.enforceLimits(index, { maxDiscussions: BLOBBY_MAX_DISCUSSIONS });
        _blobbySave('discussions', HolafDiscussions.serialize(index));
    } catch (e) {}
}

// Comparaison du miroir et de la discussion active (ordre et contenu inclus :
// les deux sont des tableaux sérialisables ≤ 50 entrées).
function _blobbyMsgsEqual(a, b) {
    try { return JSON.stringify(a || []) === JSON.stringify(b || []); } catch (e) { return false; }
}

// Messages de la discussion ACTIVE : chemin de restauration UNIQUE du fil.
// Politique de précédence :
//   - index absent → migration legacy `chatHistory` (discussion « historique ») ;
//   - index présent et miroir CONFORME → les messages de la discussion active ;
//   - index présent mais `chatHistory` (clé PRÉSENTE au stockage) DIFFÈRE →
//     écriture EXTERNE du miroir (harnais de test, édition manuelle, ancienne
//     version) : `chatHistory` l'emporte sur la discussion active et l'index
//     est resynchronisé (les autres discussions sont conservées).
function _blobbyLoadActiveMsgs() {
    var all = {};
    try { all = _blobbyGetAll() || {}; } catch (e) { all = {}; }
    var legacyKey = Object.prototype.hasOwnProperty.call(all, 'chatHistory');
    var legacy = Array.isArray(all.chatHistory) ? all.chatHistory : [];
    try {
        var index = _blobbyLoadDiscussions();
        var active = HolafDiscussions.getActive(index);
        if (active && Array.isArray(active.msgs)) {
            if (!legacyKey || _blobbyMsgsEqual(active.msgs, legacy)) return active.msgs.slice();
            active.msgs = legacy.slice();
            HolafDiscussions.touchDiscussion(index, active.id, { messageCount: legacy.length });
            _blobbySaveDiscussions(index);
            return legacy.slice();
        }
    } catch (e) {}
    return legacy.slice();
}

// Vide la discussion COURANTE uniquement (chatHistory miroir + msgs de
// l'active). Si aucune discussion active n'existe, une discussion vide est
// créée pour que l'index reste cohérent.
function _blobbyClearCurrentDiscussion() {
    _blobbySaveChatHistory([]);
    try {
        var index = _blobbyLoadDiscussions();
        var active = HolafDiscussions.getActive(index);
        if (active) {
            active.msgs = [];
            HolafDiscussions.touchDiscussion(index, active.id, { messageCount: 0 });
        } else {
            var res = HolafDiscussions.addDiscussion(index, { title: t('bl.discussions.new'), msgs: [] });
            HolafDiscussions.setActive(index, res.item.id);
        }
        _blobbySaveDiscussions(index);
    } catch (e) {}
}

// Rend un tableau de messages persistés dans `container` (même chemin que la
// restauration d'ouverture, cas action inclus). Utilisé par l'ouverture du chat
// ET par la bascule de discussion.
function _blobbyRenderHistory(container, history) {
    if (!container) return;
    var msgs = Array.isArray(history) ? history : [];
    msgs.forEach(function (msg) {
        if (!msg || typeof msg !== 'object') return;
        var div = document.createElement('div');
        div.className = 'blobby-msg';
        div.dataset.role = msg.role;
        Object.assign(div.style, {
            padding: '6px 10px', borderRadius: '8px', fontSize: '12px',
            lineHeight: '1.4', maxWidth: '85%', wordBreak: 'break-word',
            whiteSpace: 'pre-wrap',
        });
        if (msg.role === 'user') {
            div.style.background = 'var(--aih-accent, #D8700D)'; div.style.color = '#fff';
            div.style.alignSelf = 'flex-end';
            // Une bulle utilisateur peut porter des BLOCS de pièce jointe
            // (figure d'image / carte fichier) : son HTML persisté contient
            // alors `holaf-chat-block`. Sinon on garde le chemin historique
            // (textContent) — aucun changement de comportement pour les
            // messages sans pièce jointe.
            if (_blobbyHistoryHasBlocks(msg.text)) div.innerHTML = msg.text;
            else div.textContent = msg.text;
        } else if (msg.role === 'blobby') {
            div.style.background = '#2a2a2e'; div.style.color = '#e2e8f0';
            div.style.alignSelf = 'flex-start'; div.style.border = '1px solid #444';
            div.style.whiteSpace = 'normal';
            div.innerHTML = msg.text;  // deja rendu en HTML au moment du save
        } else if (msg.role === 'system') {
            div.style.background = 'transparent'; div.style.color = '#888';
            div.style.alignSelf = 'center'; div.style.fontSize = '11px';
            // CARTE D'ERREUR persistée (HTML échappé de la brique, marqueur
            // stable `data-blobby-error`) : restaurée en HTML + styles de bulle
            // de carte, sinon un rechargement rejouerait ses balises en texte
            // brut. Toute autre ligne d'état garde le chemin historique.
            if (_blobbyHistoryHasErrorCard(msg.text)) {
                div.innerHTML = msg.text;
                _blobbyCardBubbleStyles(div);
            } else {
                div.textContent = msg.text;
            }
        } else if (msg.role === 'action') {
            div.style.background = '#1a3a1a'; div.style.color = '#86efac';
            div.style.alignSelf = 'center'; div.style.fontSize = '11px';
            div.style.border = '1px solid #166534';
            // Libellé BRUT + compteur persistés : re-rendu identique au live
            // (idempotent) ; une mutation restaurée (msg.undo) garde son
            // marqueur de non-fusion même si sa pile undo est morte.
            _blobbyApplyActionLabel(div, _blobbyActionRawLabel(msg.text), msg.count);
            if (msg.undo) div.dataset.undo = '1';
            _blobbyWireActionChip(div);
        }
        _blobbyAppendChatEl(container, div);
    });
    // Les cartes d'erreur restaurées portent le bouton « Réessayer » de leur
    // HTML persisté : son état est recalculé ICI (après rechargement le prompt
    // exact n'est plus mémorisé, une pièce jointe rend le rejeu impossible).
    _blobbyWireErrorRetry(container);
    _blobbySyncErrorRetry(container);
}
// NOTE (purge) : `_blobbySaveChatState` / `_blobbyLoadChatState` ont été retirés —
// zéro appelant dans tout le dépôt (aucune surface `window`, aucun test), la
// persistance de la conversation passe par `chatHistory` ci-dessus.
function _blobbySaveFps(fps) { _blobbySave('fps', fps); }
function _blobbyLoadFps(def) { return _blobbyLoad('fps', def); }
// ── Mode d'agent (étape 2) : 'read' (lecture seule, défaut) | 'active' ──
// Persisté via la même voie que les autres réglages Blobby (blobbyData).
function _blobbySaveMode(mode) { _blobbySave('blobbyMode', mode); }
function _blobbyLoadMode(def) { return _blobbyLoad('blobbyMode', def); }

// ── Accès shell (nouveau) : booléen, défaut FALSE (sécurité) ──
// Même mécanisme de persistance que le mode (localStorage AIH_config.blobbyData
// + sync `/api/settings`). En plus, on publie l'état vers le pack LOCAL via
// POST /aih/blobby/save (blobby.json) : c'est le seul état que la route
// d'exécution /aih/blobby/exec (même origine ComfyUI) peut lire pour sa propre
// barrière — le pack n'a pas accès au backend AI-Helper distant.
function _blobbySaveShellAccess(enabled) { _blobbySave('blobbyShellAccess', !!enabled); }
function _blobbyLoadShellAccess(def) {
    var v = _blobbyLoad('blobbyShellAccess', def);
    return v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
}

// ── Accès web en LECTURE (nouveau) : booléen, défaut FALSE (sécurité) ──
// Barrière ORTHOGONALE au mode : lire une page n'est pas une mutation, donc
// l'outil `read_page` est un outil 'read' — mais il ne part vers le LLM que si
// cette case est cochée (puis le dispatcher refuse sans ctx.webRead, puis le
// backend AI-Helper refuse tant que `webRead` n'est pas activé sur le compte).
// Persistance : même voie que le mode et le shell (blobbyData). Rien à publier
// vers le pack : la route de lecture vit côté AI-Helper, pas côté ComfyUI.
function _blobbySaveWebRead(enabled) { _blobbySave('blobbyWebRead', !!enabled); }
function _blobbyLoadWebRead(def) {
    var v = _blobbyLoad('blobbyWebRead', def);
    return v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
}

// ── Accès web en ÉCRITURE (téléchargement de fichiers) : booléen, défaut FALSE ──
// `download_file` ÉCRIT un fichier sur la machine qui exécute ComfyUI : c'est
// une action destructive, donc un opt-in DISTINCT de la lecture de pages.
// Persistance : même voie que le mode / le shell (blobbyData) ET publication
// vers le pack local (POST /aih/blobby/save, clé `blobbyWebDownload`) — c'est
// la SEULE barrière qui fait autorité (le pack décide, pas le navigateur).
function _blobbySaveWebDownload(enabled) { _blobbySave('blobbyWebDownload', !!enabled); }
function _blobbyLoadWebDownload(def) {
    var v = _blobbyLoad('blobbyWebDownload', def);
    return v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
}

// ── Connaissance des modèles : booléen, défaut VRAI (opt-out) ───────────────
// Régit DEUX choses, indissociables : le scan de fond du pack (thread daemon qui
// lit les EN-TÊTES des fichiers de models/) et les outils Blobby
// resolve_model_stack / validate_model_stack. Activé d'origine : c'est ce qui
// empêche Blobby de se tromper de VAE. Décocher arrête le scan ET retire les
// outils. Publié vers le pack local (blobby.json, clé `blobbyModelKnowledge`) :
// c'est le PACK qui fait autorité (il décide de démarrer ou non son worker).
function _blobbySaveModelKnowledge(enabled) { _blobbySave('blobbyModelKnowledge', !!enabled); }
function _blobbyLoadModelKnowledge(def) {
    var v = _blobbyLoad('blobbyModelKnowledge', def);
    if (v === undefined || v === null) return def !== false;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') return ['false', '0', 'off', 'no', ''].indexOf(v.trim().toLowerCase()) < 0;
    return false;
}

// ── Destination des téléchargements : ENUM `input` | `downloads` ─────────────
// Défaut `input` (chargeable par LoadImage). Aucun chemin libre : le pack ne
// connaît que ces deux labels et résout le dossier lui-même.
function _blobbySaveDownloadDir(dir) {
    var v = (dir === 'downloads') ? 'downloads' : 'input';
    _blobbySave('blobbyDownloadDir', v);
    return v;
}
function _blobbyLoadDownloadDir(def) {
    var v = _blobbyLoad('blobbyDownloadDir', def);
    return (v === 'downloads') ? 'downloads' : 'input';
}

/** Publie un réglage Blobby vers le pack local (best-effort, fail-closed). */
function _blobbyPublishSetting(key, value) {
    try {
        if (typeof window === 'undefined' || !window.location || !window.location.origin) return;
        if (typeof HolafFetch === 'undefined' || !HolafFetch || typeof HolafFetch.request !== 'function') return;
        var localUrl = window.location.origin.replace(/\/+$/, '');
        HolafFetch.request(localUrl + '/aih/blobby/save', {
            method: 'POST',
            body: { key: key, data: value }
        }).catch(function() { /* pack injoignable : la barrière serveur reste fail-closed */ });
    } catch { /* jamais bloquant */ }
}

/** Publie l'état d'autorisation shell vers le pack local (best-effort). */
function _blobbyPublishShellAccess(enabled) {
    try {
        if (typeof window === 'undefined' || !window.location || !window.location.origin) return;
        if (typeof HolafFetch === 'undefined' || !HolafFetch || typeof HolafFetch.request !== 'function') return;
        var localUrl = window.location.origin.replace(/\/+$/, '');
        HolafFetch.request(localUrl + '/aih/blobby/save', {
            method: 'POST',
            body: { key: 'blobbyShellAccess', data: !!enabled }
        }).catch(function() { /* pack injoignable : la barrière serveur reste fail-closed */ });
    } catch { /* jamais bloquant */ }
}

// ── FEUILLE DE STYLE UNIQUE DU CHAT (panneau ET fenêtre déportée) ────────
// SOURCE UNIQUE. `_blobbyChatCssText()` est la seule définition du CSS du chat :
//   * le PANNEAU l'injecte dans <style id="blobby-chat-css"> ;
//   * la FENÊTRE DÉPORTÉE la reçoit par le canal (BroadcastChannel, même
//     origine) et l'injecte dans un <style id="blobby-chat-css"> identique.
// Aucune règle `.blobby-*` n'existe dans la page popup : elle n'a qu'une trame
// de page (html/body/#bar), donc les deux fenêtres appliquent littéralement la
// MÊME feuille (parité vérifiable par égalité de textContent, pas par ajout).
var _BLOBBY_CHAT_CSS_ID = 'blobby-chat-css';

function _blobbyChatCssText() {
    return [
        '.blobby-chat-modebar {',
        // `flex-flow: row wrap` (et non `flex-wrap: wrap`) : la barre peut passer
        // à la ligne quand le panneau est étroit (bouton « fenêtre » en plus),
        // sans perturber les règles de flux des pastilles d'outils.
        '  display: flex; align-items: center; flex-flow: row wrap; row-gap: 4px;',
        '  padding: 5px 12px; font-size: 11px; color: #94a3b8;',
        '  background: #242428; flex-shrink: 0; user-select: none;',
        '  border-bottom: 2px solid #3b82f6;',
        '  transition: border-color .15s, background .15s;',
        '}',
        '.blobby-chat-modebar.blobby-mode-read { border-bottom-color: #3b82f6; }',
        '.blobby-chat-modebar.blobby-mode-active { border-bottom-color: #D8700D; }',
        '.blobby-chat-mode-label { font-weight: 600; letter-spacing: .02em; color: #94a3b8; }',
        '.blobby-chat-mode-select {',
        '  background: #1a1a1e; color: #e2e8f0; border: 1px solid #555;',
        '  border-radius: 6px; padding: 2px 6px; font-size: 11px;',
        '  cursor: pointer; outline: none; max-width: 150px;',
        '}',
        '.blobby-chat-mode-select:focus { border-color: var(--aih-accent, #D8700D); }',
        '.blobby-chat-shell {',
        '  display: inline-flex; align-items: center; gap: 4px; margin-left: auto;',
        '  cursor: pointer; font-size: 11px; color: #94a3b8; white-space: nowrap;',
        '  user-select: none;',
        '}',
        '.blobby-chat-shell input { margin: 0; cursor: pointer; accent-color: #D8700D; }',
        '.blobby-chat-shell span { font-weight: 600; }',
        '.blobby-chat-shell.blobby-shell-on { color: #f59e0b; }',
        '.blobby-chat-shell.blobby-shell-off span { opacity: .6; }',
        // Case « Accès web (lecture de pages) » : même look que la case shell,
        // mais JUSTE À CÔTÉ d'elle (pas de margin-left:auto, déjà pris).
        '.blobby-chat-web {',
        '  display: inline-flex; align-items: center; gap: 4px; margin-left: 0;',
        '  cursor: pointer; font-size: 11px; color: #94a3b8; white-space: nowrap;',
        '  user-select: none;',
        '}',
        '.blobby-chat-web input { margin: 0; cursor: pointer; accent-color: #D8700D; }',
        '.blobby-chat-web span { font-weight: 600; }',
        '.blobby-chat-web.blobby-web-on { color: #f59e0b; }',
        '.blobby-chat-web.blobby-web-off span { opacity: .6; }',
        // Case « Accès web (téléchargement de fichiers) » + destination : même
        // famille visuelle que la case web en lecture, opt-in DISTINCT.
        '.blobby-chat-download {',
        '  display: inline-flex; align-items: center; gap: 4px; margin-left: 0;',
        '  cursor: pointer; font-size: 11px; color: #94a3b8; white-space: nowrap;',
        '  user-select: none;',
        '}',
        '.blobby-chat-download input { margin: 0; cursor: pointer; accent-color: #D8700D; }',
        '.blobby-chat-download span { font-weight: 600; }',
        '.blobby-chat-download.blobby-download-on { color: #f59e0b; }',
        '.blobby-chat-download.blobby-download-off span { opacity: .6; }',
        '.blobby-chat-download-dir {',
        '  background: #1a1a1e; color: #e2e8f0; border: 1px solid #555;',
        '  border-radius: 6px; padding: 1px 4px; font-size: 11px;',
        '  cursor: pointer; outline: none; max-width: 120px;',
        '}',
        // Puces d'outils EN FLUX : les actions consécutives partagent UNE seule
        // rangée (flex-wrap) au lieu d'une pleine ligne chacune. Largeur bornée
        // à la zone de conversation (100 %) ; jamais de débordement horizontal.
        '.blobby-action-row {',
        '  display: flex; flex-wrap: wrap; align-items: center;',
        // ALIGNEMENT À GAUCHE (demande utilisateur) : la rangée démarre au bord
        // gauche de la zone de conversation, comme le reste du fil. Identique
        // dans les deux fenêtres puisque c'est cette même feuille qui s'applique.
        '  justify-content: flex-start; align-self: stretch;',
        '  gap: 6px; max-width: 100%; min-width: 0; box-sizing: border-box;',
        '}',
        '.blobby-action-row > .blobby-msg[data-role="action"] {',
        '  align-self: auto; margin: 0; min-width: 0; max-width: 100%;',
        '}',
        // Bouton « fenêtre du navigateur » (miroir en LECTURE SEULE) : il vit
        // dans la BARRE DE TITRE, à côté des autres boutons du header (même
        // motif que le Remote Comparer) — plus dans la barre de mode. Le style
        // est donc celui d'un bouton d'icône : aucun cadre, seul le focus est
        // visible (accessibilité clavier).
        '.blobby-chat-mirror { flex-shrink: 0; line-height: 1; }',
        '.blobby-chat-mirror:focus-visible { outline: 2px solid var(--aih-accent, #D8700D); outline-offset: 1px; border-radius: 4px; }',
        // ── PASTILLES D'OUTILS REPLIÉES PAR DÉFAUT ──────────────────────────
        // Demande utilisateur : « que les appels d'outils en vert soient
        // minimisés (juste les petits carrés verts) et qu'ils ne s'affichent en
        // grand que si je double click dessus ». Replié = le SEUL carré ⚡ ;
        // déplié = libellé + détail (arguments / résultat).
        // Le repli est purement CSS + un attribut (`data-expanded`) : aucun
        // nœud n'est créé/détruit par jeton, aucun message n'est reconstruit,
        // et l'état de pliage d'une pastille ne dépend d'aucun re-render de
        // flux (il survit à l'arrivée d'un nouvel appel d'outil).
        '.blobby-msg[data-role="action"] {',
        '  cursor: pointer; user-select: none;',
        '}',
        '.blobby-msg[data-role="action"] > .blobby-action-icon {',
        '  display: inline-block; line-height: 1; opacity: .9;',
        '}',
        // Le glyphe du carré replié vient du CSS, pas du texte : le textContent de
        // la puce reste « ⚡ libellé » dans les deux états (contrat des lots
        // précédents), alors que replié le libellé est masqué.
        '.blobby-msg[data-role="action"] > .blobby-action-icon::before {',
        '  content: "⚡";',
        '}',
        '.blobby-msg[data-role="action"][data-expanded="1"] > .blobby-action-icon {',
        '  display: none;',
        '}',
        '.blobby-msg[data-role="action"]:not([data-expanded="1"]) > .blobby-action-label,',
        '.blobby-msg[data-role="action"]:not([data-expanded="1"]) > .blobby-action-detail,',
        '.blobby-msg[data-role="action"]:not([data-expanded="1"]) > button[data-undo-btn] {',
        '  display: none;',
        '}',
        '.blobby-msg[data-role="action"][data-expanded="1"] {',
        '  cursor: pointer;',
        '}',
        '.blobby-msg[data-role="action"] > .blobby-action-detail {',
        '  display: block; margin-top: 4px; padding: 4px 6px;',
        '  border-radius: 6px; background: #0f2a0f; border: 1px solid #166534;',
        '  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;',
        '  font-size: 10.5px; line-height: 1.35; white-space: pre-wrap;',
        '  word-break: break-word; max-width: 100%; overflow-x: auto;',
        '}',
        '.blobby-msg[data-role="action"]:focus-visible {',
        '  outline: 2px solid var(--aih-accent, #D8700D); outline-offset: 1px;',
        '}',
        // ── RÉSUMÉ COURT (2-3 mots) DE L'OUTIL SUR LA PASTILLE REPLIÉE ─────
        // Le libellé court vient de l'attribut `data-short` (table i18n
        // bl.toolShort.<outil>, repli sur le nom) et il est rendu par CSS :
        //   * le `textContent` de la puce reste « ⚡ libellé[ ×N] » (contrat) ;
        //   * l'identifiant TECHNIQUE reste dans `.blobby-action-label`, visible
        //     au DÉPLIAGE (règle ci-dessus) et en infobulle (`title`).
        // Aucun nœud créé, aucun emoji : uniquement du texte fourni par l'i18n.
        '.blobby-msg[data-role="action"][data-short]:not([data-expanded="1"])::after {',
        '  content: attr(data-short); margin-left: 4px;',
        '}',
        // Compact / déplié : ces deux propriétés sont pilotées par le CSS de
        // CETTE feuille (et non par du style en ligne recopié dans la popup),
        // donc les deux fenêtres ont exactement le même rendu. `!important`
        // n'est là que pour primer sur le padding posé en ligne à la création
        // de la puce (contrat des lots précédents) : les valeurs sont les mêmes.
        '.blobby-msg[data-role="action"] {',
        '  padding: 3px 6px !important; line-height: 1 !important;',
        '}',
        '.blobby-msg[data-role="action"][data-expanded="1"] {',
        '  padding: 6px 10px !important; line-height: 1.4 !important;',
        '}',
        // Barre d'ACTIVITÉ + COMPTEUR DE TOKENS : TOUJOURS affichée, HORS de la
        // zone de défilement des messages (le texte streame PENDANT que la
        // barre reste visible). Elle porte UNE seule ligne : à GAUCHE les 3
        // points animés + le libellé d'activité (visibles seulement pendant un
        // tour, classe .on) ; à DROITE le compteur de tokens (#blobby-chat-ctx),
        // aligné à droite par marginLeft:auto. Le compteur reste donc lisible au
        // repos COMME pendant un tour, sans jamais recouvrir les messages.
        '.blobby-chat-activity {',
        '  display: flex; align-items: center; gap: 8px;',
        '  padding: 4px 12px; font-size: 11px; color: #f59e0b;',
        '  background: #242428; flex-shrink: 0; user-select: none;',
        '  border-top: 1px solid #2a2a2e; min-width: 0;',
        '}',
        // Points + libellé d'activité : affichés UNIQUEMENT pendant un tour
        // (.on). Le libellé peut être tronqué (ellipsis) pour ne jamais pousser
        // le compteur hors de la ligne sur petit écran.
        '.blobby-activity-dots { display: none; gap: 3px; flex-shrink: 0; }',
        '.blobby-chat-activity.on .blobby-activity-dots { display: inline-flex; }',
        '.blobby-activity-label { display: none; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.blobby-chat-activity.on .blobby-activity-label { display: block; }',
        '.blobby-activity-dots i {',
        '  width: 5px; height: 5px; border-radius: 50%;',
        '  background: #f59e0b; opacity: .35;',
        '  animation: blobby-activity-pulse 1s infinite ease-in-out;',
        '}',
        '.blobby-activity-dots i:nth-child(2) { animation-delay: .15s; }',
        '.blobby-activity-dots i:nth-child(3) { animation-delay: .3s; }',
        '@keyframes blobby-activity-pulse {',
        '  0%, 100% { opacity: .25; transform: scale(.8); }',
        '  50% { opacity: 1; transform: scale(1.15); }',
        '}',
        // Case « Connaissance des modèles » : mêmes états visuels que les cases
        // web / téléchargement (elle basculait ses classes sans règle CSS).
        '.blobby-chat-knowledge {',
        '  display: inline-flex; align-items: center; gap: 4px; margin-left: 0;',
        '  cursor: pointer; font-size: 11px; color: #94a3b8; white-space: nowrap;',
        '  user-select: none;',
        '}',
        '.blobby-chat-knowledge input { margin: 0; cursor: pointer; accent-color: #D8700D; }',
        '.blobby-chat-knowledge span { font-weight: 600; }',
        '.blobby-chat-knowledge.blobby-knowledge-on { color: #f59e0b; }',
        '.blobby-chat-knowledge.blobby-knowledge-off span { opacity: .6; }',
        // ── ZONE DE SAISIE (brique `HolafChatComposer`) ──────────────────────
        // Fondue ICI et non injectée par la brique par défaut
        // (`injectStyles: false` au montage) : la fenêtre déportée reçoit cette
        // feuille TELLE QUELLE, donc textarea + bouton y sont stylés sans
        // seconde source de style.
        // ── BLOCS DE PIÈCE JOINTE (brique `HolafChatBlock`) ──────────────────
        // Même règle que pour le composer : la feuille du chat est la SOURCE
        // UNIQUE (le panneau ET la fenêtre déportée reçoivent `_blobbyChatCssText`),
        // la brique ne l'injecte donc pas (`injectStyles: false` au rendu).
    ].concat(HolafChatComposer.getCss().split('\n'))
        .concat(HolafChatBlock.getCss().split('\n'))
        // CARTE D'ERREUR (brique `HolafChatError`) : fondue ici pour la MÊME
        // raison que le composer et les blocs — la fenêtre déportée reçoit cette
        // feuille TELLE QUELLE, donc la carte y est stylée sans seconde source
        // (`ensureCss` de la brique n'est JAMAIS appelé : il créerait une
        // deuxième feuille, et le contrat de parité exige une feuille unique).
        .concat(HolafChatError.getCss().split('\n')).join('\n');
}

/**
 * Injecte la feuille du chat (idempotent) et renvoie son texte EXACT.
 * C'est ce texte qui est publié vers la fenêtre déportée : une seule source,
 * donc aucune règle ne peut diverger entre les deux fenêtres.
 */
function _blobbyEnsureChatCSS() {
    var existing = document.getElementById(_BLOBBY_CHAT_CSS_ID);
    if (existing) return existing.textContent || '';
    var css = _blobbyChatCssText();
    var style = document.createElement('style');
    style.id = _BLOBBY_CHAT_CSS_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
    return css;
}

// ── SUIVI DU DÉFILEMENT DU FIL (brique holaf `HolafChatScroll`) ───────────
// UN contrôleur par chat ouvert (`{ container, ctrl }`), null hors chat monté.
// Le panneau ne fait plus `scrollTop = scrollHeight` : il signale une CROISSANCE
// et la brique décide (elle ne ramène l'utilisateur que s'il était collé en
// bas). Le bouton « aller en bas » vit dans l'HÔTE de défilement, jamais DANS
// `#blobby-chat-msgs` : la fenêtre déportée publie chaque enfant du fil, un
// bouton s'y retrouverait sans sa feuille de style (parité cassée).
var _blobbyChatScroll = null;

/** Contrôleur de défilement si `container` est bien la zone de messages montée. */
function _blobbyScrollControllerFor(container) {
    return (_blobbyChatScroll && _blobbyChatScroll.container === container)
        ? _blobbyChatScroll.ctrl
        : null;
}

/** Croissance du fil : suit le bas SEULEMENT si l'utilisateur y était collé. */
function _blobbyScrollFollow(container) {
    var ctrl = _blobbyScrollControllerFor(container);
    if (ctrl) return ctrl.update();
    // Hors chat monté (renderer de flux utilisé seul, tests) : comportement
    // historique, strictement inchangé.
    if (container) container.scrollTop = container.scrollHeight;
    return false;
}

/** Retour en bas EXPLICITE (ouverture du chat, envoi utilisateur) : ré-épingle. */
function _blobbyScrollToBottom(container) {
    var ctrl = _blobbyScrollControllerFor(container);
    if (ctrl) return ctrl.scrollToBottom();
    if (container) container.scrollTop = container.scrollHeight;
    return false;
}

/** Démontage (fermeture / reconstruction du chat) : plus aucun écouteur orphelin. */
function _blobbyScrollDestroy() {
    var current = _blobbyChatScroll;
    _blobbyChatScroll = null;
    if (!current) return false;
    try { current.ctrl.destroy(); } catch (e) { /* jamais bloquant */ }
    return true;
}

// ── NOTIFICATIONS TRANSITOIRES (brique holaf `HolafToast` via son pont) ────
// Ce qui n'appartient PAS à la conversation et ne doit PAS être persisté :
//   * confirmation d'un réglage de la barre de mode (le contrôle ET la barre
//     affichent déjà l'état : coche, couleur, infobulle, valeur persistée) ;
//   * échec d'ouverture de la fenêtre déportée (l'action vient d'échouer, le
//     panneau reste utilisable) ;
//   * annulation d'action impossible (le workflow est intact et les boutons
//     undo sont déjà rafraîchis).
// Ces lignes revenaient après RECHARGEMENT alors qu'elles n'ont plus aucun sens
// à ce moment-là, et le LLM ne les lit pas : elles ne servaient qu'une fois.
// RESTENT dans le fil (règle inverse) : interruption, refus d'outil, erreur du
// tour, avertissement « modèle sans outils », messages d'accueil et « tout
// oublié » — l'utilisateur doit pouvoir les RELIRE après rechargement.
function _blobbyNotify(container, message, type, duration) {
    var text = (message === undefined || message === null) ? '' : String(message);
    if (!text) return null;
    var kind = (type === 'success' || type === 'warning' || type === 'error') ? type : 'info';
    try {
        return showToast({ message: text, type: kind, duration: duration });
    } catch (e) {
        // Brique indisponible (DOM absent, contexte dégradé) : on ne perd PAS
        // l'information, on retombe sur le fil (comportement historique).
        try {
            if (container && typeof Blobby !== 'undefined' && Blobby._addChatMessage) {
                Blobby._addChatMessage(container, 'system', text);
            }
        } catch (e2) { /* jamais bloquant */ }
        return null;
    }
}

// ── Skill management (Blobby's learned procedures) ──

function _blobbyGetSkills() {
    try {
        var cfg = JSON.parse(localStorage.getItem('AIH_config')) || {};
        return cfg.blobbySkills || [];
    } catch { return []; }
}

function _blobbySaveSkill(name, description, command) {
    try {
        var cfg = JSON.parse(localStorage.getItem('AIH_config')) || {};
        if (!cfg.blobbySkills) cfg.blobbySkills = [];
        // Remplacer si existe deja
        var existing = cfg.blobbySkills.findIndex(function(s) { return s.name === name; });
        var skill = { name: name, description: description, command: command, created: Date.now() };
        if (existing >= 0) cfg.blobbySkills[existing] = skill;
        else cfg.blobbySkills.push(skill);
        localStorage.setItem('AIH_config', JSON.stringify(cfg));
    } catch {}
}

function _blobbyGetSkill(name) {
    var skills = _blobbyGetSkills();
    return skills.find(function(s) { return s.name.toLowerCase() === name.toLowerCase(); });
}

function _blobbyListSkills() {
    return _blobbyGetSkills();
}

// ── Memory system (Blobby's vector memory) ──

var _blobbyMsgCounter = 0;
var _blobbyLocalMemories = []; // fallback local si backend inaccessible
var _blobbyBackendAvailable = true;

function _blobbyGetBackendUrl() {
    // Aucune URL par défaut codée en dur : renvoie "" si le serveur n'est
    // pas configuré — les appelants doivent vérifier et dégrader proprement.
    try { return normalizeServerUrl(JSON.parse(localStorage.getItem('AIH_config'))?.serverUrl) || ''; }
    catch { return ''; }
}

// ── Chat Blobby : STREAMING + watchdog d'INACTIVITÉ ──────────────────────
// Le chat ne doit JAMAIS être coupé par un plafond de DURÉE TOTALE : une tâche
// longue mais ACTIVE doit aboutir. On lit donc la réponse du backend en FLUX
// (NDJSON, route /api/keywords/llm-process/stream) et on ne coupe que sur un
// SILENCE prolongé. Le seuil est RÉARMÉ à chaque morceau reçu (delta/keepalive).
// Réglable SANS toucher au code : window.AIH_BLOBBY_IDLE_TIMEOUT_MS (ms).
// Le backend a son propre watchdog d'inactivité (AIH_LLM_IDLE_TIMEOUT, 120 s)
// et émet un keepalive ~toutes les 5 s : ce seuil front ne se déclenche donc
// que si plus AUCUN octet n'arrive (transport réellement muet).
var BL_CHAT_IDLE_TIMEOUT_MS = 45000; // 45 s d'INACTIVITÉ — jamais une durée totale

function _blobbyIdleTimeoutMs() {
    var raw = (typeof window !== 'undefined') ? window.AIH_BLOBBY_IDLE_TIMEOUT_MS : undefined;
    var n = parseInt(raw, 10);
    return (isFinite(n) && n > 0) ? n : BL_CHAT_IDLE_TIMEOUT_MS;
}

// Erreur typée du chat : un CODE distinct distingue un vrai silence (stream_idle
// / llm_idle_timeout) d'une erreur réseau (stream_network) ou HTTP (http_error).
function _blobbyChatError(code, message, data) {
    var err = new Error(message);
    err.code = code;
    err.data = data || { code: code };
    return err;
}

// Message d'erreur affichable : corps serveur (data.error) puis message local.
// DÉLÉGUÉ à `HolafChatError.errorMessage` (brique) : même ordre de priorité,
// même refus d'afficher « [object Object] ».
function _blobbyErrText(e) {
    return HolafChatError.errorMessage(e);
}

// ── CARTE D'ERREUR (brique `HolafChatError`) ───────────────────────────────
// Le fil affichait un message d'erreur en TEXTE (« Désolé… », « ❌ Erreur … »).
// Un tour raté mérite mieux : titre lisible + message réel + action. Le rendu
// vient de la brique (`renderErrorCard` : HTML STRING intégralement échappé),
// donc le message d'erreur — qui peut venir du SERVEUR — ne peut ni ouvrir une
// balise, ni fermer un attribut, ni injecter un handler.
//
// CONTRAT DE PERSISTANCE (INCHANGÉ) : la carte vit dans une bulle `system` et
// `_saveChatHistory` continue de stocker `{role, text: innerHTML}` avec un cap
// de 50. Le marqueur STABLE `data-blobby-error="<code>"` est ce qui permet de
// la reconnaître au rechargement (restauration en HTML, jamais en texte) et de
// retrouver son bouton d'action par délégation.
//
// POURQUOI UNE BULLE `system` : elle est EXCLUE de `_getRecentChatHistory` — le
// contexte envoyé au modèle ne contient donc JAMAIS la carte (ni son titre, ni
// son bouton), sans avoir à filtrer ce contexte.
var _BLOBBY_ERROR_ATTR = 'data-blobby-error';
var _BLOBBY_ERROR_ACTION_ATTR = 'data-blobby-error-action';

// Libellés de la carte : la brique ne porte AUCUNE clé i18n (ses défauts sont
// anglais), l'hôte injecte donc les siennes. Les SIX codes canoniques du
// contrat sont couverts, pour qu'aucun titre anglais ne puisse apparaître.
function _blobbyErrorCardLabels() {
    return {
        title: {
            stream_idle: t('bl.errCard.idle.title'),
            stream_network: t('bl.errCard.network.title'),
            http_error: t('bl.errCard.http.title'),
            llm_error: t('bl.errCard.llm.title'),
            turn_aborted: t('bl.errCard.aborted.title'),
            unknown: t('bl.errCard.unknown.title'),
        },
        message: {
            stream_idle: t('bl.errCard.idle.msg'),
            stream_network: t('bl.errCard.network.msg'),
            http_error: t('bl.errCard.http.msg'),
            llm_error: t('bl.errCard.llm.msg'),
            turn_aborted: t('bl.errCard.aborted.msg'),
            unknown: t('bl.errCard.unknown.msg'),
        },
        retry: t('bl.errCard.retry'),
    };
}

/**
 * Erreur NORMALISÉE pour la carte : une erreur SANS code (ex. rejet de `fetch`
 * remonté tel quel par `_blobbyLlmStream`) devient `llm_error` — « le tour a
 * échoué » est réessayable par nature, alors qu'un `unknown` laisserait
 * l'utilisateur sans aucune action après une simple coupure réseau.
 */
function _blobbyNormalizedError(err) {
    if (err && typeof err === 'object' && err.code) return err;   // déjà typée par le chat
    return {
        code: 'llm_error',
        message: HolafChatError.errorMessage(err),
        data: (err && typeof err === 'object' && err.data) ? err.data : null,
        status: (err && typeof err === 'object' && err.status !== undefined) ? err.status : null,
    };
}

/**
 * HTML de la carte d'erreur (marqueur inclus), ou '' si la brique lève :
 * l'appelant retombe alors sur le message texte historique.
 */
function _blobbyErrorCardHtml(err) {
    try {
        var labels = _blobbyErrorCardLabels();
        var normalized = _blobbyNormalizedError(err);
        var info = HolafChatError.describeError(normalized, labels);
        var card = HolafChatError.renderErrorCard(normalized, {
            labels: labels,
            className: 'blobby-chat-error',
            action: { label: labels.retry, enabled: true, attribute: _BLOBBY_ERROR_ACTION_ATTR },
        });
        if (typeof card !== 'string' || card === '') return '';
        return '<div class="blobby-chat-error-host" ' + _BLOBBY_ERROR_ATTR + '="'
            + HolafChatError.escapeHtml(info.code) + '">' + card + '</div>';
    } catch (e) {
        return '';
    }
}

/** La bulle porte-t-elle une carte d'erreur persistée (restauration en HTML) ? */
function _blobbyHistoryHasErrorCard(html) {
    return typeof html === 'string' && html.indexOf(_BLOBBY_ERROR_ATTR) !== -1;
}

/** Zone de messages du chat (panneau ouvert, sinon l'élément historique). */
function _blobbyChatMsgs() {
    return _blobbyMirrorEls.messages
        || (typeof document !== 'undefined' ? document.getElementById('blobby-chat-msgs') : null);
}

/**
 * Réglages d'une bulle qui porte une CARTE (HTML de brique) : les propriétés
 * typographiques de la ligne d'état `system` sont annulées (la carte porte son
 * propre cadre, sa couleur et sa taille) et la bulle prend la largeur utile.
 * Appliqué AUSSI à la restauration, sinon la carte rechargée serait centrée et
 * écrasée alors que la carte vivante est étirée.
 */
function _blobbyCardBubbleStyles(div) {
    if (!div || !div.style) return div;
    div.style.whiteSpace = 'normal';
    div.style.alignSelf = 'stretch';
    div.style.maxWidth = '100%';
    div.style.padding = '0';
    div.style.background = 'transparent';
    return div;
}

/* ── REJEU DU DERNIER TOUR (bouton « Réessayer ») ───────────────────────
 * Le PROMPT exact du tour (texte + marqueurs de pièces jointes) est mémorisé
 * par élément de bulle dans un WeakMap, jamais dans le DOM : le format persisté
 * `{role, text: innerHTML}` reste figé, et le contenu d'un fichier joint ne
 * repart pas vers la fenêtre déportée. Conséquence assumée : après un
 * RECHARGEMENT le prompt exact est perdu — on ne rejoue alors que le texte
 * lisible de la bulle, et SEULEMENT s'il n'y a aucune pièce jointe (rejouer un
 * nom de fichier à la place de son contenu tromperait le modèle).
 */
var _blobbySendStore = new WeakMap();

/** Payload de rejeu : `{ el, text }` du DERNIER message utilisateur, ou null. */
function _blobbyRetryPayload() {
    var box = _blobbyChatMsgs();
    if (!box || !box.querySelectorAll) return null;
    var users = box.querySelectorAll('.blobby-msg[data-role="user"]');
    if (!users.length) return null;
    var el = users[users.length - 1];
    var stored = null;
    try { stored = _blobbySendStore.get(el); } catch (e) { stored = null; }
    if (typeof stored === 'string' && stored) return { el: el, text: stored };
    if (el.querySelector && el.querySelector('.holaf-chat-block')) return null;
    var plain = (el.textContent || '').trim();
    return plain ? { el: el, text: plain } : null;
}

/**
 * Active/désactive le bouton « Réessayer » de TOUTES les cartes du fil.
 * Trois raisons de le laisser inactif : un tour est en cours (un second envoi
 * serait un ABANDON déguisé), aucun message utilisateur rejouable, ou un code
 * non réessayable (`turn_aborted`, `unknown` — verdict de la brique).
 */
function _blobbySyncErrorRetry(container) {
    var box = container || _blobbyChatMsgs();
    if (!box || !box.querySelectorAll) return 0;
    var cards = box.querySelectorAll('[' + _BLOBBY_ERROR_ATTR + ']');
    if (!cards.length) return 0;
    var ready = !_blobbyTurnActive() && _blobbyRetryPayload() !== null;
    for (var i = 0; i < cards.length; i++) {
        var btn = cards[i].querySelector('[' + _BLOBBY_ERROR_ACTION_ATTR + ']');
        if (!btn) continue;
        var info = null;
        try { info = HolafChatError.describeError({ code: cards[i].getAttribute(_BLOBBY_ERROR_ATTR) }); }
        catch (e) { info = null; }
        btn.disabled = !(ready && info && info.retryable === true);
    }
    return cards.length;
}

/**
 * Rejoue le DERNIER message utilisateur : la carte d'erreur QUITTE le fil ET
 * l'historique (décision : une carte morte par échec accumulerait des lignes
 * inutiles — 50 messages de cap — et ne porte aucune information que la
 * nouvelle tentative ne redira pas), la bulle utilisateur est CONSERVÉE (aucun
 * doublon), et le tour repart par la voie d'envoi unique (`_blobbyChatSubmit`).
 * Renvoie false sans effet si un tour court ou si rien n'est rejouable.
 */
function _blobbyRetryLastTurn(container, btn) {
    // GARDE ABSOLUE : sans elle, le rejeu tomberait dans la branche « un tour
    // est actif ⇒ abandonner » de `_blobbyChatSubmit` — un clic sur Réessayer
    // couperait le tour en cours au lieu de le relancer.
    if (_blobbyTurnActive()) return false;
    var payload = _blobbyRetryPayload();
    if (!payload || !payload.text) return false;
    var card = (btn && btn.closest) ? btn.closest('[' + _BLOBBY_ERROR_ATTR + ']') : null;
    var bubble = (card && card.closest) ? card.closest('.blobby-msg') : null;
    if (bubble && bubble.parentNode) {
        bubble.parentNode.removeChild(bubble);
        Blobby._saveChatHistory();
    }
    var box = container || _blobbyChatMsgs();
    // Resynchronisation de la fenêtre déportée par un INSTANTANÉ (protocole
    // existant) : elle ne sait pas retirer une ligne, et un instantané remplace
    // tout le fil — donc les deux fenêtres repartent du même état.
    if (bubble) _blobbyMirrorSnapshot(box);
    return _blobbyChatSubmit(box, payload.text, undefined, { replay: true }) === 'sent';
}

/** Délégation de clic (une seule fois par conteneur) pour le bouton d'action. */
var _blobbyErrorRetryWired = (typeof WeakSet === 'function') ? new WeakSet() : null;

function _blobbyWireErrorRetry(container) {
    if (!container || !container.addEventListener) return false;
    if (_blobbyErrorRetryWired) {
        if (_blobbyErrorRetryWired.has(container)) return false;
        _blobbyErrorRetryWired.add(container);
    } else if (!container.dataset || container.dataset.blobbyErrorWired === '1') {
        return false;
    } else {
        container.dataset.blobbyErrorWired = '1';
    }
    container.addEventListener('click', function (ev) {
        var target = ev && ev.target;
        var btn = (target && target.closest) ? target.closest('[' + _BLOBBY_ERROR_ACTION_ATTR + ']') : null;
        if (!btn || !container.contains || !container.contains(btn)) return;
        if (ev.preventDefault) ev.preventDefault();
        _blobbyRetryLastTurn(container, btn);
    });
    return true;
}

/**
 * Ajoute une erreur au fil : CARTE si la brique la rend, sinon (brique absente
 * ou en échec) le message texte HISTORIQUE, à l'identique — un tour raté ne
 * doit jamais se transformer en exception d'affichage.
 * @param {Element} container zone de messages.
 * @param {*} err erreur `{code, message, data}` du tour.
 * @param {{role?: string, text?: string}} opts repli : rôle et texte d'origine.
 */
function _blobbyAddChatError(container, err, opts) {
    var o = opts || {};
    var text = (o.text === undefined || o.text === null) ? '' : String(o.text);
    var html = _blobbyErrorCardHtml(err);
    if (!html) return Blobby._addChatMessage(container, o.role || 'system', text);
    var el = Blobby._addChatMessage(container, 'system', text, { html: html });
    _blobbyWireErrorRetry(container || _blobbyChatMsgs());
    _blobbySyncErrorRetry(container);
    return el;
}

// Statuts HTTP qui signalent que la route de STREAMING est ABSENTE ou NON
// SUPPORTÉE par le backend EN COURS (process pas redémarré, ancienne version,
// service public GET-only, proxy…). On bascule alors SILENCIEUSEMENT sur la
// route JSON /api/keywords/llm-process, qui existe et fonctionne toujours.
//   404 Not Found         : route non déployée ;
//   405 Method Not Allowed : catch-all SPA GET-only qui intercepte le POST
//                            (symptôme réel « HTTP 405 » vu par l'utilisateur) ;
//   501 Not Implemented   : variante non supportée ;
//   502 Bad Gateway       : proxy / upstream indisponible.
var _BLOBBY_STREAM_FALLBACK_STATUS = { 404: 1, 405: 1, 501: 1, 502: 1 };

// Vrai si ce statut doit déclencher le repli vers la route JSON non streamée.
function _blobbyStreamUnavailable(status) {
    return _BLOBBY_STREAM_FALLBACK_STATUS[Number(status)] === 1;
}

// Chemin JSON non streamé correspondant à un chemin de streaming (.../stream).
function _blobbyJsonPathFor(path) {
    var p = String(path || '');
    return /\/stream\/?$/.test(p) ? p.replace(/\/stream\/?$/, '') : p;
}

// Repli ROBUSTE vers la route JSON : toute erreur de transport/statut est
// convertie en message CLAIR et lisible — jamais un « HTTP 405 » brut affiché.
async function _blobbyLlmJson(baseUrl, jsonPath, body) {
    var url = String(baseUrl).replace(/\/+$/, '') + jsonPath;
    try {
        var data = await remoteRequest(url, { method: 'POST', body: body });
        return data || {};
    } catch (e) {
        var srvMsg = (e && e.data && typeof e.data.error === 'string' && e.data.error)
            ? e.data.error
            : ((e && e.data && typeof e.data.detail === 'string' && e.data.detail) ? e.data.detail : null);
        if (srvMsg) throw _blobbyChatError('http_error', srvMsg, e.data);
        var status = e && e.status;
        if (status) throw _blobbyChatError('http_error', t('bl.llmUnavailable', { status: status }), (e && e.data) || null);
        throw _blobbyChatError('stream_network', t('bl.networkError') + ' ' + ((e && e.message) || e));
    }
}

// Lit une réponse JSON (repli quand le flux n'est pas disponible : backend
// non-stream, ou stub de test sans corps lisible). Lève pour un statut non-OK.
async function _blobbyParseJsonReply(res) {
    var data = null;
    try { data = await res.json(); }
    catch (e) {
        try { data = JSON.parse(await res.text()); } catch (e2) { data = null; }
    }
    if (res && res.ok === false) {
        // Jamais un « HTTP <code> » brut : corps serveur, sinon message clair.
        var msg = (data && (data.error || data.detail)) || t('bl.llmUnavailable', { status: (res.status || '?') });
        throw _blobbyChatError('http_error', msg, data);
    }
    return data || {};
}

// POST streaming vers le backend AI-Helper, piloté par un watchdog d'INACTIVITÉ
// (réarmé à chaque morceau). Aucun plafond de durée totale (timeout: 0).
//   opts.onDelta(text) : fragment de contenu ; appelé avec null en fin de tour
//     (retrait de l'affichage progressif).
//   opts.signal : signal d'ABANDON VOLONTAIRE du tour (bouton ⏹). Distinct du
//     watchdog d'inactivité : l'abandon lève une erreur code 'turn_aborted',
//     l'inactivité un 'stream_idle' — jamais confondus.
async function _blobbyLlmStream(baseUrl, path, body, opts) {
    opts = opts || {};
    var url = String(baseUrl).replace(/\/+$/, '') + path;
    var idleMs = _blobbyIdleTimeoutMs();
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    var timedOut = false;
    function arm() {
        disarm();
        timer = setTimeout(function () {
            timedOut = true;
            if (controller) { try { controller.abort(); } catch (e) {} }
        }, idleMs);
    }
    function disarm() { if (timer) { clearTimeout(timer); timer = null; } }

    // ── Abandon VOLONTAIRE (signal externe du tour) ─────────────────────
    // On relie le signal externe au controller INTERNE : l'annulation se
    // propage au fetch en cours ET au reader (comme le vrai fetch). Aucun
    // timer armé à ce stade ; le listener est retiré en sortie.
    var extSignal = opts.signal || null;
    var extAborted = false;
    function onExtAbort() {
        extAborted = true;
        disarm();
        if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
    }
    if (extSignal) {
        if (extSignal.aborted) throw _blobbyAbortError();
        try { extSignal.addEventListener('abort', onExtAbort, { once: true }); } catch (e) { /* ignore */ }
    }
    function detachExt() { try { if (extSignal) extSignal.removeEventListener('abort', onExtAbort); } catch (e) { /* ignore */ } }
    function abortCheck() { if (extAborted || (extSignal && extSignal.aborted)) throw _blobbyAbortError(); }

    // ── Requête (timeout: 0 → aucun plafond de durée totale côté brique) ──
    var res;
    try {
        arm();
        res = await remoteRequest(url, {
            method: 'POST',
            body: body,
            raw: true,
            timeout: 0,
            signal: controller ? controller.signal : undefined,
            headers: { 'Accept': 'application/x-ndjson' },
        });
        disarm();
    } catch (e) {
        disarm();
        detachExt();
        if (extAborted) throw _blobbyAbortError();
        if (timedOut) throw _blobbyChatError('stream_idle', t('bl.llmIdle', { seconds: Math.round(idleMs / 1000) }));
        throw e;
    }

    // ── Repli ROBUSTE : route de streaming absente/non supportée ──
    // 404/405/501/502 → bascule SILENCIEUSE sur la route JSON (qui fonctionne),
    // plutôt que d'échouer avec un « HTTP 405 ». Le 405 est le symptôme d'un
    // backend pas redémarré : le catch-all SPA (GET-only) intercepte le POST.
    if (res && res.ok === false && _blobbyStreamUnavailable(res.status)) {
        disarm();
        detachExt();
        abortCheck();
        return _blobbyLlmJson(baseUrl, _blobbyJsonPathFor(path), body);
    }

    // Corps non lisible OU réponse non-stream (erreur 400/401 JSON émise AVANT
    // le flux) → repli JSON classique.
    var ctype = '';
    try { ctype = String((res && res.headers && res.headers.get('content-type')) || '').toLowerCase(); }
    catch (e) { ctype = ''; }
    var looksStream = ctype.indexOf('ndjson') >= 0 || ctype.indexOf('event-stream') >= 0;
    if (!res || !res.body || typeof res.body.getReader !== 'function' || (ctype && !looksStream)) {
        disarm();
        detachExt();
        abortCheck();
        return _blobbyParseJsonReply(res);
    }

    var reader;
    try { reader = res.body.getReader(); }
    catch (e) { disarm(); detachExt(); abortCheck(); return _blobbyParseJsonReply(res); }

    // Décodeur UTF-8 EXPLICITE et INCRÉMENTAL : `{ stream: true }` recolle un
    // caractère multi-octets coupé entre deux morceaux (sans lui, « é » = 0xC3
    // 0xA9 à cheval sur deux chunks deviendrait U+FFFD) et `decode()` sans
    // argument vide le tampon en fin de flux (dernier caractère accentué).
    // Le charset côté serveur est « utf-8 » (route NDJSON) : décodage aligné.
    var decoder = (typeof TextDecoder !== 'undefined') ? new TextDecoder('utf-8') : null;
    var buffer = '';
    var donePayload = null;
    var serverError = null;

    // Traite UNE ligne NDJSON (une par événement : start/delta/keepalive/done).
    function handleNdjsonLine(rawLine) {
        var line = String(rawLine == null ? '' : rawLine).trim();
        if (!line) return;
        var evt;
        try { evt = JSON.parse(line); } catch (e) { return; }
        if (!evt || typeof evt !== 'object') return;
        if (evt.status === 'delta') {
            if (opts.onDelta && evt.text) { try { opts.onDelta(evt.text); } catch (e) {} }
        } else if (evt.status === 'done') {
            donePayload = evt;
        } else if (evt.status === 'error') {
            serverError = _blobbyChatError(evt.code || 'llm_error', evt.error || t('bl.llmIdle', { seconds: '?' }), evt);
        }
        // 'start' / 'keepalive' : simple activité — le watchdog est réarmé.
    }

    // Découpe le tampon en lignes complètes ; `final` traite aussi le reliquat
    // (dernière ligne sans '\n' finale).
    function drainNdjsonBuffer(final) {
        var lines = buffer.split('\n');
        buffer = final ? '' : lines.pop();
        for (var k = 0; k < lines.length; k++) handleNdjsonLine(lines[k]);
    }

    try {
        while (true) {
            arm();
            var chunk;
            try { chunk = await reader.read(); }
            catch (readErr) {
                disarm();
                if (extAborted) throw _blobbyAbortError();
                if (timedOut) throw _blobbyChatError('stream_idle', t('bl.llmIdle', { seconds: Math.round(idleMs / 1000) }));
                throw _blobbyChatError('stream_network', t('bl.networkError') + ' ' + ((readErr && readErr.message) || readErr));
            }
            disarm();
            if (chunk.done) break;
            buffer += decoder ? decoder.decode(chunk.value, { stream: true }) : String(chunk.value || '');
            drainNdjsonBuffer(false);
            if (serverError) break;
        }
        // Vidage FINAL du décodeur : un caractère accentué dont les octets
        // étaient tous arrivés mais incomplets ne doit pas être perdu.
        if (decoder && !serverError) {
            try { buffer += decoder.decode(); } catch (e) { /* ignore */ }
        }
        drainNdjsonBuffer(true);
    } finally {
        disarm();
        detachExt();
        // Annulation PROPRE : libère le lecteur sans jamais produire de rejet
        // non capturé (cancel() sur un flux déjà en erreur rejette sa promesse).
        try {
            if (reader && reader.cancel) {
                var cancelP = reader.cancel();
                if (cancelP && typeof cancelP.catch === 'function') cancelP.catch(function () {});
            }
        } catch (e) { /* ignore */ }
        if (controller) { try { controller.abort(); } catch (e) {} }
        if (opts.onDelta) { try { opts.onDelta(null); } catch (e) {} }
    }
    abortCheck();
    if (serverError) throw serverError;
    if (!donePayload) throw _blobbyChatError('stream_network', t('bl.networkError'));
    return donePayload;
}

// Affichage progressif : bulle temporaire remplie au fil des deltas, retirée
// en fin de tour (la réponse finale est rendue par _addChatMessage). Aucune
// entrée d'historique n'est écrite pour cette bulle (pas de pollution).
// Intervalle MINIMAL entre deux rendus de la bulle de flux. La cadence n'est
// plus une protection contre un re-parse quadratique (le parseur est
// INCRÉMENTAL : un bloc émis n'est jamais ré-analysé) mais une simple borne
// d'écriture DOM / de publication vers la fenêtre déportée. 120 ms = ~8
// rendus/s, largement au-dessus de la perception ; le rendu FINAL (message
// définitif, hors bulle) reste fait une seule fois, complet.
var BL_STREAM_RENDER_MIN_MS = 120;

// Borne de sécurité du rendu du RÉSIDU (cf. `html()` ci-dessous). Le résidu
// est normalement de la taille du SEUL bloc en cours (quelques lignes) ; une
// liste ou un bloc de code non refermé peut toutefois le faire grossir jusqu'à
// la taille du message entier. Au-delà de ce seuil on renonce au rendu
// markdown du résidu (retour au texte brut, O(n) garanti) : le coût d'un
// rendu markdown du résidu étant proportionnel à sa longueur et re-payé à
// chaque tic de `BL_STREAM_RENDER_MIN_MS`, un résidu pathologique de plusieurs
// centaines de Ko ferait sinon du O(tail²) sur la durée du flux. 20 000
// caractères ≈ un écran de code très dense : bien au-delà de la taille d'un
// bloc ordinaire, bien en deçà du seuil de gêne perceptible.
var BL_STREAM_TAIL_MARKDOWN_MAX_CHARS = 20000;

// Rendu de flux INCRÉMENTAL (brique holaf `HolafChatMarkdown`) :
//   * `push(delta)` ne renvoie QUE les blocs nouveaux et COMPLETS → ils sont
//     accumulés et rendus UNE fois (jamais de re-parse, aucun doublon) ;
//   * ce qui n'est pas encore résolu (bloc ouvert) reste dans `tail`. Il est
//     rendu « COMME S'IL ÉTAIT FINAL » (`toHtml(tail)`), pas en texte brut :
//     une liste, un bloc de code ou un paragraphe déjà lisible apparaît donc
//     FORMATÉ pendant le flux, et non en texte plat jusqu'à la fin du bloc.
//     Seul le résidu est re-parsé à chaque tic (tail borné au bloc en cours) :
//     les blocs stables, eux, restent rendus une seule fois — c'est le gain
//     du parseur incrémental, et c'est strictement mieux que l'ancien rendu
//     qui re-parsait le message ENTIER à chaque tic ;
//   * au-delà de `BL_STREAM_TAIL_MARKDOWN_MAX_CHARS`, garde-fou : retour au
//     texte brut (`renderTail`) pour ne jamais payer un rendu quadratique ;
//   * `flush()` en fin de flux résout le résidu : le HTML final est alors
//     EXACTEMENT `toHtml(texteComplet)`, donc identique au message définitif ;
//   * l'ENTRÉE du parseur est bornée comme la SORTIE : les deltas sont tamponnés
//     (`buf`) et poussés par `drain()`, donc au plus une fois par
//     `BL_STREAM_RENDER_MIN_MS` — plus une dernière poussée en fin de flux.
//     Sans ce tampon, `push()` (qui re-scanne tout le résidu : O(tail)) coûtait
//     O(tail) PAR DELTA alors que le rendu était déjà borné.
function _blobbyMakeStreamRenderer(container) {
    var el = null;
    var lastPaint = 0;
    var pending = null;
    var parser = null;      // parseur incrémental (un par flux)
    var blocks = [];        // blocs stables, dans l'ordre d'arrivée
    var rendered = 0;       // blocs déjà inclus dans `stableHtml`
    var stableHtml = '';    // HTML des blocs stables (chaque bloc rendu 1 fois)
    var tail = '';          // résidu encore incomplet (bloc ouvert)
    var buf = '';           // deltas reçus, PAS encore poussés dans le parseur

    // Désarme le rendu différé. Appelée avant TOUTE peinture et à la fin de
    // flux : un timer survivant peindrait une bulle déjà retirée (bulle fantôme
    // dans le miroir) et garderait le renderer en vie après le tour.
    function clearPending() {
        if (pending) { clearTimeout(pending); pending = null; }
    }

    // Ajoute des blocs SANS jamais réémettre les précédents.
    function addBlocks(list) {
        if (!list || !list.length) return;
        for (var i = 0; i < list.length; i++) blocks.push(list[i]);
    }

    // Pousse dans le parseur TOUT ce qui est tamponné, en UN SEUL appel. Seuls
    // appelants : `paint()` (donc au plus un lot par tic de cadence) et la fin
    // de flux. Concaténer les deltas ne change RIEN au résultat (le parseur
    // recolle un « \r\n » coupé entre deux deltas ; son offset est monotone,
    // donc les blocs émis sont les mêmes, dans le même ordre) : seule la
    // FRÉQUENCE du re-scan du résidu change (O(tail) par lot au lieu de
    // O(tail) par delta).
    function drain() {
        if (!parser || buf === '') return;
        var piece = buf;
        buf = '';
        var step = parser.push(piece);
        if (step) {
            addBlocks(step.blocks);
            tail = (typeof step.tail === 'string') ? step.tail : '';
        }
    }

    // HTML du résidu : rendu markdown « comme si le tail était final » (une
    // liste partielle s'affiche donc DÉJÀ comme une liste), avec repli sur le
    // texte brut au-delà du seuil de sécurité — cf.
    // `BL_STREAM_TAIL_MARKDOWN_MAX_CHARS`. Un échec du rendu ne doit jamais
    // casser le flux : on retombe alors sur le texte brut, qui ne peut pas
    // échouer.
    function tailHtml() {
        if (tail === '') return '';
        if (tail.length > BL_STREAM_TAIL_MARKDOWN_MAX_CHARS) {
            return HolafChatMarkdown.renderTail(tail);
        }
        try {
            return HolafChatMarkdown.toHtml(tail);
        } catch (e) {
            return HolafChatMarkdown.renderTail(tail);
        }
    }

    // HTML affiché = blocs stables accumulés + résidu. Le rendu des blocs est
    // incrémental (seuls les NOUVEAUX blocs sont rendus) ; `renderBlocks` étant
    // une concaténation pure, le résultat est identique à un rendu complet de
    // `blocks`. Seul `tail` est re-rendu à chaque appel, et il est borné au
    // bloc en cours — d'où le garde-fou de taille ci-dessus.
    function html() {
        if (rendered < blocks.length) {
            stableHtml += HolafChatMarkdown.renderBlocks(blocks.slice(rendered));
            rendered = blocks.length;
        }
        return stableHtml + tailHtml();
    }

    function paint() {
        clearPending();
        if (!el) { buf = ''; return; }
        lastPaint = (typeof Date !== 'undefined' && Date.now) ? Date.now() : 0;
        drain();
        el.innerHTML = html();
        // Signale une CROISSANCE : la brique ne ramène le fil en bas que si
        // l'utilisateur y était collé (aucun déplacement de force s'il remonte).
        _blobbyScrollFollow(container);
        // Fenêtre déportée : MÊME bulle, publiée au rythme déjà borné ci-dessus
        // (aucun rendu ni envoi par jeton — cf. BL_STREAM_RENDER_MIN_MS).
        _blobbyMirrorPublishStream(el.outerHTML);
    }

    // Fin de flux / abandon : purge le timer, remet le rendu à zéro (aucun état
    // résiduel d'un tour d'outil au suivant) et retire la bulle des deux fenêtres.
    function teardown() {
        clearPending();
        parser = null; blocks = []; rendered = 0; stableHtml = ''; tail = ''; buf = '';
        if (el && el.parentNode) el.parentNode.removeChild(el);
        el = null; lastPaint = 0;
        _blobbyMirrorPublishStream(''); // retire la bulle de flux des deux fenêtres
    }

    return function (piece) {
        if (piece === null) {
            // Fin de flux (normale ou ABANDON) : on ne PEINT PLUS le message
            // complet avant `teardown()`. Le message définitif est rendu UNE
            // fois par `_addChatMessage` : peindre ici produisait un rendu
            // complet jeté aussitôt et faisait apparaître puis disparaître une
            // bulle fantôme dans la fenêtre miroir. Le tampon restant est
            // quand même poussé et le résidu résolu (aucun jeton perdu, état du
            // parseur exact) — mais rien n'est peint.
            // Aperçu partiel en cas d'ABANDON : NON conservé (choix explicite).
            // La bulle de flux est TEMPORAIRE par contrat (jamais écrite dans
            // l'historique) et l'abandon affiche son propre message
            // (`_blobbyInterruptedText`) ; si un aperçu partiel devait un jour
            // être gardé, c'est ICI et seulement ici qu'il faudrait peindre
            // (après `drain()` et `flush()`).
            drain();
            if (parser) parser.flush();
            teardown();
            return;
        }
        if (!el) {
            el = document.createElement('div');
            el.className = 'blobby-msg blobby-msg-streaming';
            el.dataset.role = 'blobby';
            el.dataset.streaming = '1';
            Object.assign(el.style, {
                padding: '6px 10px', borderRadius: '8px', fontSize: '12px',
                lineHeight: '1.4', maxWidth: '85%', wordBreak: 'break-word',
                whiteSpace: 'normal', background: '#2a2a2e', color: '#e2e8f0',
                alignSelf: 'flex-start', border: '1px solid #444',
            });
            container.appendChild(el);
        }
        if (!parser) parser = HolafChatMarkdown.createBlockParser();
        // I1 — TAMPON : le delta est seulement ACCUMULÉ. Le parseur ne le verra
        // qu'à la prochaine peinture (`drain()`), donc au plus une fois par
        // `BL_STREAM_RENDER_MIN_MS` : `push()` re-scanne tout le résidu
        // (O(tail)), et un push par delta coûtait O(tail) PAR DELTA — mesuré
        // 876 ms cumulés sur un bloc jamais refermé de 39 Ko (3900 deltas de
        // 10 c), contre 77 ms avec un lot de 12 et 37 ms avec un lot de 24. Le
        // rendu, lui, était déjà borné : l'entrée l'est maintenant aussi.
        buf += (piece === undefined ? '' : String(piece));
        var now = (typeof Date !== 'undefined' && Date.now) ? Date.now() : 0;
        var wait = BL_STREAM_RENDER_MIN_MS - (now - lastPaint);
        if (wait <= 0) {
            paint();          // premier jeton (lastPaint = 0) et cadence normale
            return;
        }
        // Jetons trop rapprochés : UN SEUL rendu différé, coalescé (jamais une
        // file de timers) — le dernier état accumulé est toujours rendu.
        if (pending) return;
        pending = setTimeout(function () { pending = null; paint(); }, wait);
    };
}

// ── Contrôle du TOUR de chat : indicateur d'activité + abandon ───────────
// Un « tour » = UN envoi utilisateur : attente du 1ᵉʳ morceau, streaming,
// exécution d'outil(s), tours d'outils successifs. Tant qu'un tour est actif :
//   - l'indicateur d'activité animé est VISIBLE (jamais un résidu après la fin) ;
//   - le bouton d'envoi devient ⏹ Stop et permet d'ABANDONNER le tour.
// Un seul tour à la fois (état GLOBAL au module).
//
// Le CYCLE DE VIE du tour est tenu par la brique holaf `HolafChatTurn`
// (machine à états idle → streaming → stalled/retrying → aborted/error/
// settled, avec son AbortController). Ce qui RESTE ici, et POURQUOI :
//   * `_blobbyTurn` = l'HÔTE du tour : conteneur d'affichage + `toolActive`
//     (la brique ne connaît ni le DOM, ni les messages, ni les outils) ;
//   * le WATCHDOG D'INACTIVITÉ vit dans `_blobbyLlmStream`, PAS dans la brique
//     (d'où `autoAbortOnIdle: false`). NE PAS le rapatrier dans la brique :
//     (1) c'est LUI qui distingue un ABANDON utilisateur (`turn_aborted`) d'un
//         SILENCE (`stream_idle`) et qui porte le message `bl.llmIdle` —
//         l'inverser confondrait les deux causes à l'écran ;
//     (2) il est réarmé par CHAQUE octet reçu (keepalives compris) alors que
//         la brique ne voit que les deltas de CONTENU : elle signalerait un
//         faux « stalled » sur un flux keepalivé sans jeton ;
//     (3) son câblage `arm()` / `reader.read()` / `disarm()` est un contrat de
//         non-régression figé (js/test_blobby_chat_idle_timeout.mjs).
//     La brique garde son watchdog pour l'AFFICHAGE seul (`stalled`), jamais
//     pour couper un flux.
var _blobbyTurn = null;          // HÔTE : { container, toolActive, outcome, error }
var _blobbyTurnHandle = null;    // brique du tour courant (recréée à CHAQUE tour)
var _blobbyComposer = null;      // zone de saisie (brique HolafChatComposer) de la modale ouverte :
                                 // elle porte le bouton d'envoi (➤/⏹), piloté par _blobbySyncSendBtn

// États de la brique où le tour est TERMINÉ (tout le reste = tour vivant).
var _BLOBBY_TURN_ENDED_STATES = { idle: 1, settled: 1, error: 1 };

// État courant de la brique ('idle' hors tour).
function _blobbyTurnState() {
    return _blobbyTurnHandle ? _blobbyTurnHandle.getState().state : 'idle';
}

function _blobbyTurnActive() {
    return !!(_blobbyTurn && _blobbyTurnHandle && !_BLOBBY_TURN_ENDED_STATES[_blobbyTurnState()]);
}

// Erreur d'abandon : CODE dédié, jamais confondu avec stream_idle ou http_error.
function _blobbyAbortError() {
    return _blobbyChatError('turn_aborted', t('bl.interrupted'));
}

// Vrai si le tour courant a été abandonné : garde AVANT chaque étape (aucun
// tour d'outil suivant n'est lancé après un abandon). DEUX clauses : l'état
// `aborted` de la brique ET le signal — un tour dont le signal est avorté l'est
// même si l'état a déjà bougé (ex. `stalled` avant l'abandon).
function _blobbyTurnAborted() {
    if (!_blobbyTurn || !_blobbyTurnHandle) return false;
    if (_blobbyTurnState() === 'aborted') return true;
    var signal = _blobbyTurnHandle.getSignal();
    return !!(signal && signal.aborted === true);
}

// Signal d'abandon passé au streaming et à la boucle d'outils (undefined hors tour).
function _blobbyTurnSignal() {
    if (!_blobbyTurnActive()) return undefined;
    return _blobbyTurnHandle.getSignal();
}

// Message d'interruption, distinct du message d'inactivité (bl.llmIdle). Si un
// outil était en vol AU MOMENT de l'abandon, on prévient qu'il peut finir seul
// (`abortedDuringTool` est mémorisé par la brique sur `abort({ duringTool })`).
function _blobbyInterruptedText() {
    var duringTool = false;
    if (_blobbyTurnHandle) {
        try { duringTool = !!_blobbyTurnHandle.getState().abortedDuringTool; } catch (e) { duringTool = false; }
    }
    var note = duringTool ? (' ' + t('bl.interruptedNote')) : '';
    return t('bl.interrupted') + note;
}

// Barre d'activité : HORS zone de défilement (le texte streame PENDANT que
// l'indicateur reste visible). Créée dans la modale ; pour un conteneur nu
// (tests, appels directs), un élément de repli est fabriqué à la volée.
//
// La STRUCTURE (points animés + libellé live) vient de la brique
// `HolafChatStatusLine.createStatusLine` ; les CLASSES restent celles du pack
// (`blobby-activity-*`) et la feuille CSS historique n'est pas remplacée : la
// brique n'injecte rien ici (`injectStyles: false` et classes fournies).
var _BL_STATUSLINE_CLASSES = {
    root: 'blobby-chat-activity',
    dots: 'blobby-activity-dots',
    label: 'blobby-activity-label',
    counter: 'blobby-activity-counter',
};

function _blobbyActivityEl(container, create) {
    var scope = (container && container.parentNode) ? container.parentNode : document;
    var el = scope.querySelector ? scope.querySelector('.blobby-chat-activity') : null;
    if (!el && document.querySelector) el = document.querySelector('.blobby-chat-activity');
    if (!el && create) {
        // Pas de slot compteur ici : le compteur du panneau est ajouté comme
        // TROISIÈME enfant direct (contrat DOM du test d'activité conservé).
        var bar = HolafChatStatusLine.createStatusLine({
            classNames: _BL_STATUSLINE_CLASSES,
            withCounter: false,
        });
        el = bar.el;
        el.className = 'blobby-chat-activity';
        if (container && container.parentNode) container.parentNode.insertBefore(el, container.nextSibling);
        else (document.body || document.documentElement).appendChild(el);
    }
    return el;
}

// Affiche (text != null) ou masque (text == null) l'indicateur d'activité.
// Masquage TOUJOURS effectué en fin de tour — aucun indicateur fantôme.
//
// DÉDOUBLONNAGE PAR TEXTE (indispensable) : `_blobbyDeltaSink` alimente la
// brique à CHAQUE delta et son onChange repasse ici à chaque jeton. Or
// `labels.thinking` et `labels.generating` résolvent le MÊME libellé : sans ce
// filtre on réécrivait la même chaîne (textContent + classList + style) et on
// republiait la fenêtre déportée (cloneNode + outerHTML + postMessage) pour
// chaque jeton du flux. On ne rend QUE si la valeur change ; un état identique
// sort AVANT toute écriture DOM et avant `_blobbyMirrorPublishState`.
// Le filtre est bien par TEXTE (jamais par événement) : après un libellé
// PARAMÉTRÉ posé par l'hôte (`bl.toolRunning{name}`), la transition suivante
// porte un autre texte et réécrit donc le libellé comme avant.
function _blobbySetActivity(container, text) {
    var el = _blobbyActivityEl(container, text != null);
    if (!el) return;
    // La barre RESTE affichée au repos : elle porte le compteur de tokens à
    // droite. Seuls les points + libellé d'activité se masquent (cf. CSS .on) ;
    // le compteur, lui, reste lisible (visuellement ET a11y).
    el.style.display = 'flex';
    // Texte + `aria-hidden` + classe `.on` sont appliqués par la brique, qui
    // DÉDOUBLONNE par texte et rend `false` quand rien ne change : dans ce cas
    // on sort AVANT toute republication de la fenêtre déportée. Le masquage
    // d'un libellé vide (`text == null`) est aussi son affaire.
    var changed = HolafChatStatusLine.applyStatusLine(el, text, {
        classNames: { label: 'blobby-activity-label' },
    });
    if (!changed) return;
    // Fenêtre déportée (no-op si fermée) : même barre, même libellé.
    _blobbyMirrorPublishState();
}

// Synchronise le bouton d'envoi : ➤ quand rien ne tourne, ⏹ Stop pendant un tour.
// L'état DÉJÀ RENDU est mémorisé sur le bouton (`dataset.turnState`) : appelé à
// chaque delta par l'onChange du tour, il ne réécrit plus le bouton ni ne
// republie la fenêtre déportée tant que ➤/⏹ n'a pas changé (même famille de
// régression de coût que le dédoublonnage de `_blobbySetActivity`).
/**
 * Libellés de la zone de saisie — SOURCE UNIQUE. `setLabels` REMPLACE l'objet
 * complet : les libellés du tray de pièces jointes doivent donc être reposés
 * à chaque rafraîchissement, sinon ils retombent en anglais (défauts de la
 * brique, qui ne porte aucune clé i18n).
 */
function _blobbyComposerLabels() {
    return {
        sendTitle: t('bl.sendTitle'),
        stopTitle: t('bl.stopTitle'),
        sendGlyph: '➤',
        stopGlyph: t('bl.stop'),
        attach: t('bl.attach.label'),
        remove: t('bl.attach.remove'),
        uploading: t('bl.attach.uploading'),
        uploadFailed: t('bl.attach.failed'),
        tooManyFiles: t('bl.attach.tooMany'),
        fileTooLarge: t('bl.attach.tooLarge'),
    };
}

function _blobbySyncSendBtn() {
    var composer = _blobbyComposer;
    if (!composer) return;
    var active = _blobbyTurnActive();
    var btn = composer.button;
    var current = (btn && btn.dataset) ? btn.dataset.turnState : null;
    var rendered = active ? 'on' : 'off';
    // Glyphe + infobulle + gravité viennent de la brique (➤ au repos, ⏹ Stop
    // pendant un tour) ; les libellés traduits sont injectés ici (la brique ne
    // porte aucune clé i18n). Les libellés sont reposés à CHAQUE transition :
    // la modale survit à un changement de langue de session.
    composer.setLabels(_blobbyComposerLabels());
    composer.setBusy(active);
    if (btn && btn.dataset) btn.dataset.turnState = rendered;
    if (current === rendered) return;
    // « Réessayer » suit le TOUR : inactif tant qu'il tourne (un clic serait un
    // abandon déguisé) et recalculé à chaque transition — jamais à chaque jeton.
    _blobbySyncErrorRetry(null);
    // Le bouton de la fenêtre déportée suit le MÊME état (➤ / ⏹), libellés
    // traduits ici (la popup ne traduit rien).
    _blobbyMirrorPublishState();
}

// Résout un libellé de la brique : une FONCTION est appelée ICI (au moment de
// la transition) — la langue courante est donc respectée en session. Attention :
// la brique 0.1.0 ne résout QUE `labels.retry` ; pour `thinking`, `generating`,
// `aborting` et `stalled` elle rend la fonction TELLE QUELLE dans
// `activityLabel`. C'est donc à l'hôte de l'évaluer (et de ne jamais laisser
// `String(function…)` atterrir dans la barre d'activité).
// Un libellé résolu VIDE vaut `null` (barre masquée) : sinon `classList.on`
// s'allumerait avec un libellé vide — points animés sans aucun texte.
function _blobbyLabelText(value) {
    if (typeof value !== 'function') {
        if (value === undefined || value === null) return null;
        return (String(value) === '') ? null : value;
    }
    try {
        var text = value();
        if (text === undefined || text === null) return null;
        return (String(text) === '') ? null : text;
    } catch (e) {
        return null;
    }
}

// Applique une transition de la brique au panneau : libellé d'activité + bouton.
// Seul `activityLabel` est rendu — c'est ce qu'une TRANSITION pose. Les
// libellés PARAMÉTRÉS posés directement par l'hôte (`bl.analyzing{turn}`,
// `bl.executing{count}`, `bl.toolRunning{name}`) ne passent jamais par ici :
// ils restent des appels directs à `_blobbySetActivity` (la brique ne connaît
// ni les tours d'outils ni les compteurs) et ne sont donc pas écrasés.
// `null` (done/fail) EFFACE le libellé : c'est la garantie anti-fantôme.
//
// SEULE EXCEPTION : l'événement `stalled`. Le watchdog de la brique ne voit
// que les deltas de CONTENU, alors que le flux réel est réarmé par CHAQUE octet
// (keepalives du backend, ~1 toutes les 5 s) : afficher son libellé d'inactivité
// annoncerait « le modèle ne renvoie plus rien » pendant qu'il répond — et son
// watchdog ne voit pas les keepalives, donc son seuil ne mesure PAS la même
// chose que celui de `_blobbyLlmStream`. L'autorité d'inactivité reste
// `_blobbyLlmStream` : c'est lui qui coupe et qui affiche son message
// `bl.llmIdle` avec le seuil RÉEL. La barre garde donc la phase en cours ;
// `labels.stalled` reste câblé sur le seuil RÉGLÉ (contrat de la brique,
// jamais rendu ici).
function _blobbyTurnOnChange(turn, snapshot, prev, event) {
    if (!turn || turn !== _blobbyTurn) return; // handle périmé : aucun effet
    if (event !== 'stalled') {
        _blobbySetActivity(turn.container, _blobbyLabelText(snapshot.activityLabel));
    }
    _blobbySyncSendBtn();
}

// Mémorise l'ÉCHEC du tour côté hôte : la clôture appellera `fail({code, message})`.
function _blobbyTurnMarkError(e) {
    if (!_blobbyTurn) return;
    _blobbyTurn.outcome = 'error';
    _blobbyTurn.error = {
        code: (e && e.code) || 'turn_error',
        message: _blobbyErrText(e) || (e && e.message) || '',
    };
}

// Mémorise une INTERRUPTION volontaire : la clôture appellera `done()` (un
// abandon n'est pas une erreur et ne doit pas laisser de libellé « Abandon… »).
function _blobbyTurnMarkAborted() {
    if (!_blobbyTurn) return;
    _blobbyTurn.outcome = 'aborted';
}

// Ouvre un tour : la brique passe en `streaming` (AbortController neuf,
// watchdog de la brique armé) et son onChange arme l'indicateur + le bouton ⏹.
function _blobbyTurnBegin(container) {
    // Un tour résiduel (jamais terminé proprement) est nettoyé d'abord : aucun
    // indicateur, timer ni controller fantôme ne survit d'un envoi à l'autre.
    if (_blobbyTurn) _blobbyTurnEnd();
    var turn = {
        container: container || null,
        toolActive: false,   // vrai TANT QU'un outil tourne (message d'abandon adapté)
        outcome: 'ok',       // 'ok' | 'aborted' | 'error' → choisit done() ou fail()
        error: null,         // { code, message } quand outcome === 'error'
    };
    // Handle RECRÉÉ À CHAQUE TOUR : `idleMs` est lu ICI, donc un changement de
    // `window.AIH_BLOBBY_IDLE_TIMEOUT_MS` (réglage utilisateur, scénario de
    // test) est pris en compte au tour suivant, jamais figé à l'import.
    var handle = HolafChatTurn.createTurn({
        idleMs: _blobbyIdleTimeoutMs(),
        autoAbortOnIdle: false, // P1 — cf. en-tête du bloc : le watchdog reste dans _blobbyLlmStream
        // Libellés = FONCTIONS évaluées À LA TRANSITION (jamais une chaîne
        // capturée à l'import : la langue courante est respectée en session).
        labels: {
            thinking: function () { return t('bl.thinking'); },
            // Même texte que `thinking` : le tour passe de l'attente au flux sans
            // clignotement, et AUCUNE clé i18n nouvelle n'est nécessaire.
            generating: function () { return t('bl.thinking'); },
            aborting: function () { return t('bl.aborting'); },
            // Jamais rendu par l'hôte (l'événement `stalled` est filtré, cf.
            // `_blobbyTurnOnChange`) : le seuil affiché suit quand même le
            // RÉGLAGE (`AIH_BLOBBY_IDLE_TIMEOUT_MS`), pas la constante par défaut.
            stalled: function () { return t('bl.llmIdle', { seconds: Math.round(_blobbyIdleTimeoutMs() / 1000) }); },
            // `retry` reste au défaut ANGLAIS de la brique : l'hôte n'appelle
            // jamais `retryStart()` (aucune reprise automatique côté panneau),
            // c'est donc un contrat câblé mais NON COUVERT par les tests — le
            // traduire ici donnerait une fausse impression de couverture.
        },
        onChange: function (snapshot, prev, event) { _blobbyTurnOnChange(turn, snapshot, prev, event); },
    });
    _blobbyTurn = turn;
    _blobbyTurnHandle = handle;
    // begin() → état `streaming` : l'onChange pose le libellé « réflexion » et
    // met le bouton en ⏹ Stop (aucun appel direct nécessaire ici).
    handle.begin();
    return turn;
}

// Ferme le tour : clôt la brique (done/fail) PUIS masque TOUJOURS l'indicateur
// et restaure le bouton d'envoi. Aucun argument : le verdict est porté par
// l'hôte (`outcome`), calculé pendant le tour.
function _blobbyTurnEnd() {
    var turn = _blobbyTurn;
    if (!turn) return turn;
    var handle = _blobbyTurnHandle;
    // Verdict AVANT de lâcher le handle (les lecteurs d'état en dépendent).
    // Une interruption est un succès de clôture : `done()`, jamais `fail()`.
    var outcome = turn.outcome === 'error'
        ? 'error'
        : ((turn.outcome === 'aborted' || _blobbyTurnAborted()) ? 'aborted' : 'ok');
    // L'hôte lâche la main AVANT de clore : l'onChange de clôture ne doit plus
    // toucher au panneau (le nettoyage est fait explicitement ci-dessous, y
    // compris si la brique refuse la transition).
    _blobbyTurn = null;
    _blobbyTurnHandle = null;
    if (handle) {
        if (outcome === 'error') {
            handle.fail({
                code: (turn.error && turn.error.code) || 'turn_error',
                message: (turn.error && turn.error.message) || '',
            });
        } else {
            handle.done();
        }
        // Purge watchdog + controller SANS notification : plus aucun timer
        // orphelin ni delta tardif ne peut rouvrir le tour.
        handle.dispose();
    }
    _blobbySetActivity(turn.container, null);
    _blobbySyncSendBtn();
    return turn;
}

// Abandon VOLONTAIRE du tour en cours (bouton ⏹), distinct d'un watchdog
// d'inactivité. Renvoie false si aucun tour actif (double-clic, clic APRÈS la
// fin → inoffensif : jamais de ré-abandon ni d'erreur).
function _blobbyAbortTurn() {
    if (!_blobbyTurnActive()) return false;
    // `duringTool` est calculé ICI : la brique ne connaît pas les outils. Il est
    // mémorisé dans l'état du tour et choisit le message d'interruption.
    var duringTool = !!(_blobbyTurn && _blobbyTurn.toolActive);
    // Le libellé « abandon en cours » (labels.aborting) est posé par la brique,
    // qui avorte AUSSI son AbortController (le flux et la boucle s'arrêtent).
    var aborted = _blobbyTurnHandle ? _blobbyTurnHandle.abort({ duringTool: duringTool }) : false;
    return aborted === true;
}

// Enveloppe UNIQUE d'affichage du flux : pousse le morceau à la brique
// (réarmement de son watchdog + phase « génération ») PUIS au renderer du
// panneau. `onDelta(null)` = FIN DE FLUX : jamais poussé (la brique ne connaît
// que des morceaux de texte et ne doit pas rouvrir un tour clos).
//
// GARDE D'IDENTITÉ : le handle est CAPTURÉ à la création du sink, et un delta
// n'alimente la brique que si ce handle est TOUJOURS celui du tour courant — un
// delta tardif du tour N (flux relâché après coup) ne peut donc pas réarmer
// ni faire avancer le tour N+1. Un morceau vide est ignoré : rien à pousser,
// aucun commit de rendu pour rien.
function _blobbyDeltaSink(renderStream) {
    var handle = _blobbyTurnHandle;
    return function (piece) {
        if (typeof piece === 'string' && piece !== '' && handle && handle === _blobbyTurnHandle) {
            handle.feed(piece);
        }
        return renderStream(piece);
    };
}

// ── Barre de contexte : estimation locale + rendu honnête ────────────────
// Estimation du fil côté navigateur (~4 caractères/token). Indicative : elle
// n'a de sens QUE comparée à une vraie fenêtre de contexte ; si celle-ci est
// inconnue, la barre affiche « ? max » — jamais de repli chiffré inventé.
// La COLLECTE du texte reste ici (nœuds `.blobby-msg` du fil) ; le CALCUL est
// celui de la brique holaf (`HolafChatTurn.estimateTokens`, ~4 c/token), pour
// que panneau, popup et les autres chats comptent de la même façon.
function _blobbyEstimateTokens(container) {
    if (!container) return 0;
    var parts = [];
    container.querySelectorAll('.blobby-msg').forEach(function(el) {
        parts.push(el.textContent || '');
    });
    // Concaténation SANS séparateur : la somme des longueurs est identique au
    // comptage historique (aucun décalage de valeur dans la barre).
    return HolafChatTurn.estimateTokens(parts.join(''));
}

// Met à jour la barre à partir de dataset.maxCtx / dataset.ctxSource (valeur et
// source réelles, alimentées par GET /api/presets ou llm-process).
function _blobbyUpdateContextBar(container, ctxBar) {
    if (!ctxBar) return;
    var info = formatContextBar(
        _blobbyEstimateTokens(container),
        ctxBar.dataset.maxCtx,
        ctxBar.dataset.ctxSource
    );
    applyContextBar(ctxBar, info, t);
}

async function _blobbySearchMemories(query, limit) {
    limit = limit || 5;
    var url = _blobbyGetBackendUrl() + '/api/blobby/memory/search?q=' + encodeURIComponent(query) + '&limit=' + limit;
    try {
        // Timeout historique 3000 ms → opts.timeout de la brique (même valeur).
        var data = await remoteGet(url, { timeout: 3000 });
        _blobbyBackendAvailable = true;
        return data.results || [];
    } catch(e) {
        _blobbyBackendAvailable = false;
        return _blobbyLocalSearch(query, limit);
    }
}

function _blobbyLocalSearch(query, limit) {
    // Fallback : recherche par mots-clés dans localStorage
    var q = query.toLowerCase();
    var words = q.split(/\s+/).filter(function(w) { return w.length > 2; });
    var scored = _blobbyLocalMemories.map(function(m) {
        var content = (m.content || '').toLowerCase();
        var score = 0;
        words.forEach(function(w) { if (content.indexOf(w) >= 0) score += 1; });
        return { id: m.id || 0, type: m.type || 'episode', content: m.content, importance: m.importance || 3, created_at: m.created_at || '', score: score };
    });
    scored.sort(function(a, b) { return b.score - a.score; });
    return scored.slice(0, limit).filter(function(s) { return s.score > 0; });
}

async function _blobbySaveMemory(content, memType, importance) {
    memType = memType || 'episode';
    importance = importance || 3;
    // Local backup
    _blobbyLocalMemories.push({ content: content, type: memType, importance: importance, created_at: new Date().toISOString() });
    if (_blobbyLocalMemories.length > 50) _blobbyLocalMemories = _blobbyLocalMemories.slice(-50);
    try { localStorage.setItem('blobbyLocalMemories', JSON.stringify(_blobbyLocalMemories)); } catch {}
    // Backend save (fire-and-forget)
    if (!_blobbyBackendAvailable) return;
    var url = _blobbyGetBackendUrl() + '/api/blobby/memory';
    try {
        await remotePost(url, { content: content, type: memType, importance: importance });
    } catch(e) { /* silent fail */ }
}

async function _blobbyForgetAll() {
    // Local
    _blobbyLocalMemories = [];
    try { localStorage.removeItem('blobbyLocalMemories'); } catch {}
    // Backend
    var url = _blobbyGetBackendUrl() + '/api/blobby/memory/forget';
    try { await remotePost(url, {}); } catch {}
}

// ── Confirmation DESTRUCTIVE avant effacement de l'historique de chat ──
// Réutilise le système de fenêtres UNIFIÉ du pack (AIH.Dialog via AIH.confirm),
// JAMAIS window.confirm : bouton « Supprimer » en ROUGE (danger) mis en évidence,
// « Annuler » par défaut. Échap / clic sur le fond / « Annuler » → false :
// AUCUNE suppression n'est déclenchée (ni locale, ni distante). Fail-closed :
// sans UI de confirmation disponible, on n'efface PAS (Promise.resolve(false)).
function _blobbyConfirmClearChat() {
    var I = window.AIH && window.AIH.I18n;
    var tr = function (key, fallback) {
        var v = (I && typeof I.t === 'function') ? I.t(key) : '';
        return (v && v !== key) ? v : fallback;
    };
    var title = tr("bl.clearTitle", "Clear conversation");
    var message = tr("bl.clearConfirm", "");
    var dangerLabel = tr("bl.clearConfirmAction", "Delete");
    var cancelLabel = tr("dialog.cancel", "Cancel");
    var A = window.AIH;
    if (A && typeof A.confirm === 'function') {
        return A.confirm(title, message, { danger: true, confirmText: dangerLabel, cancelText: cancelLabel });
    }
    // Repli : helper unifié aihShowConfirm (mêmes garanties : Promise<boolean>).
    if (typeof window.aihShowConfirm === 'function') {
        return window.aihShowConfirm(title, message);
    }
    return Promise.resolve(false);
}

// ── Confirmation DESTRUCTIVE avant « Tout oublier » (mémoire Blobby) ──
// MÊME système unifié (AIH.Dialog via AIH.confirm, danger:true), JAMAIS
// window.confirm : bouton destructif ROUGE, « Annuler » par défaut. Échap / clic
// sur le fond / « Annuler » → false : AUCUNE écriture locale et AUCUN POST
// /api/blobby/memory/forget. Fail-closed : sans UI, on n'efface PAS.
function _blobbyConfirmForgetAll() {
    var I = window.AIH && window.AIH.I18n;
    var tr = function (key, fallback) {
        var v = (I && typeof I.t === 'function') ? I.t(key) : '';
        return (v && v !== key) ? v : fallback;
    };
    var title = tr("bl.forgetTitle", "Forget everything");
    var message = tr("bl.forgetConfirm", "");
    var dangerLabel = tr("bl.forgetConfirmAction", "Delete");
    var cancelLabel = tr("dialog.cancel", "Cancel");
    var A = window.AIH;
    if (A && typeof A.confirm === 'function') {
        return A.confirm(title, message, { danger: true, confirmText: dangerLabel, cancelText: cancelLabel });
    }
    // Repli : helper unifié aihShowConfirm (mêmes garanties : Promise<boolean>).
    if (typeof window.aihShowConfirm === 'function') {
        return window.aihShowConfirm(title, message);
    }
    return Promise.resolve(false);
}

try { _blobbyLocalMemories = JSON.parse(localStorage.getItem('blobbyLocalMemories')) || []; } catch {}

// ── RENDU MARKDOWN du chat — UNE seule implémentation, panneau ET popup ──
// Le parseur maison (≈ 280 lignes : `_blobbyMdInline`, `_blobbyMdStartsBlock`,
// tableaux, `_BL_MD`…) a été REMPLACÉ par la brique vendorisée
// `js/vendor/holaf/holaf-chat-markdown.js` (holaf-lib 0.1.0) : même couverture
// (titres #→######, gras **/__, italique */_, barré ~~, `code inline`, blocs
// ```langage avec classe language-*, listes à puces et numérotées, liens
// [texte](url "titre"), citations >, tableaux alignés :---/---:/:---:,
// séparateurs, sauts de ligne et paragraphes) et MÊMES limites assumées
// (images non rendues — aucun <img>, pas de requête tierce pilotée par un
// message —, listes imbriquées, liens de référence, HTML brut, blocs indentés).
//
// Pourquoi : la popup miroir reçoit du HTML DÉJÀ rendu (elle n'embarque aucun
// parseur, donc aucune divergence possible), et ce même parseur est désormais
// PARTAGÉ avec les autres hôtes holaf (Pi-Web, Yuki) — un seul code à maintenir.
//
// SÉCURITÉ (non négociable — le texte vient d'un LLM, donc potentiellement
// d'une page web hostile via read_page) : elle est NORMATIVE dans la brique et
// inchangée ici — TOUT le texte est échappé (& < > " '), l'HTML produit ne
// contient que des balises écrites par la brique, seuls http(s), mailto, tel et
// une ancre # sont acceptés dans un href (`javascript:`, `data:`, `vbscript:`,
// `file:`, `//hôte` et les URL relatives restent du TEXTE), tout lien porte
// target="_blank" rel="noopener noreferrer", aucun attribut d'événement n'est
// généré, et les styles sont INLINE (aucune feuille à publier vers la popup).
//
// Point d'entrée UNIQUE du module pour le rendu markdown. L'échappement
// (`HolafChatMarkdown.escapeHtml`) et la validation d'URL
// (`HolafChatMarkdown.safeUrl`) sont fournis par la brique et appelés PAR ELLE
// pendant le rendu : ce fichier n'a plus de façade locale les recopiant. Les
// deux façades de délégation (`_blobbyEscapeHtml`, `_blobbySafeUrl`) n'avaient
// plus AUCUN appelant depuis le remplacement du parseur maison et n'étaient
// atteignables ni par `window.BlobbyCompanion` ni par `window.Blobby` : elles
// ont été SUPPRIMÉES (dette inutile) plutôt que testées. Ne PAS réintroduire de
// réimplémentation locale : leur effet (échappement & < > " ', schémas
// http(s)/mailto/tel/# acceptés, javascript:/data:/file://hôte refusés) est
// couvert de bout en bout par js/test_blobby_chat_markdown.mjs (b) et par la
// suite de holaf-lib.

/**
 * Markdown borné → HTML SÛR (balises générées par la brique uniquement).
 * @param {string} md texte source (LLM ou page web : NON fiable)
 * @returns {string} HTML échappé, prêt pour innerHTML en toute sécurité.
 */
function _blobbyMarkdownToHtml(md) {
    return HolafChatMarkdown.toHtml(md);
}

// ── Populate Blobby tab in AIH settings modal ──

function _blobbyPopulateSettings() {
    var container = document.getElementById('blobby-settings-container');
    if (!container || container.children.length > 0) return; // Already populated

    var _self = window.Blobby || Blobby;
    container.innerHTML = '';

    // FPS slider
    var fpsDiv = document.createElement('div');
    fpsDiv.innerHTML = '<label class="text-xs text-slate-500 dark:text-slate-400">' + t("bl.fpsAnim") + '</label>';
    var fpsSlider = document.createElement('input');
    fpsSlider.type = 'range';
    fpsSlider.min = 0; fpsSlider.max = 165; fpsSlider.value = _blobbyLoadFps(0);
    fpsSlider.className = 'w-full';
    Object.assign(fpsSlider.style, { accentColor: '#FF8F00' });
    var fpsVal = document.createElement('span');
    fpsVal.textContent = fpsSlider.value;
    fpsVal.className = 'text-xs text-slate-400 ml-2';
    fpsSlider.oninput = function() {
        fpsVal.textContent = this.value;
        _blobbySaveFps(parseInt(this.value));
        if (typeof Blobby !== 'undefined' && Blobby._loadAppearance) Blobby._loadAppearance();
    };
    fpsDiv.appendChild(fpsSlider);
    fpsDiv.appendChild(fpsVal);
    container.appendChild(fpsDiv);

    // Note
    var note = document.createElement('p');
    note.textContent = t("bl.appearanceNote");
    Object.assign(note.style, { fontSize: '11px', color: '#64748b', marginTop: '8px' });
    container.appendChild(note);

    // Status mémoire
    var memDiv = document.createElement('div');
    memDiv.style.marginTop = '12px';
    var memTitle = document.createElement('h3');
    memTitle.textContent = t("bl.memory");
    memTitle.className = 'text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2';
    memDiv.appendChild(memTitle);

    var localCount = _blobbyLocalMemories.length;
    var memInfo = document.createElement('p');
    memInfo.className = 'text-xs text-slate-500 dark:text-slate-400';
    memInfo.innerHTML = t("bl.memoryInfo", { count: localCount });
    memDiv.appendChild(memInfo);
    container.appendChild(memDiv);
}

// ── Puces d'outils : conteneur en FLUX (côte à côte + retour à la ligne) ──
// Les lignes d'action CONSÉCUTIVES partagent une même rangée div.blobby-action-row
// (flex-wrap) au lieu d'un bloc pleine largeur chacune. Toute autre ligne du fil
// (blobby/system/streaming) interrompt la rangée : l'action suivante en ouvre une
// nouvelle → l'ordre du fil reste strictement préservé. Les puces gardent la
// classe .blobby-msg (historique, undo, comptage de contexte inchangés).
//
// REGROUPEMENT ⚡ nom ×N : deux appels IDENTIQUES ne fusionnent que si le second
// suit IMMÉDIATEMENT le premier (dernière puce de la rangée COURANTE). Règle de
// séparation STRICTE : toute action différente — ou toute autre ligne du fil —
// coupe le groupe ; la même action qui réapparaît plus tard démarre un NOUVEAU
// groupe (jamais de fusion par-dessus une interruption, jamais de total agrégé
// à distance). Un appel portant un undoId n'est JAMAIS fusionné : chaque mutation
// doit rester annulable individuellement (marqueur conservé à la restauration).
function _blobbyChipHasUndo(chip) {
    if (!chip || !chip.dataset) return false;
    if (chip.dataset.undoId) return true;        // snapshot vivant (session courante)
    if (chip.dataset.undo === '1') return true;  // mutation restaurée (pile undo morte)
    return !!(chip.querySelector && chip.querySelector('button[data-undo-id]'));
}

// Texte affiché d'une puce : « ⚡ libellé », plus « ×N » SEULEMENT à partir de
// 2 appels (format i18n `bl.actionCount` ; un appel isolé reste une puce normale).
// L'icône ⚡ du carré REPLIÉ est rendue par CSS (`.blobby-action-icon::before`)
// et le span d'icône est VIDE : le `textContent` de la puce reste donc
// EXACTEMENT celui d'avant (« ⚡ libellé[ ×N] », contrat des lots précédents),
// que la pastille soit repliée ou dépliée.
//
// DÉLÉGUÉ à `HolafChatToolChip.chipText` (brique, cœur pur) : le format
// « ⚡ libellé[ ×N] » et le seuil de 2 appartiennent à la brique ; l'hôte ne
// fournit que la FONCTION de libellé i18n.
function _blobbyToolChipLabels() {
    return { actionCount: function (p) { return t('bl.actionCount', p); } };
}

function _blobbyActionLabelText(label, count) {
    return HolafChatToolChip.chipText(label, count, _blobbyToolChipLabels());
}

function _blobbyActionChipText(label, count) {
    return _blobbyActionLabelText(label, count);
}

/**
 * Libellé COURT (2-3 mots) d'un outil, pour la pastille REPLIÉE.
 *
 * DÉLÉGUÉ à `HolafChatToolChip.shortToolLabel` (brique) : la TABLE est
 * injectée sous forme de FONCTION (le repli « clé brute renvoyée par t() »
 * reste donc ici, dans l'hôte) et la brique garantit le repli sur le nom
 * fourni — JAMAIS une chaîne vide (garde-fou couvert par
 * js/test_blobby_tool_short_labels.mjs, qui échoue si un outil du registre n'a
 * pas de libellé).
 * @param {string} name nom technique de l'outil (ou libellé d'action).
 * @returns {string} libellé court, ou le nom tel quel.
 */
function _blobbyToolShortTable(raw) {
    var key = 'bl.toolShort.' + raw;
    var label = '';
    try { label = t(key); } catch (e) { label = key; }
    return (typeof label === 'string' && label && label !== key) ? label : '';
}

function _blobbyShortToolLabel(name) {
    return HolafChatToolChip.shortToolLabel(name, _blobbyToolShortTable);
}

// Classes des ENFANTS de la pastille, fournies à la brique (0.2.0) : la brique
// possède l'ARBRE (icône, libellé, détail) et son ÉTAT, l'hôte garde ses
// classes historiques — la feuille du chat et le HTML publié à la fenêtre
// déportée continuent donc de s'appliquer à l'identique.
var _BLOBBY_CHIP_CLASSES = Object.freeze({
    icon: 'blobby-action-icon',
    label: 'blobby-action-label',
    detail: 'blobby-action-detail',
});

/** Options de la brique pour CETTE pastille (classes + libellés i18n de l'hôte). */
function _blobbyChipOptions(extra) {
    var opts = {
        classNames: _BLOBBY_CHIP_CLASSES,
        labels: _blobbyToolChipLabels(),
    };
    if (extra && typeof extra === 'object') {
        for (var key in extra) {
            if (Object.prototype.hasOwnProperty.call(extra, key)) opts[key] = extra[key];
        }
    }
    return opts;
}

// Applique libellé + compteur SANS recréer de nœud DOM (mise à jour LIVE) : seul
// le <span> de libellé est re-rendu, un éventuel bouton « Annuler » reste intact.
// dataset.actionLabel garde le libellé BRUT (sans ⚡ ni ×N) : base de comparaison
// du regroupement et de la persistance.
// Structure d'une pastille : <span .blobby-action-icon> (glyphe ⚡ par CSS,
// span VIDE) <span .blobby-action-label> libellé</span> [<div .blobby-action-detail>] [Annuler]
// `shortSource` = identifiant technique de l'outil (opts.toolDetail.name) ;
// absent (historique restauré) → on retombe sur le libellé brut.
//
// DÉLÉGUÉ à `HolafChatToolChip.applyChipLabel` (arbre + dataset + aria-label) :
// l'hôte ne fournit que ce qui est à lui — ses classes, son libellé i18n de
// compteur, son résumé court (traduit) et son infobulle.
function _blobbyApplyActionLabel(chip, label, count, shortSource) {
    if (!chip) return '';
    var raw = (label === undefined || label === null) ? '' : String(label);
    var source = (shortSource === undefined || shortSource === null || shortSource === '') ? raw : shortSource;
    // Enregistre les options de l'hôte sur CETTE pastille (classes blobby-*,
    // libellés i18n) : une fusion ×N ultérieure (`applyChipMerged`) les retrouve
    // sans que l'hôte ait à les repasser.
    HolafChatToolChip.getToolChip(chip, _blobbyChipOptions());
    var text = HolafChatToolChip.applyChipLabel(chip, raw, count, _blobbyChipOptions({
        short: _blobbyShortToolLabel(source),
    }));
    // Infobulle : même repliée, la pastille ANNONCE la commande exécutée et
    // rappelle le geste (libellé d'hôte, donc hors brique).
    chip.title = raw + '\n' + t('bl.toolChip.tooltip');
    return text;
}

// ── Pliage/dépliage d'une pastille d'outil (SIMPLE CLIC ou clavier) ────
// État de RÉFÉRENCE : l'attribut `data-expanded` posé sur la pastille elle-même
// (aucune structure de données externe à resynchroniser, aucun re-render : le
// contenu rendu par renderToolContent n'est créé qu'UNE fois, au premier
// dépliage, et jamais recalculé ensuite). Le style compact (padding/interligne)
// est posé EN LIGNE car la puce porte déjà ses styles en ligne à la création.
var _blobbyToolDetailStore = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

// Arguments d'un tool_call sous forme de TEXTE lisible (chaîne attendue ; un
// objet déjà parsé est re-sérialisé au lieu d'afficher « [object Object] »).
// DÉLÉGUÉ à `HolafChatToolChip.argsText` : la seule partie qui reste ici est
// l'accès au registre d'outils (`BlobbyTools.toolCallArguments`).
function _blobbyArgsText(tc) {
    var raw = null;
    try { raw = BlobbyTools.toolCallArguments(tc); } catch (e) { raw = null; }
    return HolafChatToolChip.argsText(raw, { noArgs: t('bl.toolChip.noArgs') });
}

// Tronque un texte d'outil pour l'AFFICHAGE du dépliage (le contenu envoyé au
// LLM reste celui de renderToolContent, plafonné à TOOL_CONTENT_MAX = 8000).
// DÉLÉGUÉ à `HolafChatToolChip.clipText` (max injectable, suffixe i18n).
function _blobbyClipToolText(value, max) {
    return HolafChatToolChip.clipText(value, max, { truncated: t('bl.toolChip.truncated') });
}

function _blobbyRememberToolDetail(chip, detail) {
    if (!chip || !detail || !_blobbyToolDetailStore) return;
    try { _blobbyToolDetailStore.set(chip, { name: detail.name || '', args: detail.args || '', result: detail.result || '' }); }
    catch (e) { /* jamais bloquant */ }
}

function _blobbySetActionExpanded(chip, expanded) {
    // DÉLÉGUÉ à `HolafChatToolChip.setChipExpanded` : l'attribut `data-expanded`
    // reste l'état de RÉFÉRENCE (aucune structure externe à resynchroniser) et
    // les métriques compactes/normales restent posées EN LIGNE (la puce porte
    // déjà ses styles en ligne à la création).
    return HolafChatToolChip.setChipExpanded(chip, expanded);
}

function _blobbyIsActionExpanded(chip) {
    return HolafChatToolChip.isChipExpanded(chip);
}

// Construit le DÉTAIL au premier dépliage seulement (aucun coût pendant le
// stream, aucune création de nœud à chaque jeton). Tout passe par textContent :
// arguments du modèle et sortie d'outil sont des données NON FIABLES, jamais
// du HTML (aucun innerHTML ici → aucun risque d'injection au dépliage).
// `info` est FOURNI (et non lu dans le WeakMap) pour que la fenêtre déportée
// puisse construire le MÊME détail sur une COPIE du nœud : même source, même
// échappement, même texte.
//
// DÉLÉGUÉ à `HolafChatToolChip.fillChipDetail` (structure + textContent) :
// l'hôte compose seulement le TEXTE (libellés i18n + données d'outil).
function _blobbyFillActionDetail(chip, info) {
    if (!chip) return null;
    var parts = [];
    if (info && (info.args || info.result)) {
        if (info.args) parts.push(t('bl.toolChip.args') + '\n' + info.args);
        if (info.result) parts.push(t('bl.toolChip.result') + '\n' + info.result);
    } else {
        // Pastille d'un historique restauré : arguments/résultat non persistés.
        // On le DIT, plutôt que d'afficher un détail vide et trompeur.
        parts.push(t('bl.toolChip.noDetail'));
    }
    return HolafChatToolChip.fillChipDetail(chip, parts.join('\n\n'), _blobbyChipOptions());
}

/** Détail d'une pastille d'après les données mémorisées pour CE nœud. */
function _blobbyRenderActionDetail(chip) {
    if (!chip) return null;
    var detail = chip.querySelector('.blobby-action-detail');
    if (detail) return detail;
    var info = null;
    try { info = _blobbyToolDetailStore ? _blobbyToolDetailStore.get(chip) : null; } catch (e) { info = null; }
    return _blobbyFillActionDetail(chip, info);
}

function _blobbyToggleActionChip(chip) {
    if (!chip) return null;
    var on = _blobbyIsActionExpanded(chip);
    if (!on) _blobbyRenderActionDetail(chip);
    _blobbySetActionExpanded(chip, !on);
    return !on;
}

// Câblage d'une pastille : SIMPLE CLIC (bascule, pas un one-shot) + CLAVIER
// (Entrée / Espace quand la pastille a le focus, role=button + aria-expanded)
// pour ne pas exclure les utilisateurs sans souris.
//
// ⚠ CAUSE HISTORIQUE du « le dépliage/repliage ne marche pas » (bug réel, pas
// une régression de test) : la garde d'origine était `if (ev.target !== chip)
// return;`. Or repliée, la pastille n'expose QUE son span d'icône (le libellé
// est en `display: none` par CSS) et le glyphe ⚡ est son `::before`. En usage
// réel, `ev.target` est donc TOUJOURS le span descendant — jamais la puce — et
// le gestionnaire sortait avant toute bascule. Le bug était invisible en test
// parce que les événements y étaient envoyés sur la PUCE elle-même.
// Seuls les contrôles INTERACTIFS imbriqués (le bouton « Annuler ») sont exclus,
// pas les spans décoratifs.
//
// DÉLÉGUÉ à `HolafChatToolChip.wireToolChip` (0.2.0) : role/tabindex, état
// replié par défaut, simple clic = bascule, double-clic réel neutralisé,
// clavier Entrée/Espace, boutons imbriqués préservés, câblage IDEMPOTENT.
// L'hôte ne fournit que SA bascule (qui construit le détail).
function _blobbyWireActionChip(chip) {
    return HolafChatToolChip.wireToolChip(chip, _blobbyChipOptions({
        onDetail: _blobbyRenderActionDetail,
        onToggle: _blobbyToggleActionChip,
    }));
}

// Bouton « Annuler » d'une mutation (mode Actif) : il appartient à l'HÔTE (la
// pile undo vit dans le moteur) et la brique l'insère tel quel via `extraButton`
// — ses clics et son clavier ne basculent jamais la pastille.
function _blobbyMakeUndoButton(container, undoId, self) {
    var ub = document.createElement('button');
    ub.type = 'button';
    ub.textContent = t("bl.undoAction");
    ub.title = t("bl.undoTooltip");
    ub.setAttribute('data-undo-btn', '1');
    ub.setAttribute('data-undo-id', String(undoId));
    Object.assign(ub.style, {
        marginLeft: '8px', padding: '1px 6px', fontSize: '10px',
        borderRadius: '4px', border: '1px solid #166534',
        background: '#0f2a0f', color: '#86efac', cursor: 'pointer',
    });
    ub.onmouseenter = () => { if (!ub.disabled) ub.style.background = '#14532d'; };
    ub.onmouseleave = () => { ub.style.background = '#0f2a0f'; };
    ub.onclick = function (ev) {
        ev.stopPropagation();
        self._undoChatAction(container, ub, String(undoId));
    };
    return ub;
}

// Styles d'une pastille d'outil (couleur = l'hôte, jamais la brique).
function _blobbyActionChipStyle() {
    return {
        padding: '6px 10px', borderRadius: '8px', fontSize: '11px',
        lineHeight: '1.4', maxWidth: '85%', wordBreak: 'break-word',
        whiteSpace: 'pre-wrap', background: '#1a3a1a', color: '#86efac',
        alignSelf: 'center', border: '1px solid #166534',
    };
}

/**
 * Crée une pastille d'outil par la BRIQUE (arbre + état replié + câblage).
 * L'hôte fournit sa classe de ligne, son dataset, ses styles, son libellé i18n
 * de compteur, son résumé court traduit et son infobulle ; la brique fournit
 * l'ARBRE (icône vide + libellé + détail repliable) et le comportement.
 * @param {string} text libellé BRUT (nom d'outil / libellé d'action)
 * @param {object} [opts] `{toolDetail, undoId}`
 * @param {object} self instance Blobby (pour le bouton « Annuler »)
 * @param {Element} container fil du chat (pour le bouton « Annuler »)
 * @returns {Element|null} l'élément de la pastille
 */
function _blobbyCreateActionChip(text, opts, self, container) {
    var detail = (opts && opts.toolDetail) || null;
    var undoId = (opts && opts.undoId) ? String(opts.undoId) : '';
    var style = _blobbyActionChipStyle();
    var ctrl = HolafChatToolChip.createToolChip({
        className: 'blobby-msg',
        dataset: undoId ? { role: 'action', undoId: undoId } : { role: 'action' },
        style: style,
        call: { label: text, count: 1, shortSource: (detail && detail.name) || '' },
        short: _blobbyShortToolLabel((detail && detail.name) || text),
        title: String(text === undefined || text === null ? '' : text) + '\n' + t('bl.toolChip.tooltip'),
        extraButton: undoId ? function () { return _blobbyMakeUndoButton(container, undoId, self); } : null,
        onDetail: _blobbyRenderActionDetail,
        onToggle: _blobbyToggleActionChip,
        classNames: _BLOBBY_CHIP_CLASSES,
        labels: _blobbyToolChipLabels(),
    });
    var el = ctrl ? ctrl.getElement() : null;
    if (!el) {
        // Repli défensif (aucun document) : même structure, mêmes délégations.
        el = document.createElement('div');
        el.className = 'blobby-msg';
        el.dataset.role = 'action';
        if (undoId) el.dataset.undoId = undoId;
        Object.assign(el.style, style);
        _blobbyApplyActionLabel(el, text, 1, (detail && detail.name) || '');
        if (undoId) el.appendChild(_blobbyMakeUndoButton(container, undoId, self));
        _blobbyWireActionChip(el);
    }
    if (detail) _blobbyRememberToolDetail(el, detail);
    return el;
}

// Normalise le texte d'action PERSISTÉ : les historiques antérieurs au regroupement
// stockaient le rendu HTML (« ⚡ libellé ») — on retire ce préfixe pour ne pas
// doubler le ⚡ à la restauration — ainsi qu'un éventuel « ×N » déjà rendu (le
// compteur est désormais persisté à part, dans msg.count).
// DÉLÉGUÉ à `HolafChatToolChip.rawLabel` (brique, cœur pur).
function _blobbyActionRawLabel(saved) {
    return HolafChatToolChip.rawLabel(saved);
}

// Place un nœud du fil dans le conteneur. Retourne la façon dont il a été placé
// (`row` = première puce d'une NOUVELLE rangée, `chip` = ajoutée à la rangée
// courante, `plain` = ligne ordinaire) : la fenêtre déportée n'a ainsi AUCUNE
// règle de regroupement à recopier, elle obéit à la décision du panneau.
function _blobbyAppendChatEl(container, el) {
    if (!container || !el) return 'plain';
    if (el.dataset && el.dataset.role === 'action') {
        var last = container.lastElementChild;
        var row = (last && last.classList && last.classList.contains('blobby-action-row')) ? last : null;
        if (row) {
            // Seule la DERNIÈRE puce de la rangée courante peut absorber
            // l'appel identique qui arrive : au premier changement d'action,
            // le groupe est coupé (et une ligne non-action ferme déjà la
            // rangée → la même action repart sur une nouvelle puce).
            var prev = row.lastElementChild;
            if (prev && prev.dataset && prev.dataset.role === 'action'
                && prev.dataset.actionLabel !== undefined && el.dataset.actionLabel !== undefined) {
                // Décision de FUSION déléguée à la brique (même libellé brut, aucun
                // undo des deux côtés) ; les compteurs sont ADDITIONNÉS par elle.
                var prevCall = {
                    label: prev.dataset.actionLabel,
                    count: prev.dataset.actionCount,
                    undo: _blobbyChipHasUndo(prev),
                };
                var nextCall = {
                    label: el.dataset.actionLabel,
                    count: el.dataset.actionCount,
                    undo: _blobbyChipHasUndo(el),
                };
                if (HolafChatToolChip.canMerge(prevCall, nextCall)) {
                    var merged = HolafChatToolChip.mergeCalls(prevCall, nextCall);
                    // DÉLÉGUÉ à la brique : libellé + compteur ×N re-rendus SUR PLACE
                    // (aucun nœud recréé, résumé court conservé).
                    HolafChatToolChip.applyChipMerged(prev, merged.label, merged.count);
                    // Le compteur a changé SUR PLACE : la fenêtre déportée remplace sa
                    // dernière pastille par le MÊME rendu (aucune logique de ×N chez elle).
                    _blobbyMirrorPublishReplace(prev);
                    return 'merged';
                }
            }
        } else {
            row = document.createElement('div');
            row.className = 'blobby-action-row';
            container.appendChild(row);
            row.appendChild(el);
            return 'row';
        }
        row.appendChild(el);
        return 'chip';
    }
    container.appendChild(el);
    return 'plain';
}

// ── FENÊTRE DÉPORTÉE DU CHAT (UI complète, moteur dans l'onglet ComfyUI) ─────
// Demande utilisateur (après le lot « miroir en lecture seule », REJETÉ) :
//   « je veux une fenêtre de chat fonctionnelle […] exactement la même chose
//     dans comfy et dans la fenêtre déportée ».
//
// ARCHITECTURE RETENUE — qui exécute / qui rend :
//   * l'ONGLET COMFYUI est le MOTEUR unique : il garde `window.app`/LiteGraph
//     (indispensable aux 40 outils), le pont réseau, le flux NDJSON, la boucle
//     d'outils, l'historique, les cases (shell/web/téléchargement/connaissance)
//     et le throttle de rendu 120 ms. Rien de tout cela n'est dupliqué.
//   * la FENÊTRE `window.open` (page du pack, MÊME ORIGINE) est l'UI : elle
//     affiche ce que le moteur lui publie (le RENDU, pas les données) et lui
//     transmet les gestes de l'utilisateur en messages (saisie, cases, undo).
//     Elle n'a AUCUN CSS de chat propre et AUCUN parseur : elle reçoit la
//     feuille de style du panneau (`_blobbyChatCssText`, source unique) et le
//     HTML DÉJÀ rendu, donc les deux fenêtres appliquent littéralement la même
//     feuille et le même renderer.
//
// CE QUE ÇA PERMET : saisir et envoyer depuis la popup (mêmes outils, même
//   pont, même flux, mêmes pastilles, même markdown, mêmes cases) ; recharger
//   la popup (elle redemande l'instantané et peut envoyer aussitôt).
// CE QUE ÇA NE PERMET PAS (assumé, dit à l'utilisateur) : la popup NE PILOTE
//   RIEN seule — c'est l'onglet ComfyUI qui exécute. Fermer/recharger l'onglet
//   ComfyUI arrête la session (les outils ont besoin de `window.app`) ; la
//   popup l'annonce alors au lieu d'afficher une fenêtre morte.
//
// SÉCURITÉ : la page popup ne sert AUCUNE donnée par elle-même (contenu
// statique servi par le pack) ; tout ce qu'elle affiche vient d'un onglet de
// MÊME ORIGINE par `BroadcastChannel`. Les messages reçus sont insérés dans un
// `<template>` (inerte : aucun script ne s'exécute) et le texte non fiable a
// déjà été échappé par le renderer du panneau.
var BLOBBY_MIRROR_CHANNEL = 'aih-blobby-chat-mirror';
var _blobbyMirror = { win: null, ch: null };
// Éléments du panneau publiés tels quels (barre de mode, zone de saisie, barre
// d'activité) : la popup les affiche SANS les reconstruire.
var _blobbyMirrorEls = { modeBar: null, inputArea: null, activity: null, messages: null };
// Identifiants des contrôles du panneau → drapeau du protocole. Une seule table :
// la popup renvoie `{type:'flag', flag, value}` et le panneau repasse par SON
// contrôle (donc par SON gestionnaire `change`) : aucune logique recopiée.
var _BLOBBY_MIRROR_FLAGS = {
    'blobby-chat-mode-select': 'mode',
    'blobby-chat-shell-checkbox': 'shell',
    'blobby-chat-web-checkbox': 'web',
    'blobby-chat-knowledge-checkbox': 'knowledge',
    'blobby-chat-download-checkbox': 'download',
    'blobby-chat-download-dir': 'downloadDir'
};
var _BLOBBY_MIRROR_FLAG_IDS = (function () {
    var out = {};
    for (var id in _BLOBBY_MIRROR_FLAGS) {
        if (Object.prototype.hasOwnProperty.call(_BLOBBY_MIRROR_FLAGS, id)) out[_BLOBBY_MIRROR_FLAGS[id]] = id;
    }
    return out;
})();

function _blobbyMirrorUrl() {
    try {
        if (typeof window === 'undefined' || !window.location || !window.location.origin) return '';
        return String(window.location.origin).replace(/\/+$/, '') + '/aih/blobby/mirror';
    } catch (e) { return ''; }
}

/** Texte BRUT (accessibilité / secours) publié vers la fenêtre déportée. */
function _blobbyMirrorText(role, text) {
    if (role === 'action') return _blobbyActionChipText(text, 1);
    return (text === undefined || text === null) ? '' : String(text);
}

// ── Rendu publié : le panneau rend UNE fois, la popup insère tel quel ───────
// On transmet l'`outerHTML` du nœud RÉEL du panneau (bulle markdown, ligne
// d'état, pastille d'outil) : mêmes classes, mêmes styles en ligne, donc même
// rendu. Aucun parseur côté popup, donc aucune divergence possible.
// Pastilles : le détail (arguments + résultat) est construit ICI sur la copie,
// à partir des données mémorisées pour le nœud vivant — même échappement
// (`textContent`), même contenu. Il reste masqué tant que la pastille est
// repliée (règle CSS `:not([data-expanded="1"])`).

/** Prépare une copie de pastille : détail présent + état REPLIÉ. */
function _blobbyMirrorPrepChip(liveChip, cloneChip) {
    if (!cloneChip) return;
    if (!cloneChip.querySelector('.blobby-action-detail')) {
        var info = null;
        try { info = _blobbyToolDetailStore ? _blobbyToolDetailStore.get(liveChip) : null; } catch (e) { info = null; }
        _blobbyFillActionDetail(cloneChip, info);
    }
    cloneChip.removeAttribute('data-expanded');
    cloneChip.setAttribute('aria-expanded', 'false');
    // Le bouton « Annuler » reste affiché, mais son clic est relayé au panneau
    // (`{type:'undo'}`) : la pile undo vit dans le moteur, jamais dans la popup.
    var cloneNodes = cloneChip.querySelectorAll('.blobby-msg[data-role="action"]');
    for (var i = 0; i < cloneNodes.length; i++) cloneNodes[i].removeAttribute('data-expanded');
}

/**
 * HTML publié pour un nœud du fil (une puce, une RANGÉE de puces, ou une ligne).
 * @param {Element} el nœud réel du panneau (source unique du rendu).
 * @returns {string} outerHTML prêt à insérer, ou '' si le nœud est absent.
 */
function _blobbyMirrorElHtml(el) {
    if (!el || !el.cloneNode) return '';
    var clone = null;
    try { clone = el.cloneNode(true); } catch (e) { return ''; }
    if (!clone) return '';
    var liveChips = [], cloneChips = [];
    if (el.dataset && el.dataset.role === 'action') { liveChips.push(el); cloneChips.push(clone); }
    var liveFound = el.querySelectorAll ? el.querySelectorAll('.blobby-msg[data-role="action"]') : [];
    var cloneFound = clone.querySelectorAll ? clone.querySelectorAll('.blobby-msg[data-role="action"]') : [];
    for (var i = 0; i < liveFound.length && i < cloneFound.length; i++) {
        liveChips.push(liveFound[i]);
        cloneChips.push(cloneFound[i]);
    }
    for (var c = 0; c < liveChips.length; c++) _blobbyMirrorPrepChip(liveChips[c], cloneChips[c]);
    // CARTE D'ERREUR : la fenêtre déportée ne peut pas RELANCER un tour (aucun
    // geste de rejeu au protocole, et `_blobbyChatSubmit` refuserait d'ouvrir un
    // second tour) : publier un bouton qui n'agit pas serait une promesse morte.
    // Le bloc d'actions est donc retiré de la COPIE — le titre et le message de
    // la carte, eux, sont publiés tels quels (la carte reste lisible en popup).
    if (clone.querySelectorAll) {
        var doomedActions = clone.querySelectorAll('.holaf-chat-error__actions');
        for (var a = 0; a < doomedActions.length; a++) {
            if (doomedActions[a].parentNode) doomedActions[a].parentNode.removeChild(doomedActions[a]);
        }
    }
    return String(clone.outerHTML || '');
}

/** Publie une ligne du fil. No-op TOTAL quand aucune fenêtre n'est ouverte. */
function _blobbyMirrorPublish(role, text, el, append) {
    var ch = _blobbyMirror.ch;
    if (!ch) return false;
    try {
        ch.postMessage({
            type: 'message', role: role,
            text: _blobbyMirrorText(role, text),
            html: _blobbyMirrorElHtml(el || null),
            append: append || 'plain'
        });
    } catch (e) { return false; }
    return true;
}

/** Remplace la DERNIÈRE pastille de la popup (compteur ×N re-rendu sur place). */
function _blobbyMirrorPublishReplace(chip) {
    var ch = _blobbyMirror.ch;
    if (!ch || !chip) return false;
    var html = _blobbyMirrorElHtml(chip);
    if (!html) return false;
    try { ch.postMessage({ type: 'replace', html: html }); } catch (e) { return false; }
    return true;
}

/**
 * Copie d'un élément de FORMULAIRE avec son état (coché / sélectionné) figé.
 * @param {Element} el élément source
 * @param {string} [stripSelector] sélecteur des contrôles à RETIRER de la copie
 *   (contrôles que la fenêtre déportée ne peut pas honorer — voir
 *   `_blobbyMirrorInputAreaHtml`). Le retrait a lieu APRÈS la synchronisation
 *   d'état : les tableaux `input`/`select` source et copie restent alignés.
 */
function _blobbyMirrorFormHtml(el, stripSelector) {
    if (!el || !el.cloneNode) return '';
    var clone = null;
    try { clone = el.cloneNode(true); } catch (e) { return ''; }
    if (!clone) return '';
    var live = el.querySelectorAll ? el.querySelectorAll('input, select') : [];
    var copy = clone.querySelectorAll ? clone.querySelectorAll('input, select') : [];
    for (var i = 0; i < live.length && i < copy.length; i++) {
        // `checked`/`value` sont des PROPRIÉTÉS : elles ne sont pas sérialisées
        // par outerHTML, on repose donc l'attribut équivalent sur la copie.
        if (live[i].tagName === 'SELECT') {
            var val = String(live[i].value);
            var opts = copy[i].options || [];
            for (var o = 0; o < opts.length; o++) {
                if (String(opts[o].value) === val) opts[o].setAttribute('selected', '');
                else opts[o].removeAttribute('selected');
            }
        } else if (live[i].type === 'checkbox') {
            if (live[i].checked) copy[i].setAttribute('checked', '');
            else copy[i].removeAttribute('checked');
        }
        var flag = live[i].id ? _BLOBBY_MIRROR_FLAGS[live[i].id] : null;
        if (flag) copy[i].setAttribute('data-bl-flag', flag);
    }
    if (stripSelector && clone.querySelectorAll) {
        var doomed = clone.querySelectorAll(stripSelector);
        for (var j = 0; j < doomed.length; j++) {
            if (doomed[j].parentNode) doomed[j].parentNode.removeChild(doomed[j]);
        }
    }
    return String(clone.outerHTML || '');
}

/**
 * HTML de la ZONE DE SAISIE publié vers la fenêtre déportée.
 *
 * Le TROMBONE (avec son champ fichier et le tray) est RETIRÉ : la popup n'a
 * aucun moyen de préparer une pièce jointe — le protocole du miroir ne
 * transporte pas de fichier et ne doit pas changer — donc publier ce contrôle
 * serait une promesse morte (on n'affiche pas un bouton qui n'agit pas).
 * Le champ de saisie et le bouton ➤/⏹ sont publiés à l'identique : ce sont eux
 * qui portent la parité de rendu et les gestes (Entrée / clic).
 */
function _blobbyMirrorInputAreaHtml(el) {
    return _blobbyMirrorFormHtml(el,
        '.holaf-chat-composer__attach, .holaf-chat-composer__file, .holaf-chat-composer__tray');
}

// Observateur de la barre de mode : que le changement vienne du PANNEAU ou de
// la popup, la copie affichée en face est re-publiée (une seule règle, aucun
// appel dispersé dans les gestionnaires). Débrayé à la fermeture du chat.
var _blobbyMirrorFormObserver = null;

function _blobbyMirrorWatchForm() {
    try { if (_blobbyMirrorFormObserver) { _blobbyMirrorFormObserver.disconnect(); _blobbyMirrorFormObserver = null; } } catch (e) {}
    var bar = _blobbyMirrorEls.modeBar;
    // Résolution défensive : le constructeur est un global de FENÊTRE, pas de
    // Node (les bancs jsdom ne l'exposent pas sur globalThis).
    var MO = (typeof window !== 'undefined' && window.MutationObserver)
        ? window.MutationObserver
        : (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    if (!bar || !MO) return;
    var timer = null;
    _blobbyMirrorFormObserver = new MO(function () {
        if (!_blobbyMirror.ch) return;
        if (timer) return;                       // coalescé : un seul envoi par rafale
        timer = setTimeout(function () { timer = null; _blobbyMirrorPublishForm(); }, 0);
    });
    try {
        _blobbyMirrorFormObserver.observe(bar, {
            attributes: true, subtree: true, childList: true, characterData: true
        });
    } catch (e) { _blobbyMirrorFormObserver = null; }
}

/**
 * Publie l'état des CONTRÔLES (barre de mode + zone de saisie + activité).
 * La popup ne construit aucun contrôle : elle affiche cette copie et renvoie
 * les changements au panneau, qui reste seul à décider.
 */
function _blobbyMirrorPublishForm() {
    var ch = _blobbyMirror.ch;
    if (!ch) return false;
    try {
        ch.postMessage({
            type: 'form',
            modeBar: _blobbyMirrorFormHtml(_blobbyMirrorEls.modeBar),
            inputArea: _blobbyMirrorInputAreaHtml(_blobbyMirrorEls.inputArea),
            activity: _blobbyMirrorElHtml(_blobbyMirrorEls.activity)
        });
    } catch (e) { return false; }
    return true;
}

/**
 * Publie l'état du TOUR (rien ne tourne / tour en cours). Les libellés du
 * bouton d'envoi viennent du panneau (`t()`), la popup ne traduit rien.
 */
function _blobbyMirrorPublishState() {
    var ch = _blobbyMirror.ch;
    if (!ch) return false;
    var active = _blobbyTurnActive();
    try {
        ch.postMessage({
            type: 'state',
            busy: active,
            sendLabel: active ? t('bl.stop') : '➤',
            sendTitle: active ? t('bl.stopTitle') : t('bl.sendTitle'),
            activity: _blobbyMirrorElHtml(_blobbyMirrorEls.activity)
        });
    } catch (e) { return false; }
    return true;
}

/** Publie l'aperçu de la réponse en cours (déjà borné à 120 ms par le panneau). */
function _blobbyMirrorPublishStream(html) {
    var ch = _blobbyMirror.ch;
    if (!ch) return false;
    try { ch.postMessage({ type: 'stream', html: html === undefined || html === null ? '' : String(html) }); }
    catch (e) { return false; }
    return true;
}

/**
 * Instantané complet : feuille de style + contrôles + fil déjà affiché.
 * Envoyé à chaque `hello` (première ouverture ET rechargement de la popup) :
 * la popup reprend donc l'historique ET redevient capable d'envoyer.
 */
function _blobbyMirrorSnapshot(container) {
    var ch = _blobbyMirror.ch;
    if (!ch) return 0;
    var box = container || _blobbyMirrorEls.messages
        || (typeof document !== 'undefined' ? document.getElementById('blobby-chat-msgs') : null);
    var items = [];
    if (box && box.children) {
        for (var i = 0; i < box.children.length; i++) {
            var el = box.children[i];
            if (!el || (el.dataset && el.dataset.streaming === '1')) continue; // bulle temporaire
            var html = _blobbyMirrorElHtml(el);
            if (!html) continue;
            items.push({
                kind: (el.classList && el.classList.contains('blobby-action-row')) ? 'row' : 'line',
                role: (el.dataset && el.dataset.role) || 'blobby',
                text: String(el.textContent || ''),
                html: html
            });
        }
    }
    try {
        ch.postMessage({
            type: 'snapshot',
            items: items,
            // Langue du PANNEAU : la fenêtre déportée affiche la même interface
            // dans la même langue (elle ne suit pas la locale du système).
            lang: (window.AIH && window.AIH.I18n && typeof window.AIH.I18n.getLocale === 'function')
                ? String(window.AIH.I18n.getLocale() || 'fr') : 'fr',
            css: _blobbyChatCssText(),
            containerStyle: (box && box.style) ? String(box.style.cssText || '') : '',
            modeBar: _blobbyMirrorFormHtml(_blobbyMirrorEls.modeBar),
            inputArea: _blobbyMirrorInputAreaHtml(_blobbyMirrorEls.inputArea),
            activity: _blobbyMirrorElHtml(_blobbyMirrorEls.activity),
            busy: _blobbyTurnActive(),
            sendLabel: _blobbyTurnActive() ? t('bl.stop') : '➤',
            sendTitle: _blobbyTurnActive() ? t('bl.stopTitle') : t('bl.sendTitle')
        });
    } catch (e) { return 0; }
    return items.length;
}

// ── Commandes reçues de la fenêtre déportée ─────────────────────────────────
// Toutes passent par le MÊME chemin que le panneau (aucune logique dupliquée).

/* ═══════════════════════════════════════════════════════════════════════════
 * PIÈCES JOINTES LOCALES (images + fichiers texte) — AUCUN backend, AUCUN réseau
 * ───────────────────────────────────────────────────────────────────────────
 * Contrat de ce lot :
 *   - la zone de saisie (brique `HolafChatComposer`) est montée AVEC son tray
 *     de pièces jointes (`attachments: true`) et un `uploadFile` LOCAL :
 *     aucun octet ne quitte la machine (pas d'endpoint d'upload dans Blobby) ;
 *   - une IMAGE est réduite par canvas (côté max 1280 px, JPEG q0.82 ; un PNG
 *     qui reste sous 400 Ko est gardé en PNG pour préserver la transparence)
 *     puis convertie en data URL ; un FICHIER TEXTE voit son contenu inclus
 *     dans le message envoyé au modèle ;
 *   - le rendu se fait DANS la bulle utilisateur avec la brique
 *     `HolafChatBlock` (figure + img `loading=lazy` + placeholder d'erreur, ou
 *     carte fichier) : aucun nœud n'est ajouté à côté des bulles dans
 *     `#blobby-chat-msgs` (la fenêtre déportée publie chaque enfant du fil) ;
 *   - la persistance est INCHANGÉE (`{role, text: innerHTML}`, cap 50) : les
 *     data URLs vivent dans ce HTML, la restauration les réaffiche ;
 *   - QUOTA : un message est borné à `_BLOBBY_ATTACH_MESSAGE_MAX_BYTES` de
 *     data URLs (au-delà, l'image devient une carte fichier) et l'écriture
 *     localStorage qui lève `QuotaExceededError` purge les images les PLUS
 *     ANCIENNES avant de réessayer (voir `_blobbySetAll`).
 *
 * VISION DU MODÈLE — le message COURANT part en contenu MULTIMODAL.
 * La route `/api/keywords/llm-process{,/stream}` relaie VERBATIM la liste
 * `messages` au fournisseur (contrat déjà utilisé par `aih/llm_helper.py`
 * `build_image_content` pour le node Mask Anything). On envoie donc, quand le
 * message utilisateur porte des images, `content` sous forme de PARTIES :
 *   [{type:'text', text}, {type:'image_url', image_url:{url:'data:image/…'}}]
 * Sans image, `content` reste une CHAÎNE (comportement historique, zéro
 * régression). Le marqueur texte `[image jointe : nom]` reste dans le texte :
 * il sert aux modèles sans vision et à l'historique (le texte est ce qui est
 * persisté et relu).
 *
 * TROIS RÈGLES DE COÛT / SÛRETÉ :
 *   1. seules les images du message COURANT sont envoyées — jamais celles des
 *      tours précédents (l'historique `_getRecentChatMessages`/`History` ne
 *      lit que du `textContent`, donc aucune data URL n'y est recopiée) ;
 *      dans la boucle d'outils du tour courant, l'image reste présente (le
 *      modèle doit pouvoir la revoir après un résultat d'outil) ;
 *   2. REPLI : si le fournisseur refuse les parties de contenu (400/415/422,
 *      « image_url », « content type », « does not support »…), on réessaie
 *      UNE fois les MÊMES messages en texte seul + un toast discret : le
 *      message n'est jamais perdu ;
 *   3. le chemin TEXTE de repli (fournisseur sans tool-calling) ne peut pas
 *      transporter de parties (le serveur y compose lui-même system+user à
 *      partir de `instruction`) : il garde le marqueur seul. Corollaire de
 *      sécurité inchangé : le markdown de la RÉPONSE reste en `images: false`
 *      (`HolafChatMarkdown`), le modèle ne peut JAMAIS injecter une balise
 *      image — la seule source d'image est l'hôte (data URL locale).
 *
 * Ce que la v1 NE fait PAS (assumé, documenté) : aucune visionneuse, aucun
 * téléchargement (une data URL n'est donc stockée qu'UNE fois : la moitié de la
 * place), aucune vision côté modèle, aucune sync des octets vers un autre
 * appareil (la sync /api/settings transporte l'historique tel qu'il est stocké).
 * Le CONTENU d'un fichier texte part au modèle AU TOUR de l'envoi seulement :
 * il n'est pas persisté (la carte du fil garde le nom et la taille), donc un
 * tour ULTÉRIEUR ne le revoit plus.
 * ═════════════════════════════════════════════════════════════════════════ */

/** Plafond de fichiers PAR message (tray du composer). */
var _BLOBBY_ATTACH_MAX_FILES = 4;
/** Garde-fou AVANT lecture/redimensionnement (un fichier brut plus gros est refusé). */
var _BLOBBY_ATTACH_RAW_MAX_BYTES = 20 * 1024 * 1024;
/** Côté max d'une image après réduction. */
var _BLOBBY_ATTACH_IMAGE_SIDE = 1280;
/** Qualité JPEG de la première passe (les passes suivantes baissent). */
var _BLOBBY_ATTACH_IMAGE_QUALITY = 0.82;
/** PNG conservé tel quel (transparence) sous ce seuil. */
var _BLOBBY_ATTACH_PNG_KEEP_BYTES = 400 * 1024;
/** Plafond d'UNE image (longueur de la data URL, en caractères). */
var _BLOBBY_ATTACH_IMAGE_MAX_BYTES = 320 * 1024;
/** Plafond des data URLs d'UN message (longueur cumulée, en caractères). */
var _BLOBBY_ATTACH_MESSAGE_MAX_BYTES = 800 * 1024;
/** Plafond d'un fichier texte joint (et de sa part dans le prompt). */
var _BLOBBY_ATTACH_TEXT_MAX_BYTES = 256 * 1024;
var _BLOBBY_ATTACH_PROMPT_TEXT_MAX = 8000;
var _BLOBBY_ATTACH_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/bmp'];
var _BLOBBY_ATTACH_TEXT_MIMES = ['text/plain', 'text/markdown', 'application/json'];
var _BLOBBY_ATTACH_TEXT_EXTENSIONS = ['txt', 'md', 'markdown', 'json'];
/** Texte qui remplace une image purgée (quota localStorage) — i18n à l'usage. */
function _blobbyPurgedMarker() { return t('bl.attach.purged'); }

/** Payloads préparés, indexés par la clé rendue au composer (`remoteId`). */
var _blobbyAttachPayloads = {};
var _blobbyAttachSeq = 0;

function _blobbyAttachExtension(name) {
    var base = String(name === undefined || name === null ? '' : name);
    var dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
}

function _blobbyIsTextAttachment(mime, name) {
    var type = String(mime || '').toLowerCase();
    if (_BLOBBY_ATTACH_TEXT_MIMES.indexOf(type) !== -1) return true;
    // Un MIME absent (fréquent pour `.md`) laisse l'extension décider.
    return _BLOBBY_ATTACH_TEXT_EXTENSIONS.indexOf(_blobbyAttachExtension(name)) !== -1;
}

/** Lit un Blob en data URL (aucun réseau). */
function _blobbyReadDataUrl(file) {
    return new Promise(function (resolve, reject) {
        if (typeof FileReader === 'undefined') { reject(new Error(t('bl.attach.failed'))); return; }
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || '')); };
        reader.onerror = function () { reject(new Error(t('bl.attach.failed'))); };
        try { reader.readAsDataURL(file); } catch (e) { reject(new Error(t('bl.attach.failed'))); }
    });
}

/** Lit un Blob en texte (aucun réseau). */
function _blobbyReadText(file) {
    return new Promise(function (resolve, reject) {
        if (typeof FileReader === 'undefined') { reject(new Error(t('bl.attach.failed'))); return; }
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || '')); };
        reader.onerror = function () { reject(new Error(t('bl.attach.failed'))); };
        try { reader.readAsText(file); } catch (e) { reject(new Error(t('bl.attach.failed'))); }
    });
}

/** Décode une data URL en `Image` (canvas ensuite). */
function _blobbyLoadImage(src) {
    return new Promise(function (resolve, reject) {
        if (typeof Image === 'undefined') { reject(new Error(t('bl.attach.failed'))); return; }
        var img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error(t('bl.attach.failed'))); };
        img.src = src;
    });
}

/**
 * Peint `img` dans un canvas borné et rend une data URL (null si le moteur
 * refuse : canvas absent, toile « tainted », image vide).
 * @returns {string|null}
 */
function _blobbyCanvasDataUrl(img, side, quality, mime) {
    try {
        var w = img.naturalWidth || img.width || 0;
        var h = img.naturalHeight || img.height || 0;
        if (!w || !h) return null;
        var scale = Math.min(1, side / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(h * scale));
        var canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        var ctx = canvas.getContext ? canvas.getContext('2d') : null;
        if (!ctx) return null;
        // JPEG n'a pas d'alpha : un fond blanc évite les halos noirs.
        if (mime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch); }
        ctx.drawImage(img, 0, 0, cw, ch);
        return String(canvas.toDataURL(mime, quality) || '');
    } catch (e) {
        return null;
    }
}

/**
 * Réduit une image et rend une data URL bornée, ou null si même la plus petite
 * passe dépasse le plafond par image.
 * @returns {Promise<string|null>}
 */
function _blobbyPrepareImage(file, mime) {
    return _blobbyReadDataUrl(file).then(function (src) {
        // GIF/WebP déjà légers : on garde les octets d'origine (animation
        // préservée) tant qu'ils tiennent dans le plafond.
        if ((mime === 'image/gif' || mime === 'image/webp') && src.length <= _BLOBBY_ATTACH_IMAGE_MAX_BYTES) {
            return src;
        }
        return _blobbyLoadImage(src).then(function (img) {
            if (mime === 'image/png') {
                var png = _blobbyCanvasDataUrl(img, _BLOBBY_ATTACH_IMAGE_SIDE, undefined, 'image/png');
                if (png && png.length <= _BLOBBY_ATTACH_PNG_KEEP_BYTES) return png;
            }
            var ladder = [
                [_BLOBBY_ATTACH_IMAGE_SIDE, _BLOBBY_ATTACH_IMAGE_QUALITY],
                [960, 0.78], [720, 0.72], [520, 0.66], [360, 0.6],
            ];
            for (var i = 0; i < ladder.length; i++) {
                var url = _blobbyCanvasDataUrl(img, ladder[i][0], ladder[i][1], 'image/jpeg');
                if (url && url.length <= _BLOBBY_ATTACH_IMAGE_MAX_BYTES) return url;
            }
            return null;
        });
    });
}

/** Range un payload préparé et rend `{id, preview}` (contrat `uploadFile`). */
function _blobbyKeepAttachment(payload) {
    _blobbyAttachSeq += 1;
    var key = 'blobbylocal' + _blobbyAttachSeq;
    _blobbyAttachPayloads[key] = payload;
    // Borne du magasin : les clés sont consommées à l'envoi (`clear()` du
    // composer), on n'en garde qu'un jeu court pour ne pas fuir.
    var keys = Object.keys(_blobbyAttachPayloads);
    for (var i = 0; i < keys.length - 16; i++) delete _blobbyAttachPayloads[keys[i]];
    return { id: key, preview: payload.dataUrl || undefined };
}

/**
 * `uploadFile` LOCAL du composer : prépare la pièce jointe SANS réseau.
 * Le contrat de la brique est respecté : rend une promesse `{id, preview}` ;
 * un rejet met la puce en erreur et affiche son message.
 * @param {File|Blob} file
 * @returns {Promise<{id: string, preview?: string}>}
 */
function _blobbyLocalUploadFile(file) {
    return new Promise(function (resolve, reject) {
        var name = (file && typeof file.name === 'string' && file.name) ? file.name : t('bl.attach.file');
        var mime = (file && typeof file.type === 'string') ? file.type.toLowerCase() : '';
        var size = (file && typeof file.size === 'number' && isFinite(file.size)) ? file.size : 0;
        if (size > _BLOBBY_ATTACH_RAW_MAX_BYTES) {
            reject(new Error(t('bl.attach.tooLarge') + ' : ' + name));
            return;
        }
        if (mime.indexOf('image/') === 0) {
            if (_BLOBBY_ATTACH_IMAGE_MIMES.indexOf(mime) === -1) {
                reject(new Error(t('bl.attach.unsupported') + ' : ' + name));
                return;
            }
            _blobbyPrepareImage(file, mime).then(function (dataUrl) {
                if (!dataUrl) {
                    reject(new Error(t('bl.attach.imageTooLarge') + ' : ' + name));
                    return;
                }
                resolve(_blobbyKeepAttachment({
                    kind: 'image', name: name, mime: mime, size: size, dataUrl: dataUrl,
                }));
            }).catch(function () { reject(new Error(t('bl.attach.failed') + ' : ' + name)); });
            return;
        }
        if (!_blobbyIsTextAttachment(mime, name)) {
            reject(new Error(t('bl.attach.unsupported') + ' : ' + name));
            return;
        }
        _blobbyReadText(file).then(function (content) {
            var text = String(content || '');
            if (text.length > _BLOBBY_ATTACH_TEXT_MAX_BYTES) {
                reject(new Error(t('bl.attach.tooLarge') + ' : ' + name));
                return;
            }
            resolve(_blobbyKeepAttachment({
                kind: 'text', name: name, mime: mime || 'text/plain',
                size: size || text.length, text: text,
            }));
        }).catch(function () { reject(new Error(t('bl.attach.failed') + ' : ' + name)); });
    });
}

/**
 * Traduit les pièces jointes du composer en payloads prêts à rendre.
 * @param {object[]} atts `getAttachments()` / `onSubmit(text, atts)`
 * @returns {{items: object[], pending: number}}
 */
function _blobbyPrepareAttachments(atts) {
    var list = Array.isArray(atts) ? atts : [];
    var items = [];
    var pending = 0;
    list.forEach(function (att) {
        if (!att || typeof att !== 'object') return;
        if (att.status === 'uploading') { pending += 1; return; }
        if (att.status === 'error') return;   // la puce rouge dit déjà pourquoi
        var payload = (att.remoteId && _blobbyAttachPayloads[att.remoteId]) || null;
        if (!payload) return;
        items.push(payload);
    });
    // Budget par message : au-delà du plafond de data URLs, l'image suivante
    // est rendue en CARTE FICHIER (nom + taille) — le seuil de persistance
    // n'est jamais dépassé par un seul message.
    var kept = [];
    var used = 0;
    items.forEach(function (item) {
        if (item.kind === 'image' && item.dataUrl) {
            if (used + item.dataUrl.length > _BLOBBY_ATTACH_MESSAGE_MAX_BYTES) {
                kept.push({ kind: 'file', name: item.name, mime: item.mime, size: item.size });
                return;
            }
            used += item.dataUrl.length;
        }
        kept.push(item);
    });
    return { items: kept, pending: pending };
}

/** Libellés des blocs (la brique n'a AUCUNE clé i18n : c'est l'hôte qui parle). */
function _blobbyAttachmentLabels() {
    return {
        download: t('bl.attach.download'),
        open: t('bl.attach.open'),
        imageFailed: t('bl.attach.imageUnavailable'),
        sizeUnknown: t('bl.attach.sizeUnknown'),
        nameFallback: t('bl.attach.file'),
    };
}

/**
 * Construit les blocs DOM d'une bulle (brique `HolafChatBlock`).
 * v1 : ni visionneuse ni téléchargement — l'hôte retire les contrôles qu'il ne
 * peut pas honorer (aucun bouton mort, une seule copie de la data URL).
 * @param {object[]} blocks payloads de `_blobbyPrepareAttachments`
 * @returns {Element[]}
 */
function _blobbyCreateAttachmentEls(blocks) {
    var out = [];
    if (typeof document === 'undefined') return out;
    var labels = _blobbyAttachmentLabels();
    var locale = '';
    try { locale = localStorage.getItem('aih_locale') || ''; } catch (e) { locale = ''; }
    (blocks || []).forEach(function (block) {
        if (!block) return;
        var el = null;
        if (block.kind === 'image' && block.dataUrl) {
            el = HolafChatBlock.createImageBlock({
                src: block.dataUrl, alt: block.name, name: block.name,
                labels: labels, injectStyles: false,
            });
            if (el) {
                var open = el.querySelector ? el.querySelector('.holaf-chat-block__open') : null;
                var thumb = el.querySelector ? el.querySelector('.holaf-chat-block__thumb') : null;
                if (open && thumb && open.parentNode === el) el.replaceChild(thumb, open);
                var link = el.querySelector ? el.querySelector('.holaf-chat-block__download') : null;
                if (link && link.parentNode) link.parentNode.removeChild(link);
            }
        }
        if (!el) {
            el = HolafChatBlock.createFileBlock({
                name: block.name, size: block.size, mime: block.mime,
                labels: labels, locale: locale, injectStyles: false,
            });
            if (el) {
                var dl = el.querySelector ? el.querySelector('.holaf-chat-block__download') : null;
                if (dl && dl.parentNode) dl.parentNode.removeChild(dl);
            }
        }
        if (!el) return;
        el.setAttribute('data-blobby-attachment', block.kind || 'file');
        out.push(el);
    });
    return out;
}

/**
 * Texte envoyé au MODÈLE : le texte tapé + une ligne discrète par pièce jointe
 * (et le CONTENU des fichiers texte, borné). Les IMAGES partent en plus comme
 * parties de contenu (cf. `_blobbyMultimodalContent`) ; ce texte reste la
 * source du marqueur `[image jointe : nom]`, utile aux modèles sans vision et
 * à l'historique.
 */
function _blobbyAttachmentPromptText(text, blocks) {
    var parts = [];
    var value = (text === undefined || text === null) ? '' : String(text);
    if (value) parts.push(value);
    (blocks || []).forEach(function (block) {
        if (!block) return;
        if (block.kind === 'text' && block.text) {
            parts.push(t('bl.attach.fileHeader', { name: block.name }) + '\n'
                + String(block.text).slice(0, _BLOBBY_ATTACH_PROMPT_TEXT_MAX));
            return;
        }
        parts.push(block.kind === 'image'
            ? t('bl.attach.modelImage', { name: block.name })
            : t('bl.attach.modelFile', { name: block.name }));
    });
    return parts.join('\n\n');
}

// ── CONTENU MULTIMODAL (images du message courant) ─────────────────────────
// Contenu `content` OpenAI-compatible : CHAÎNE quand il n'y a pas d'image
// (comportement historique strictement inchangé), TABLEAU de parties sinon.
// Aucune image valide (data URL `data:image/…`) ⇒ chaîne.
/**
 * @param {string} text texte complet du message (marqueurs compris)
 * @param {string[]} images data URLs des images du message COURANT
 * @returns {string|object[]}
 */
function _blobbyMultimodalContent(text, images) {
    var body = (text === undefined || text === null) ? '' : String(text);
    var urls = [];
    (Array.isArray(images) ? images : []).forEach(function (url) {
        if (typeof url !== 'string') return;
        if (url.indexOf('data:image/') !== 0) return;   // jamais d'URL distante
        urls.push(url);
    });
    if (!urls.length) return body;
    var parts = [{ type: 'text', text: body }];
    urls.forEach(function (url) {
        parts.push({ type: 'image_url', image_url: { url: url } });
    });
    return parts;
}

/** Data URLs des IMAGES d'une liste de blocs préparés (`_blobbyPrepareAttachments`). */
function _blobbyImageDataUrls(blocks) {
    var out = [];
    (Array.isArray(blocks) ? blocks : []).forEach(function (block) {
        if (!block || block.kind !== 'image') return;
        if (typeof block.dataUrl === 'string' && block.dataUrl.indexOf('data:image/') === 0) out.push(block.dataUrl);
    });
    return out;
}

/**
 * Copie TEXTE-SEUL d'une liste de messages : toute `content` en parties est
 * repliée en chaîne (les parties `text` recollées, les images jetées). Sert au
 * REPLI quand le fournisseur refuse le format multimodal. Ne MUTE rien : la
 * conversation d'origine (boucle d'outils) reste intacte.
 */
function _blobbyTextOnlyMessages(messages) {
    return (Array.isArray(messages) ? messages : []).map(function (msg) {
        if (!msg || typeof msg !== 'object') return msg;
        if (!Array.isArray(msg.content)) return msg;
        var text = msg.content.map(function (part) {
            if (typeof part === 'string') return part;
            if (part && typeof part.text === 'string') return part.text;
            return '';
        }).filter(function (chunk) { return chunk !== ''; }).join('\n\n');
        var copy = {};
        for (var key in msg) { if (Object.prototype.hasOwnProperty.call(msg, key)) copy[key] = msg[key]; }
        copy.content = text;
        return copy;
    });
}

/**
 * Le fournisseur a-t-il REFUSÉ le contenu multimodal (et non autre chose) ?
 * Mêmes indices que `aih/llm_helper.py` `_is_vision_error`, plus une famille de
 * statuts où un refus de format atterrit (400/413/415/422). Appelé SEULEMENT
 * quand une image vient d'être envoyée : un 400 d'une autre cause ne coûte
 * alors qu'UNE reprise texte, qui affichera la même erreur si elle persiste.
 */
var _BLOBBY_VISION_REJECT_STATUS = { 400: 1, 413: 1, 415: 1, 422: 1 };
function _blobbyIsVisionRejection(err) {
    if (!err) return false;
    if (err.code === 'turn_aborted' || err.code === 'stream_idle') return false;
    var hay = [];
    if (err.message) hay.push(String(err.message));
    if (typeof err.body === 'string') hay.push(err.body.slice(0, 2000));
    try {
        if (err.data !== undefined && err.data !== null) hay.push(JSON.stringify(err.data).slice(0, 2000));
    } catch (e) { /* circular : ignore */ }
    var msg = hay.join(' | ').toLowerCase();
    var explicit = ['image', 'vision', 'multimodal', 'content type', 'unsupported content',
        'image_url', 'does not support', 'not support', 'can only process text', 'no vision'];
    for (var i = 0; i < explicit.length; i++) {
        if (msg.indexOf(explicit[i]) !== -1) return true;
    }
    var status = Number((err.data && err.data.status) || err.status);
    return _BLOBBY_VISION_REJECT_STATUS[status] === 1;
}

/** Une bulle utilisateur persistée porte-t-elle des blocs (HTML de l'hôte) ? */
function _blobbyHistoryHasBlocks(html) {
    return typeof html === 'string' && html.indexOf('holaf-chat-block') !== -1;
}

/**
 * Envoi d'un message — POINT D'ENTRÉE UNIQUE des deux fenêtres.
 * Un tour en cours ⇒ le même bouton devient ⏹ (abandon), comme au panneau.
 * @param {object} [opts] `{ replay: true }` = REJEU du dernier message
 *   utilisateur (bouton « Réessayer ») : la bulle EXISTE DÉJÀ (aucun doublon)
 *   et `text` est le PROMPT exact du tour précédent, déjà composé avec ses
 *   marqueurs de pièces jointes — la préparation des pièces jointes est donc
 *   sautée (les blocs sont déjà affichés et persistés). Le rejeu n'envoie pas
 *   les images : elles ne vivent que dans le HTML persisté de la bulle (le
 *   prompt rejoué garde le marqueur `[image jointe : nom]`).
 */
function _blobbyChatSubmit(container, text, attachments, opts) {
    var o = opts || {};
    var box = container || _blobbyMirrorEls.messages
        || (typeof document !== 'undefined' ? document.getElementById('blobby-chat-msgs') : null);
    if (!box) return 'empty';
    // Un tour en cours ⇒ le même geste devient ⏹ (abandon), jamais un 2ᵉ tour.
    if (_blobbyTurnActive()) { _blobbyAbortTurn(); return 'aborted'; }
    var value = (text === undefined || text === null) ? '' : String(text).trim();
    if (o.replay) {
        if (!value) return 'empty';
        Blobby._handleChatMessage(box, value);
        return 'sent';
    }
    var prepared = _blobbyPrepareAttachments(attachments);
    // Une pièce jointe encore en préparation (canvas) : on GARDE la saisie
    // (le composer ne vide pas son tray) plutôt que d'envoyer un message
    // amputé de son image.
    if (prepared.pending) return 'pending';
    var blocks = prepared.items;
    // Un message peut être fait QUE d'une pièce jointe (texte vide).
    if (!value && !blocks.length) return 'empty';
    // Le prompt RÉELLEMENT envoyé est mémorisé avec la bulle : « Réessayer »
    // rejouera ce tour-là, marqueurs de pièces jointes compris.
    var prompt = _blobbyAttachmentPromptText(value, blocks);
    var msgOpts = { sendText: prompt };
    if (blocks.length) msgOpts.attachments = blocks;
    Blobby._addChatMessage(box, 'user', value, msgOpts);
    // VISION : les images du message COURANT partent en parties de contenu
    // (`_blobbyMultimodalContent`), et SEULEMENT elles — l'historique relu par
    // le modèle (`_getRecentChatMessages`) ne porte que du texte.
    var images = _blobbyImageDataUrls(blocks);
    Blobby._handleChatMessage(box, prompt, images.length ? { images: images } : undefined);
    return 'sent';
}

/**
 * Applique un changement de contrôle venu de la popup en le REJOUANT sur le
 * contrôle réel du panneau : son `onchange` fait le travail (validation,
 * persistance, publication vers le pack, message d'état) et la barre repart à
 * jour vers la popup. Aucune règle métier n'existe côté popup.
 */
function _blobbyMirrorApplyFlag(data) {
    var flag = String((data && data.flag) || '');
    var id = _BLOBBY_MIRROR_FLAG_IDS[flag];
    if (!id) return false;
    var el = document.getElementById(id);
    if (!el) return false;
    if (el.type === 'checkbox') el.checked = !!data.value;
    else el.value = String(data.value === undefined || data.value === null ? '' : data.value);
    try {
        el.dispatchEvent(new Event('change'));
    } catch (e) {
        // Environnement sans constructeur Event (très vieux moteur) : on appelle
        // le gestionnaire directement, même effet.
        if (typeof el.onchange === 'function') el.onchange({ stopPropagation: function () {} });
    }
    _blobbyMirrorPublishForm();
    return true;
}

/** Annulation demandée depuis la popup : exécutée par le moteur, puis resynchronisée. */
function _blobbyMirrorApplyUndo(undoId) {
    var id = (undoId === undefined || undoId === null) ? '' : String(undoId);
    if (!id) return false;
    var box = _blobbyMirrorEls.messages
        || (typeof document !== 'undefined' ? document.getElementById('blobby-chat-msgs') : null);
    Blobby._undoChatAction(box, null, id).then(function () {
        _blobbyMirrorSnapshot(box);
    });
    return true;
}

/** Traite un message entrant de la fenêtre déportée. */
function _blobbyMirrorOnChannelMessage(ev) {
    var data = ev && ev.data;
    if (!data || typeof data !== 'object') return false;
    var box = _blobbyMirrorEls.messages
        || (typeof document !== 'undefined' ? document.getElementById('blobby-chat-msgs') : null);
    switch (data.type) {
        case 'hello':      _blobbyMirrorSnapshot(box); return true;
        case 'send':       return _blobbyChatSubmit(box, data.text);
        case 'flag':       return _blobbyMirrorApplyFlag(data);
        case 'undo':       return _blobbyMirrorApplyUndo(data.id);
        case 'bye':        _blobbyMirror.win = null; return true;
        default:           return false;
    }
}

/**
 * Ouvre (ou ramène) la fenêtre déportée. Retourne { ok, reason } — jamais de
 * fenêtre morte : si le navigateur bloque la popup, on le DIT à l'utilisateur.
 */
function _blobbyOpenMirror(container) {
    if (typeof window === 'undefined' || typeof window.open !== 'function'
        || typeof BroadcastChannel === 'undefined') {
        return { ok: false, reason: 'unsupported' };
    }
    var url = _blobbyMirrorUrl();
    if (!url) return { ok: false, reason: 'unsupported' };
    if (container) _blobbyMirrorEls.messages = container;
    var win = null;
    try { win = window.open(url, 'aih-blobby-chat-mirror', 'width=560,height=720'); }
    catch (e) { win = null; }
    if (!win) return { ok: false, reason: 'blocked' }; // bloqueur de fenêtres
    _blobbyMirror.win = win;
    if (!_blobbyMirror.ch) {
        try {
            var ch = new BroadcastChannel(BLOBBY_MIRROR_CHANNEL);
            // `hello` : la popup signale qu'elle écoute → on lui envoie la
            // feuille + les contrôles + l'historique (BroadcastChannel ne rejoue
            // rien pour un abonné tardif, d'où cet échange plutôt qu'un envoi
            // à l'aveugle). C'est AUSSI le chemin de reconnexion.
            ch.onmessage = _blobbyMirrorOnChannelMessage;
            _blobbyMirror.ch = ch;
        } catch (e) { _blobbyMirror.ch = null; }
    }
    try { if (win.focus) win.focus(); } catch (e) { /* ignore */ }
    return { ok: true, win: win };
}

const Blobby = {
    x: 400,
    y: 300,
    vx: 0,
    vy: 0,
    scale: 1,

    bodyParticles: [],
    _fxParticles: [],
    NUM_PARTICLES: 60,
    GRAVITY: 0.003,
    DAMPING: 0.94,
    REPULSION: 0.4,
    COHESION: 0.04,
    CUT_RADIUS: 50,

    // ── Mode d'agent (étape 2) ────────────────────────────────────────────
    // 'read' (défaut) : lecture seule — les outils de mutation/exécution ne
    // sont ni proposés au LLM (filtrage du schéma) ni exécutés (dispatcher).
    // 'active' : tout, sans confirmation humaine, avec snapshot/undo.
    // L'état vit ICI ; le SEUL changement autorisé passe par setMode()
    // (l'étape 3 branchera le dropdown sur ce point unique).
    mode: "read",
    setMode(mode) {
        // Rejet explicite des valeurs inconnues (pas de normalisation
        // silencieuse : garbage ne doit pas faire basculer actif → read).
        const m = typeof mode === "string" ? mode.trim().toLowerCase() : "";
        if (m !== "read" && m !== "active") {
            console.warn("[Blobby] setMode : mode invalide ignoré :", mode);
            return this.mode;
        }
        if (m !== this.mode) {
            Blobby.mode = m;
            _blobbySaveMode(m);
            console.log("%c🧡 Blobby mode : " + (m === "active" ? "🟠 ACTIF" : "🔵 lecture seule"), "color:#FF8F00;font-weight:bold;");
        }
        return Blobby.mode;
    },
    getMode() { return this.mode === "active" ? "active" : "read"; },
    // ── VISION : cœur PUR du transport multimodal (images du tour courant) ──
    // Exposé parce que ce sont des fonctions PURES (aucun DOM, aucun état) :
    // les tests ciblés les appellent directement, et l'hôte n'a qu'un point
    // d'entrée à connaître. Aucune règle n'est dupliquée ici.
    _vision: {
        content: _blobbyMultimodalContent,        // texte | parties [text, image_url…]
        imageDataUrls: _blobbyImageDataUrls,      // blocs préparés → data URLs
        textOnlyMessages: _blobbyTextOnlyMessages, // repli : parties → texte
        isRejection: _blobbyIsVisionRejection,    // le fournisseur a refusé l'image
    },
    // Consigne de mode injectée dans le prompt LLM (étape 3). Le LLM doit être
    // CONSCIENT de son mode : en Lecture seule il refuse explicitement les
    // mutations (message de refus repris mot pour mot dans bl.mode.readPrompt),
    // en Actif il sait qu'il peut agir via les outils. Source unique : getMode()
    // (jamais un état dupliqué dans l'appelant).
    _modeInstruction() {
        return this.getMode() === "active" ? t("bl.mode.activePrompt") : t("bl.mode.readPrompt");
    },
    _initMode() {
        // Persistance (défaut 'read') : valeur inconnue/corrompue → repli
        // silencieux sur 'read' via normalizeMode (défensif).
        return this.setMode(_blobbyLoadMode("read"));
    },

    // ── Accès shell (nouveau) : barrière orthogonale au mode ────────────────
    // Défaut FALSE. L'autorisation EFFECTIVE n'existe qu'en mode 'active' (le
    // mode est la 1ʳᵉ barrière) : read + shell cochée ⇒ rien ne s'exécute.
    // Persistance : exactement le même mécanisme que le mode (blobbyData),
    // + publication vers le pack local (blobby.json) pour la barrière serveur.
    shellAccess: false,
    setShellAccess(enabled) {
        const v = (enabled === true || enabled === 'true' || enabled === 1 || enabled === '1' || enabled === 'on');
        if (v !== this.shellAccess) {
            Blobby.shellAccess = v;
            _blobbySaveShellAccess(v);
            console.log("%c🧡 Blobby accès shell : " + (v ? "🖥️ AUTORISÉ" : "🚫 désactivé"), "color:#FF8F00;font-weight:bold;");
        }
        // Re-publie systématiquement (idempotent) : l'état serveur reste aligné
        // sur l'UI (aucun faux positif après rechargement).
        _blobbyPublishShellAccess(v);
        return Blobby.shellAccess;
    },
    getShellAccess() { return this.shellAccess === true; },
    /** Autorisation EFFECTIVE : le mode Actif reste la 1ʳᵉ barrière du shell. */
    isShellAllowed() { return this.getMode() === 'active' && this.getShellAccess(); },
    _initShellAccess() {
        // Défaut FALSE (sécurité). Re-publie vers le pack pour aligner la
        // barrière serveur sur l'état réel au chargement.
        Blobby.shellAccess = _blobbyLoadShellAccess(false);
        _blobbyPublishShellAccess(Blobby.shellAccess);
        return Blobby.shellAccess;
    },

    // ── Accès web en lecture (nouveau) : orthogonal au mode ─────────────────
    // Défaut FALSE. Cocher la case autorise l'OUTIL `read_page` (lecture de
    // pages web via le backend AI-Helper) ; le backend applique sa PROPRE
    // barrière (`webRead` du compte), donc cocher ici ne suffit pas si le
    // compte n'a pas l'accès web activé.
    webRead: false,
    setWebRead(enabled) {
        const v = (enabled === true || enabled === 'true' || enabled === 1 || enabled === '1' || enabled === 'on');
        if (v !== Blobby.webRead) {
            Blobby.webRead = v;
            _blobbySaveWebRead(v);
            console.log("%c🧡 Blobby accès web (lecture) : " + (v ? "AUTORISÉ" : "désactivé"), "color:#FF8F00;font-weight:bold;");
        }
        return Blobby.webRead;
    },
    getWebRead() { return this.webRead === true; },
    _initWebRead() {
        Blobby.webRead = _blobbyLoadWebRead(false);
        return Blobby.webRead;
    },

    // ── Accès web en ÉCRITURE (téléchargement) : orthogonal au mode ─────────
    // Défaut FALSE. Cocher autorise l'OUTIL `download_file` ; le PACK applique
    // sa PROPRE barrière (`blobbyWebDownload` dans blobby.json), donc cocher
    // ici ne suffit pas si le pack n'a pas reçu l'autorisation.
    webDownload: false,
    setWebDownload(enabled) {
        const v = (enabled === true || enabled === 'true' || enabled === 1 || enabled === '1' || enabled === 'on');
        if (v !== Blobby.webDownload) {
            Blobby.webDownload = v;
            _blobbySaveWebDownload(v);
            console.log("%c🧡 Blobby téléchargement web : " + (v ? "AUTORISÉ" : "désactivé"), "color:#FF8F00;font-weight:bold;");
        }
        // Re-publication systématique (idempotent) : l'état serveur reste
        // aligné sur l'UI (aucun faux positif après rechargement).
        _blobbyPublishSetting('blobbyWebDownload', v);
        return Blobby.webDownload;
    },
    getWebDownload() { return this.webDownload === true; },
    _initWebDownload() {
        Blobby.webDownload = _blobbyLoadWebDownload(false);
        _blobbyPublishSetting('blobbyWebDownload', Blobby.webDownload);
        return Blobby.webDownload;
    },

    // ── Connaissance des modèles (base de connaissance : VAE / text encoder) ──
    // Défaut VRAI. La case est un opt-out : décocher arrête le scan de fond du
    // pack et retire les deux outils de connaissance. Le pack reste la
    // barrière (il refuse l'outil et n'exécute aucun scan quand le réglage est
    // faux dans blobby.json).
    modelKnowledge: true,
    setModelKnowledge(enabled) {
        const v = (enabled === true || enabled === 'true' || enabled === 1 || enabled === '1' || enabled === 'on');
        if (v !== Blobby.modelKnowledge) {
            Blobby.modelKnowledge = v;
            _blobbySaveModelKnowledge(v);
        }
        // Re-publication systématique (idempotent) : l'état du pack reste aligné.
        _blobbyPublishSetting('blobbyModelKnowledge', v);
        return Blobby.modelKnowledge;
    },
    getModelKnowledge() { return Blobby.modelKnowledge !== false; },
    _initModelKnowledge() {
        Blobby.modelKnowledge = _blobbyLoadModelKnowledge(true);
        _blobbyPublishSetting('blobbyModelKnowledge', Blobby.modelKnowledge);
        return Blobby.modelKnowledge;
    },

    // ── Destination des téléchargements : enum persisté + publié ─────────────
    downloadDir: 'input',
    setDownloadDir(dir) {
        const v = _blobbySaveDownloadDir(dir);
        Blobby.downloadDir = v;
        _blobbyPublishSetting('blobbyDownloadDir', v);
        return v;
    },
    getDownloadDir() { return this.downloadDir === 'downloads' ? 'downloads' : 'input'; },
    _initDownloadDir() {
        Blobby.downloadDir = _blobbyLoadDownloadDir('input');
        _blobbyPublishSetting('blobbyDownloadDir', Blobby.downloadDir);
        return Blobby.downloadDir;
    },

    mood: "happy",
    moodTimer: 0,
    mouthOpen: 0,
    targetMouthOpen: 0,

    organX: 400,
    organY: 300,
    organVx: 0,
    organVy: 0,

    mouseX: 0,
    mouseY: 0,
    mousePX: 0,
    mousePY: 0,
    mouseActive: false,

    blinkTimer: 0,
    isBlinking: false,
    blinkFrame: 0,
    BLINK_DURATION: 8,

    followMouse: false,
    isDragging: false,
    dragPrevX: 0, dragPrevY: 0,
    throwVx: 0, throwVy: 0,
    dragDistance: 0,
    time: 0,
    nodeBounceCooldown: 0,

    // ── Apparence (surchargeable via localStorage) ──
    bodyAlpha: 1.0,
    brainAlpha: 1.0,
    brainSize: 1.0,
    eyeY: 6,        // decalage Y des yeux depuis le centre
    eyeSpread: 15,   // ecartement horizontal des yeux
    eyeScale: 1.0,   // taille des yeux
    mouthY: 22,      // decalage Y de la bouche
    mouthScale: 1.0, // taille de la bouche
    colors: {         // couleurs par humeur
        happy: '#FF8F00',
        surprised: '#E65100',
        sleepy: '#43A047',
        _default: '#FF8F00'
    },

    visibleArea: null,
    _offscreen: null,
    _octx: null,

    _active: false,
    _canvas: null,
    _lastTime: 0,
    _animInterval: null,
    _origDraw: null,
    _origMD: null,
    _origMM: null,
    _origMU: null,
    _contextHandler: null,

    _loadAppearance() {
        try {
            var a = _blobbyLoadAppearance({});
            var oldParticles = this.NUM_PARTICLES;
            if (a.numParticles) this.NUM_PARTICLES = a.numParticles;
            if (a.bodyAlpha !== undefined) this.bodyAlpha = a.bodyAlpha;
            if (a.brainAlpha !== undefined) this.brainAlpha = a.brainAlpha;
            if (a.brainSize !== undefined) this.brainSize = a.brainSize;
            if (a.eyeY !== undefined) this.eyeY = a.eyeY;
            if (a.eyeSpread !== undefined) this.eyeSpread = a.eyeSpread;
            if (a.eyeScale !== undefined) this.eyeScale = a.eyeScale;
            if (a.mouthY !== undefined) this.mouthY = a.mouthY;
            if (a.mouthScale !== undefined) this.mouthScale = a.mouthScale;
            if (a.colors) {
                for (var k in a.colors) {
                    if (a.colors.hasOwnProperty(k)) this.colors[k] = a.colors[k];
                }
            }
            if (this.NUM_PARTICLES !== oldParticles) {
                this.initParticles();
            }
        } catch {}
    },

    init(canvas) {
        this._canvas = canvas;
        this.x = 400;
        this.y = 300;
        this.organX = this.x;
        this.organY = this.y;
        this.blinkTimer = 60 + Math.random() * 120;
        // Charger les settings depuis le serveur (si disponible)
        _blobbyLoadFromServer();
        this._loadAppearance();
        this.initParticles();

        this._offscreen = document.createElement('canvas');
        this._octx = this._offscreen.getContext('2d');

        this._origDraw = canvas.onDrawForeground;
        this._origMD = canvas.processMouseDown;
        this._origMM = canvas.processMouseMove;
        this._origMU = canvas.processMouseUp;

        // Handler DOM pour le clic droit, independant de Litegraph
        var _self = this;
        this._contextHandler = function(e) {
            if (!_self._active) return;
            // Convertir les coordonnées ecran → graph (inverser zoom/pan)
            var rect = canvas.canvas.getBoundingClientRect();
            var mx = (e.clientX - rect.left) / canvas.ds_scale + canvas.ds_translate[0];
            var my = (e.clientY - rect.top) / canvas.ds_scale + canvas.ds_translate[1];
            if (_self.hitTest(mx, my)) {
                e.preventDefault();
                e.stopPropagation();
                _self._openChatModal();
                _self.mood = "happy"; _self.moodTimer = 0;
                for (var i = 0; i < 3; i++) _self.addParticle(_self.x + (Math.random() - 0.5) * 20, _self.y + (Math.random() - 0.5) * 20, "sparkle");
            }
        };
        canvas.canvas.addEventListener('contextmenu', this._contextHandler);
    },

    initParticles() {
        this.bodyParticles = [];
        const count = this.NUM_PARTICLES;
        for (let i = 0; i < count; i++) {
            const angle = Math.random() * Math.PI * 2;
            const r = Math.random() * 30;
            this.bodyParticles.push({
                x: this.x + Math.cos(angle) * r,
                y: this.y + Math.sin(angle) * r,
                vx: (Math.random() - 0.5) * 2,
                vy: (Math.random() - 0.5) * 2,
                radius: 16 + (Math.random() - 0.5) * 4
            });
        }
    },

    activate() {
        if (this._active) return;
        this._active = true;

        const canvas = this._canvas;
        if (!canvas) return;

        
        var _self = this;
        canvas.onDrawForeground = (ctx, visibleArea) => {
            if (_self._origDraw) {
                try { _self._origDraw.apply(canvas, arguments); }
                catch (e) { console.error("[Blobby] Erreur origDraw:", e); }
            }
            try {
                var now = performance.now();
                var dt = _self._lastTime ? Math.min((now - _self._lastTime) / 1000, 0.1) : (1 / 60);
                _self._lastTime = now;
                let mouseGraph = null;
                if (canvas.graph_mouse) {
                    mouseGraph = [canvas.graph_mouse[0], canvas.graph_mouse[1]];
                }
                const currentVisibleArea = canvas.visible_area || visibleArea;
                const app = window.app || window.comfyAPI?.app?.app;
                _self.update(dt, app?.graph?.nodes, mouseGraph, currentVisibleArea);
                _self.draw(ctx);
            } catch (e) {
                console.error("[Blobby] Erreur draw:", e);
            }
        };

        canvas.processMouseDown = (e) => {
            if (this._origMD) this._origMD.apply(canvas, arguments);
        };

        canvas.processMouseMove = (e) => {
            if (this._origMM) this._origMM.apply(canvas, arguments);
        };

        canvas.processMouseUp = (e) => {
            if (this._origMU) this._origMU.apply(canvas, arguments);
        };

        // Blobby vit en autonomie via setInterval (separe du rAF de ComfyUI)
        var fps = this._getFpsSetting();
        this._startAnimationInterval(fps);

        console.log("%c🧡 Blobby activé !", "font-size: 16px; color: #FF8F00; font-weight: bold;");
    },

    deactivate() {
        if (!this._active) return;
        this._active = false;

        const canvas = this._canvas;
        if (!canvas) return;

        canvas.onDrawForeground = this._origDraw || null;
        canvas.processMouseDown = this._origMD || null;
        canvas.processMouseMove = this._origMM || null;
        canvas.processMouseUp = this._origMU || null;

        // Nettoyer le handler contextmenu
        if (this._contextHandler && canvas.canvas) {
            canvas.canvas.removeEventListener('contextmenu', this._contextHandler);
            this._contextHandler = null;
        }

        // Nettoyer l'intervalle d'animation
        if (this._animInterval) {
            clearInterval(this._animInterval);
            this._animInterval = null;
        }

        if (canvas.setDirty) canvas.setDirty(true, true);
        console.log("%c🧡 Blobby désactivé.", "font-size: 14px; color: #888;");
    },

    isActive() { return this._active; },

    _getFpsSetting() {
        return _blobbyLoadFps(30);
    },

    _saveFpsSetting(fps) {
        _blobbySaveFps(fps);
    },

    _startAnimationInterval(fps) {
        if (this._animInterval) {
            clearInterval(this._animInterval);
            this._animInterval = null;
        }
        if (!fps || fps <= 0) return;
        var intervalMs = Math.round(1000 / fps);
        var canvas = this._canvas;
        var _self = this;
        this._animInterval = setInterval(function() {
            if (!_self._active) return;
            if (canvas.setDirty) canvas.setDirty(true, true);
        }, intervalMs);
    },

    _restartAnimationInterval(fps) {
        this._saveFpsSetting(fps);
        this._startAnimationInterval(fps);
    },

    _getGM(canvas) {
        return canvas.graph_mouse ? [canvas.graph_mouse[0], canvas.graph_mouse[1]] : null;
    },

    update(deltaTime, nodes, mousePosGraph, visibleArea) {
        this.time += deltaTime;
        this.moodTimer += deltaTime;
        this.visibleArea = visibleArea;

        if (this.moodTimer > 5 + Math.random() * 8) {
            const moods = ["happy", "happy", "happy", "surprised", "sleepy", "happy"];
            this.mood = moods[Math.floor(Math.random() * moods.length)];
            this.moodTimer = 0;
        }

        if (mousePosGraph) {
            this.mousePX = this.mouseX;
            this.mousePY = this.mouseY;
            this.mouseX = mousePosGraph[0];
            this.mouseY = mousePosGraph[1];
            this.mouseActive = true;
        } else {
            this.mouseActive = false;
        }

        if (visibleArea) {
            const [vx, vy, vw, vh] = visibleArea;
            const cvx = vx + vw / 2, cvy = vy + vh / 2;
            const dx = cvx - this.x, dy = cvy - this.y;
            const dist = Math.hypot(dx, dy);
            const maxDist = Math.min(vw, vh) * 0.35;
            if (dist > maxDist && dist > 0.1) {
                const pull = (dist - maxDist) / dist * 0.03;
                this.x += dx * pull;
                this.y += dy * pull;
            }
        }

        this.updateParticlePhysics();
        this.updateNodeCollision(nodes);
        this.updateOrganPosition(deltaTime);

        if (this.isDragging && mousePosGraph) {
            const dx = mousePosGraph[0] - this.x;
            const dy = mousePosGraph[1] - this.y;
            this.x = mousePosGraph[0];
            this.y = mousePosGraph[1];
            for (const p of this.bodyParticles) { p.x += dx; p.y += dy; }
            this.throwVx = dx / deltaTime;
            this.throwVy = dy / deltaTime;
            this.dragPrevX = this.x;
            this.dragPrevY = this.y;
            this.dragDistance += Math.hypot(dx, dy);
        }

        if (!this.isDragging) {
            this.x += this.vx * deltaTime * 60;
            this.y += this.vy * deltaTime * 60;
            this.vx *= Math.pow(0.995, deltaTime * 60);
            this.vy *= Math.pow(0.995, deltaTime * 60);
            if (Math.random() < 0.015 * deltaTime * 60) {
                this.vx += (Math.random() - 0.5) * 1.2 * deltaTime * 60;
                this.vy += (Math.random() - 0.5) * 1.2 * deltaTime * 60;
            }
            const speed = Math.hypot(this.vx, this.vy);
            if (speed > 5) { this.vx = (this.vx / speed) * 5; this.vy = (this.vy / speed) * 5; }
            if (this.mood === "sleepy") { this.vx *= Math.pow(0.97, deltaTime * 60); this.vy *= Math.pow(0.97, deltaTime * 60); }

            if (this.mouseActive && this.followMouse) {
                const dx = this.mouseX - this.x;
                const dy = this.mouseY - this.y;
                const dist = Math.hypot(dx, dy);
                if (dist > 10) {
                    this.vx += (dx / dist) * 0.3 * deltaTime * 60;
                    this.vy += (dy / dist) * 0.3 * deltaTime * 60;
                }
            }
        }

        this.targetMouthOpen = this.mood === "surprised" ? 0.8 :
            this.mood === "sleepy" ? 0.1 :
                this.mood === "happy" ? 0.3 + Math.sin(this.time * 2) * 0.15 : 0.3;
        this.mouthOpen += (this.targetMouthOpen - this.mouthOpen) * 0.1 * deltaTime * 60;

        this.blinkTimer += deltaTime * 60;
        if (!this.isBlinking && this.blinkTimer > 120 + Math.random() * 180) {
            this.isBlinking = true;
            this.blinkFrame = 0;
        }
        if (this.isBlinking) {
            this.blinkFrame++;
            if (this.blinkFrame >= this.BLINK_DURATION) {
                this.isBlinking = false;
                this.blinkTimer = 0;
            }
        }

        this.updateParticles(deltaTime);
        if (this.mood === "sleepy" && Math.random() < 0.03) {
            this.addParticle(this.x - 15, this.y - 25, "zzz");
        }
    },

    updateParticlePhysics() {
        const cx = this.x, cy = this.y;
        const numP = this.bodyParticles.length;

        for (const p of this.bodyParticles) {
            const dx = cx - p.x, dy = cy - p.y;
            const dist = Math.hypot(dx, dy);
            if (dist > 0.1) {
                const force = dist * this.GRAVITY;
                p.vx += (dx / dist) * force;
                p.vy += (dy / dist) * force;
            }
            p.vx *= this.DAMPING;
            p.vy *= this.DAMPING;
        }

        for (let i = 0; i < numP; i++) {
            const p1 = this.bodyParticles[i];
            for (let j = i + 1; j < numP; j++) {
                const p2 = this.bodyParticles[j];
                const dx = p2.x - p1.x, dy = p2.y - p1.y;
                const dist = Math.hypot(dx, dy);
                const minDist = p1.radius + p2.radius - 8;
                if (dist > 0.1) {
                    if (dist < minDist) {
                        const force = (minDist - dist) / minDist * this.REPULSION;
                        const fx = (dx / dist) * force, fy = (dy / dist) * force;
                        p1.vx -= fx; p1.vy -= fy;
                        p2.vx += fx; p2.vy += fy;
                    } else if (dist < minDist * 2.2) {
                        const force = (dist - minDist) / minDist * this.COHESION;
                        const fx = (dx / dist) * force, fy = (dy / dist) * force;
                        p1.vx += fx; p1.vy += fy;
                        p2.vx -= fx; p2.vy -= fy;
                    }
                }
            }
        }

        if (this.mouseActive) {
            const sdx = this.mouseX - this.mousePX;
            const sdy = this.mouseY - this.mousePY;
            const segLen = Math.hypot(sdx, sdy);
            if (segLen > 3) {
                const nx = -sdy / segLen, ny = sdx / segLen;
                for (const p of this.bodyParticles) {
                    let t = ((p.x - this.mousePX) * sdx + (p.y - this.mousePY) * sdy) / (segLen * segLen);
                    t = Math.max(0, Math.min(1, t));
                    const projX = this.mousePX + t * sdx, projY = this.mousePY + t * sdy;
                    const distToSeg = Math.hypot(p.x - projX, p.y - projY);
                    if (distToSeg < this.CUT_RADIUS) {
                        const cross = sdx * (p.y - this.mousePY) - sdy * (p.x - this.mousePX);
                        const side = cross >= 0 ? 1 : -1;
                        const intensity = (1 - distToSeg / this.CUT_RADIUS);
                        const push = Math.min(segLen * 0.16, 12) * intensity;
                        p.vx += nx * side * push;
                        p.vy += ny * side * push;
                    }
                }
            }
        }

        let minX = -10000, maxX = 10000, minY = -10000, maxY = 10000;
        if (this.visibleArea && this.visibleArea.length === 4) {
            const [vx, vy, vw, vh] = this.visibleArea;
            if (vw > 100 && vh > 100) { minX = vx; maxX = vx + vw; minY = vy; maxY = vy + vh; }
        }

        for (const p of this.bodyParticles) {
            if (isNaN(p.x) || isNaN(p.y) || isNaN(p.vx) || isNaN(p.vy) || !isFinite(p.x) || !isFinite(p.y)) {
                p.x = cx + (Math.random() - 0.5) * 10;
                p.y = cy + (Math.random() - 0.5) * 10;
                p.vx = 0; p.vy = 0;
                continue;
            }
            p.x += p.vx; p.y += p.vy;
            const pr = p.radius;
            if (p.x < minX + pr) { p.x = minX + pr; p.vx *= -0.5; }
            if (p.x > maxX - pr) { p.x = maxX - pr; p.vx *= -0.5; }
            if (p.y < minY + pr) { p.y = minY + pr; p.vy *= -0.5; }
            if (p.y > maxY - pr) { p.y = maxY - pr; p.vy *= -0.5; }
        }
    },

    updateNodeCollision(nodes) {
        if (!nodes) return;
        function getNodeBounds(node) {
            if (typeof node.getBounding === 'function') {
                try {
                    var bbox = node.getBounding();
                    if (bbox && bbox.length === 4) return { x: bbox[0], y: bbox[1], w: bbox[2], h: bbox[3] };
                } catch {}
            }
            // Le titre de la node est dessine au-dessus de node.pos
            // On remonte le Y de la hauteur du titre pour couvrir le titre
            var titleH = window.LiteGraph?.NODE_TITLE_HEIGHT || 30;
            return { x: node.pos[0], y: node.pos[1] - titleH, w: node.size[0], h: node.size[1] + titleH };
        }

        if (!this.isDragging) {
            for (const node of nodes) {
                var b = getNodeBounds(node);
                const nx = b.x, ny = b.y, nw = b.w, nh = b.h;
                const isInside = (this.x >= nx && this.x <= nx + nw && this.y >= ny && this.y <= ny + nh);
                if (isInside) {
                    const dl = this.x - nx, dr = (nx + nw) - this.x;
                    const dt = this.y - ny, db = (ny + nh) - this.y;
                    const minDist = Math.min(dl, dr, dt, db);
                    if (minDist === dl) { this.x = nx - 30; this.vx = -1.5; }
                    else if (minDist === dr) { this.x = nx + nw + 30; this.vx = 1.5; }
                    else if (minDist === dt) { this.y = ny - 30; this.vy = -1.5; }
                    else { this.y = ny + nh + 30; this.vy = 1.5; }
                }
            }
        }

        for (const p of this.bodyParticles) {
            if (isNaN(p.x) || isNaN(p.y)) continue;
            for (const node of nodes) {
                var b = getNodeBounds(node);
                const nx = b.x, ny = b.y, nw = b.w, nh = b.h, pr = p.radius;
                const isInside = (p.x >= nx && p.x <= nx + nw && p.y >= ny && p.y <= ny + nh);
                if (isInside) {
                    const dl = p.x - nx, dr = (nx + nw) - p.x;
                    const dt = p.y - ny, db = (ny + nh) - p.y;
                    const minDist = Math.min(dl, dr, dt, db);
                    if (minDist === dl) { p.x = nx - pr; p.vx = -Math.abs(p.vx) * 0.6 - 1.5; }
                    else if (minDist === dr) { p.x = nx + nw + pr; p.vx = Math.abs(p.vx) * 0.6 + 1.5; }
                    else if (minDist === dt) { p.y = ny - pr; p.vy = -Math.abs(p.vy) * 0.6 - 1.5; }
                    else { p.y = ny + nh + pr; p.vy = Math.abs(p.vy) * 0.6 + 1.5; }
                } else {
                    const cx = Math.max(nx, Math.min(p.x, nx + nw));
                    const cy = Math.max(ny, Math.min(p.y, ny + nh));
                    const dx = p.x - cx, dy = p.y - cy;
                    const dist = Math.hypot(dx, dy);
                    if (dist < pr && dist > 0.1) {
                        const force = (pr - dist) / pr * 2.5;
                        p.x += (dx / dist) * force; p.y += (dy / dist) * force;
                        p.vx += (dx / dist) * force * 1.5; p.vy += (dy / dist) * force * 1.5;
                    }
                }
            }
        }

        if (this.nodeBounceCooldown <= 0) {
            for (const p of this.bodyParticles) {
                for (const node of nodes) {
                    var b = getNodeBounds(node);
                    const nx = b.x, ny = b.y, nw = b.w, nh = b.h;
                    if (p.x >= nx && p.x <= nx + nw && p.y >= ny && p.y <= ny + nh) {
                        if (node.comfyClass?.includes("KSampler")) {
                            this.mood = "surprised"; this.moodTimer = 0;
                        }
                        this.nodeBounceCooldown = 0.3;
                        break;
                    }
                }
            }
        }
        this.nodeBounceCooldown = Math.max(0, this.nodeBounceCooldown - 0.016);
    },

    updateOrganPosition(deltaTime) {
        let sx = 0, sy = 0, validCount = 0;
        for (const p of this.bodyParticles) {
            if (!isNaN(p.x) && !isNaN(p.y)) { sx += p.x; sy += p.y; validCount++; }
        }
        if (validCount === 0) return;
        const comX = sx / validCount, comY = sy / validCount;
        const dx = comX - this.organX, dy = comY - this.organY;
        this.organVx += dx * 0.08 * deltaTime * 60; this.organVy += dy * 0.08 * deltaTime * 60;
        this.organVx *= Math.pow(0.78, deltaTime * 60); this.organVy *= Math.pow(0.78, deltaTime * 60);
        this.organX += this.organVx; this.organY += this.organVy;
    },

    draw(ctx) {
        const zoom = Math.max(0.01, this._canvas?.ds_scale || 1);
        ctx.save();
        ctx.translate(this.x, this.y);
        ctx.scale(1 / zoom, 1 / zoom);
        const s = this.scale || 1;
        const ox = this.organX - this.x, oy = this.organY - this.y;
        this.drawGooeyBody(ctx, s);
        this.drawBrain(ctx, ox, oy, s);
        this.drawEyes(ctx, ox, oy, s);
        this.drawMouth(ctx, ox, oy, s);
        this.drawParticles(ctx);
        ctx.restore();
    },

    drawGooeyBody(ctx, s) {
        const particles = this.bodyParticles;
        if (particles.length === 0) return;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of particles) {
            if (isNaN(p.x) || isNaN(p.y)) continue;
            const lx = p.x - this.x, ly = p.y - this.y, r = p.radius;
            if (lx - r < minX) minX = lx - r;
            if (ly - r < minY) minY = ly - r;
            if (lx + r > maxX) maxX = lx + r;
            if (ly + r > maxY) maxY = ly + r;
        }
        const pad = 30;
        let bw = Math.ceil(maxX - minX + pad * 2);
        let bh = Math.ceil(maxY - minY + pad * 2);
        const MAX_SIZE = 800;
        if (bw > MAX_SIZE) bw = MAX_SIZE;
        if (bh > MAX_SIZE) bh = MAX_SIZE;
        if (bw < 2 || bh < 2 || !isFinite(bw) || !isFinite(bh)) {
            this.drawFallbackBody(ctx, s);
            return;
        }
        try {
            const oc = this._offscreen, octx = this._octx;
            oc.width = bw; oc.height = bh;
            octx.clearRect(0, 0, bw, bh);
            for (const p of particles) {
                if (isNaN(p.x) || isNaN(p.y)) continue;
                const lx = p.x - this.x - minX + pad, ly = p.y - this.y - minY + pad;
                const grad = octx.createRadialGradient(lx, ly, 0, lx, ly, p.radius);
                grad.addColorStop(0, "rgba(255,255,255,1)");
                grad.addColorStop(0.5, "rgba(255,255,255,0.9)");
                grad.addColorStop(0.85, "rgba(255,255,255,0.3)");
                grad.addColorStop(1, "rgba(255,255,255,0)");
                octx.fillStyle = grad;
                octx.beginPath(); octx.arc(lx, ly, p.radius, 0, Math.PI * 2); octx.fill();
            }
            octx.filter = "blur(6px)";
            octx.drawImage(oc, 0, 0);
            octx.filter = "none";
            const bodyColor = this.getBodyColor();
            octx.save();
            octx.globalCompositeOperation = "source-in";
            octx.fillStyle = bodyColor;
            octx.fillRect(0, 0, bw, bh);
            octx.restore();
            ctx.globalAlpha = this.bodyAlpha;
            ctx.drawImage(oc, minX - pad, minY - pad);
            ctx.globalAlpha = 1;
        } catch (e) {
            this.drawFallbackBody(ctx, s);
        }
    },

    drawFallbackBody(ctx, s) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(0, 0, 32 * s, 0, Math.PI * 2);
        ctx.fillStyle = this.getBodyColor();
        ctx.globalAlpha = 0.6;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = "rgba(0,0,0,0.15)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
    },

    getBodyColor() {
        return this.colors[this.mood] || this.colors._default;
    },

    drawBrain(ctx, ox, oy, s) {
        ctx.save();
        ctx.globalAlpha = this.brainAlpha;
        const pulse = 1 + Math.sin(this.time * 4) * 0.03;
        ctx.translate(ox, oy - 18 * s);
        ctx.scale(pulse, pulse);
        ctx.scale(this.brainSize, this.brainSize);
        ctx.fillStyle = "#ff4da6";
        ctx.beginPath();
        ctx.arc(-7 * s, -4 * s, 10 * s, 0, Math.PI * 2);
        ctx.arc(-3 * s, -11 * s, 8 * s, 0, Math.PI * 2);
        ctx.arc(-8 * s, 4 * s, 7 * s, 0, Math.PI * 2);
        ctx.arc(7 * s, -4 * s, 10 * s, 0, Math.PI * 2);
        ctx.arc(3 * s, -11 * s, 8 * s, 0, Math.PI * 2);
        ctx.arc(8 * s, 4 * s, 7 * s, 0, Math.PI * 2);
        ctx.arc(0, 6 * s, 6 * s, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#9d004b";
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(0, -18 * s); ctx.lineTo(0, 6 * s);
        ctx.arc(-5 * s, -5 * s, 4 * s, Math.PI, Math.PI * 2.5);
        ctx.moveTo(-9 * s, 3 * s); ctx.quadraticCurveTo(-5 * s, 5 * s, -1 * s, 2 * s);
        ctx.arc(5 * s, -5 * s, 4 * s, 0, Math.PI * 1.5);
        ctx.moveTo(9 * s, 3 * s); ctx.quadraticCurveTo(5 * s, 5 * s, 1 * s, 2 * s);
        ctx.stroke();
        ctx.restore();
    },

    drawEyes(ctx, ox, oy, s) {
        var es = this.eyeScale;
        var eY = this.eyeY;
        var eSpr = this.eyeSpread;
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 2.5 * es;
        ctx.lineCap = "round";
        // Les sourcils suivent la position des yeux (eyeY)
        const leftEyeX = ox - eSpr * s * es, rightEyeX = ox + eSpr * s * es;
        var eyeCenterY = oy + eY * s * es;
        var browY = eyeCenterY - 12 * s * es;  // toujours 12px au-dessus de l'oeil
        ctx.beginPath();
        if (this.mood === "surprised") {
            ctx.moveTo(leftEyeX - 8 * s * es, browY - 3 * s * es);
            ctx.quadraticCurveTo(leftEyeX, browY - 8 * s * es, leftEyeX + 6 * s * es, browY - 5 * s * es);
            ctx.moveTo(rightEyeX + 8 * s * es, browY - 3 * s * es);
            ctx.quadraticCurveTo(rightEyeX, browY - 8 * s * es, rightEyeX - 6 * s * es, browY - 5 * s * es);
        } else if (this.mood === "sleepy") {
            ctx.moveTo(leftEyeX - 7 * s * es, browY + 2 * s * es); ctx.lineTo(leftEyeX + 7 * s * es, browY + 2 * s * es);
            ctx.moveTo(rightEyeX - 7 * s * es, browY + 2 * s * es); ctx.lineTo(rightEyeX + 7 * s * es, browY + 2 * s * es);
        } else {
            ctx.arc(leftEyeX, browY + 2 * s * es, 7 * s * es, Math.PI * 1.15, Math.PI * 1.85);
            ctx.moveTo(rightEyeX - 7 * s * es, browY + 2 * s * es);
            ctx.arc(rightEyeX, browY + 2 * s * es, 7 * s * es, Math.PI * 1.15, Math.PI * 1.85);
        }
        ctx.stroke();

        const drawOneEye = (ex) => {
            const eyeX = ox + ex, eyeY = oy + eY * s * es;
            const angle = Math.atan2(this.mouseY - (this.y + eyeY), this.mouseX - (this.x + eyeX));
            const lookDist = Math.min(5 * s * es, Math.hypot(this.mouseX - (this.x + eyeX), this.mouseY - (this.y + eyeY)) * 0.02);
            const pupilX = eyeX + Math.cos(angle) * lookDist;
            const pupilY = eyeY + Math.sin(angle) * lookDist;
            if (this.isBlinking) {
                ctx.strokeStyle = "#0f172a"; ctx.lineWidth = 3;
                ctx.beginPath(); ctx.moveTo(eyeX - 9 * s * es, eyeY); ctx.quadraticCurveTo(eyeX, eyeY + 3 * s * es, eyeX + 9 * s * es, eyeY); ctx.stroke();
                return;
            }
            const scleraR = (this.mood === "surprised" ? 11 : 9) * s * es;
            ctx.fillStyle = "#ffffff";
            ctx.beginPath(); ctx.arc(eyeX, eyeY, scleraR, 0, Math.PI * 2); ctx.fill();
            ctx.strokeStyle = "rgba(0,0,0,0.2)"; ctx.lineWidth = 1; ctx.stroke();
            const pupilR = (this.mood === "surprised" ? 3 : 4.5) * s * es;
            ctx.fillStyle = "#0f172a";
            ctx.beginPath(); ctx.arc(pupilX, pupilY, pupilR, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = "#ffffff";
            ctx.beginPath(); ctx.arc(pupilX - pupilR * 0.3, pupilY - pupilR * 0.3, pupilR * 0.35, 0, Math.PI * 2); ctx.fill();
        };
        drawOneEye(-eSpr * s * es); drawOneEye(eSpr * s * es);
    },

    drawMouth(ctx, ox, oy, s) {
        var mY = this.mouthY;
        var mS = this.mouthScale;
        const mouthY = oy + mY * s * mS, mouthW = (10 + this.mouthOpen * 6) * s * mS;
        if (this.mood === "surprised" && this.mouthOpen > 0.3) {
            ctx.beginPath(); ctx.ellipse(ox, mouthY, 6 * s * mS, (3 + this.mouthOpen * 6) * s * mS, 0, 0, Math.PI * 2);
            ctx.fillStyle = "#5D4037"; ctx.fill();
            ctx.beginPath(); ctx.ellipse(ox, mouthY + s * mS, 4 * s * mS, (1 + this.mouthOpen * 4) * s * mS, 0, 0, Math.PI * 2);
            ctx.fillStyle = "#D32F2F"; ctx.fill();
        } else if (this.mood === "sleepy") {
            ctx.beginPath(); ctx.ellipse(ox, mouthY, 2 * s * mS, 1.5 * s * mS, 0, 0, Math.PI * 2);
            ctx.fillStyle = "#5D4037"; ctx.fill();
        } else {
            ctx.beginPath(); ctx.arc(ox, mouthY - 2 * s, mouthW, 0.1, Math.PI - 0.1);
            ctx.strokeStyle = "#5D4037"; ctx.lineWidth = 2 * s; ctx.lineCap = "round"; ctx.stroke();
        }
    },

    addParticle(x, y, type) {
        this._fxParticles = this._fxParticles || [];
        this._fxParticles.push({
            x, y, vx: (Math.random() - 0.5) * 0.5, vy: -0.3 - Math.random() * 0.5,
            life: 1, decay: 0.008 + Math.random() * 0.005, size: 3 + Math.random() * 4,
            type: type || "bubble", hue: 30 + Math.random() * 20
        });
    },

    updateParticles(dt) {
        const arr = this._fxParticles || [];
        for (let i = arr.length - 1; i >= 0; i--) {
            const p = arr[i];
            p.x += p.vx; p.y += p.vy;
            p.life -= p.decay;
            if (p.life <= 0) arr.splice(i, 1);
        }
    },

    drawParticles(ctx) {
        const arr = this._fxParticles || [];
        for (const p of arr) {
            const lx = p.x - this.x, ly = p.y - this.y;
            if (p.type === "zzz") {
                ctx.save();
                ctx.font = `${12 + (1 - p.life) * 8}px serif`;
                ctx.fillStyle = `rgba(100, 200, 100, ${p.life * 0.6})`;
                ctx.fillText("z", lx, ly);
                ctx.restore();
            } else {
                ctx.beginPath(); ctx.arc(lx, ly, p.size * p.life, 0, Math.PI * 2);
                ctx.fillStyle = `hsla(${p.hue}, 80%, 70%, ${p.life * 0.5})`;
                ctx.fill();
            }
        }
    },

    hitTest(mx, my) {
        for (const p of this.bodyParticles) {
            const dx = mx - p.x, dy = my - p.y;
            if (dx * dx + dy * dy < (p.radius * 2.5) ** 2) return true;
        }
        return false;
    },

    onMouseDown(pos) {
        if (this.hitTest(pos[0], pos[1])) {
            this._openChatModal();
            this.mood = "happy"; this.moodTimer = 0;
            for (let i = 0; i < 3; i++) this.addParticle(this.x + (Math.random() - 0.5) * 20, this.y + (Math.random() - 0.5) * 20, "sparkle");
            return true;
        }
        return false;
    },

    onMouseMove(pos) {},

    onMouseUp() {},

// ─── Chat modal ────────────────────────────────────────────────

    _openChatSettings() {
        // Ouvrir la modale AIH et switcher sur l'onglet Blobby
        var aihModal = document.getElementById('modal-user-settings');
        if (aihModal) {
            aihModal.classList.remove('hidden');
            aihModal.classList.add('flex');
            var blobbyTab = aihModal.querySelector('[data-tab="blobby"]');
            if (blobbyTab) switchSettingsTab('blobby', blobbyTab);
            return;
        }
        // Fallback : si la modale AIH n'existe pas, on crée la notre via v2
        var existing = document.querySelector('.blobby-chat-settings');
        if (existing) { existing.style.display = 'flex'; return; }

        var _self = this;

        // Tabs
        var tabsBar = document.createElement('div');
        Object.assign(tabsBar.style, {
            display: 'flex', borderBottom: '1px solid #333', background: '#1a1a1e', flexShrink: '0',
        });

        var tabNames = ['provider', 'appearance'];
        var tabLabels = { provider: t("bl.general"), appearance: t("bl.appearance") };
        var tabContent = document.createElement('div');
        Object.assign(tabContent.style, { padding: '14px', overflowY: 'auto', flex: '1', display: 'flex', flexDirection: 'column', gap: '12px' });

        function switchTab(name) {
            tabsBar.querySelectorAll('.bcs-tab').forEach(function(b) { b.style.borderBottom = '2px solid transparent'; b.style.color = '#888'; });
            var btn = document.getElementById('bcs-tab-' + name);
            if (btn) { btn.style.borderBottom = '2px solid #FF8F00'; btn.style.color = '#fff'; }
            document.querySelectorAll('.bcs-tab-content').forEach(function(d) { d.style.display = 'none'; });
            var el = document.getElementById('bcs-content-' + name);
            if (el) el.style.display = 'flex';
        }

        tabNames.forEach(function(name) {
            var btn = document.createElement('button');
            btn.id = 'bcs-tab-' + name;
            btn.className = 'bcs-tab';
            btn.textContent = tabLabels[name];
            Object.assign(btn.style, {
                flex: '1', padding: '8px 12px', border: 'none', cursor: 'pointer',
                background: 'transparent', fontSize: '12px', transition: 'all 0.15s',
                borderBottom: '2px solid transparent', color: '#888',
            });
            btn.onclick = function() { switchTab(name); };
            tabsBar.appendChild(btn);
        });

        // ── Tab Provider ──
        var provContent = document.createElement('div');
        provContent.id = 'bcs-content-provider';
        provContent.className = 'bcs-tab-content';
        Object.assign(provContent.style, { display: 'flex', flexDirection: 'column', gap: '12px' });

        var pLabel = document.createElement('label');
        pLabel.textContent = t("bl.providerLLM");
        Object.assign(pLabel.style, { fontSize: '12px', color: '#94a3b8', fontWeight: '600' });

        var select = document.createElement('select');
        select.id = 'blobby-chat-preset';
        Object.assign(select.style, {
            width: '100%', padding: '8px 10px', borderRadius: '6px',
            border: '1px solid #555', background: '#1a1a1e', color: '#fff',
            fontSize: '12px', outline: 'none',
        });
        select.innerHTML = '<option value="">' + t("bl.loading") + '</option>';

        (async function() {
            try {
                var cfg = {};
                try { cfg = JSON.parse(localStorage.getItem('AIH_config')) || {}; } catch {}
                var baseUrl = _blobbyGetBackendUrl();
                if (!baseUrl) {
                    select.innerHTML = '<option value="">' + t("bl.serverNotConfigured") + '</option>';
                    return;
                }
                var savedPreset = cfg.blobbyPreset || '';
                var presets;
                try {
                    presets = await remoteGet(baseUrl + '/api/presets');
                } catch (err) {
                    select.innerHTML = '<option value="">' + t("bl.loadError") + '</option>';
                    return;
                }
                select.innerHTML = '<option value="">' + t("bl.providerLLMPlaceholder") + '</option>';
                presets.forEach(function(p) {
                    var opt = document.createElement('option');
                    opt.value = p.id;
                    opt.textContent = p.name + (p.is_global ? ' 🌐' : '') + (p.is_client_side ? ' 🖥️' : '');
                    if (String(p.id) === String(savedPreset)) opt.selected = true;
                    select.appendChild(opt);
                });
            } catch (e) { select.innerHTML = '<option value="">' + t("bl.errorPrefix") + ' ' + (e.message || '') + '</option>'; }
        })();

        select.onchange = function() {
            try {
                var cfg = JSON.parse(localStorage.getItem('AIH_config')) || {};
                cfg.blobbyPreset = select.value;
                localStorage.setItem('AIH_config', JSON.stringify(cfg));
            } catch {}
        };

        var pNote = document.createElement('p');
        pNote.textContent = t("bl.providerNote");
        Object.assign(pNote.style, { fontSize: '11px', color: '#64748b', lineHeight: '1.4', margin: '0' });

        provContent.appendChild(pLabel);
        provContent.appendChild(select);
        provContent.appendChild(pNote);

        // ── FPS Control ──
        var fpsSeparator = document.createElement('hr');
        Object.assign(fpsSeparator.style, { border: 'none', borderTop: '1px solid #333', margin: '4px 0' });
        provContent.appendChild(fpsSeparator);

        var fpsLabel = document.createElement('label');
        fpsLabel.textContent = t("bl.animationFps");
        Object.assign(fpsLabel.style, { fontSize: '12px', color: '#94a3b8', fontWeight: '600' });

        // Lire la valeur sauvegardee
        var savedFps = 30;
        try {
            var cfg = JSON.parse(localStorage.getItem('AIH_config')) || {};
            savedFps = parseInt(cfg.blobbyFps) || 30;
        } catch {}

        var fpsContainer = document.createElement('div');
        Object.assign(fpsContainer.style, { display: 'flex', alignItems: 'center', gap: '10px' });

        var fpsRange = document.createElement('input');
        fpsRange.type = 'range';
        fpsRange.id = 'blobby-fps-range';
        Object.assign(fpsRange.style, { flex: '1', accentColor: '#FF8F00' });
        fpsRange.min = 0;
        fpsRange.max = 165;
        fpsRange.step = 5;
        fpsRange.value = savedFps;

        var fpsValue = document.createElement('span');
        fpsValue.id = 'blobby-fps-value';
        fpsValue.textContent = savedFps > 0 ? t("bl.fps", { fps: savedFps }) : t("bl.off");
        Object.assign(fpsValue.style, { fontSize: '12px', color: '#e2e8f0', minWidth: '45px', textAlign: 'right', fontWeight: '600' });

        fpsRange.oninput = function() {
            var v = parseInt(this.value) || 0;
            fpsValue.textContent = v > 0 ? t("bl.fps", { fps: v }) : t("bl.off");
            _self._saveFpsSetting(v);
            _self._restartAnimationInterval(v);
        };

        var fpsNote = document.createElement('p');
        fpsNote.textContent = t("bl.fpsNote");
        Object.assign(fpsNote.style, { fontSize: '11px', color: '#64748b', lineHeight: '1.4', margin: '0' });

        fpsContainer.appendChild(fpsRange);
        fpsContainer.appendChild(fpsValue);
        provContent.appendChild(fpsLabel);
        provContent.appendChild(fpsContainer);
        provContent.appendChild(fpsNote);

        // ── Tab Caractere ──
        // ── Tab Apparence ──
        var appContent = document.createElement('div');
        appContent.id = 'bcs-content-appearance';
        appContent.className = 'bcs-tab-content';
        Object.assign(appContent.style, { display: 'none', flexDirection: 'column', gap: '12px' });

        // Helper pour creer un slider
        function makeSlider(label, id, min, max, step, val, suffix, onChange) {
            var row = document.createElement('div');
            var lbl = document.createElement('label');
            lbl.textContent = label;
            Object.assign(lbl.style, { fontSize: '11px', color: '#94a3b8', fontWeight: '600' });
            var cont = document.createElement('div');
            Object.assign(cont.style, { display: 'flex', alignItems: 'center', gap: '8px' });
            var input = document.createElement('input');
            input.type = 'range';
            input.id = id;
            Object.assign(input.style, { flex: '1', accentColor: '#FF8F00' });
            input.min = min; input.max = max; input.step = step; input.value = val;
            var valSpan = document.createElement('span');
            valSpan.textContent = val + (suffix || '');
            Object.assign(valSpan.style, { fontSize: '11px', color: '#e2e8f0', minWidth: '35px', textAlign: 'right' });
            input.oninput = function() {
                var v = parseFloat(this.value);
                valSpan.textContent = v + (suffix || '');
                if (onChange) onChange(v);
            };
            cont.appendChild(input);
            cont.appendChild(valSpan);
            row.appendChild(lbl);
            row.appendChild(cont);
            return row;
        }

        // Helper pour creer un color picker
        function makeColorPicker(label, color, onChange) {
            var row = document.createElement('div');
            Object.assign(row.style, { display: 'flex', alignItems: 'center', gap: '8px' });
            var lbl = document.createElement('span');
            lbl.textContent = label;
            Object.assign(lbl.style, { fontSize: '11px', color: '#94a3b8', flex: '1' });
            var input = document.createElement('input');
            input.type = 'color';
            input.id = 'bapp-color-' + label.replace(/[^a-z]/gi,'').toLowerCase();
            input.value = color;
            Object.assign(input.style, { width: '32px', height: '24px', padding: '0', border: 'none', borderRadius: '4px', cursor: 'pointer', background: 'transparent' });
            input.oninput = function() { if (onChange) onChange(this.value); };
            row.appendChild(lbl);
            row.appendChild(input);
            return row;
        }

        var _saveAppearance = function() {
            try {
                var a = {};
                a.numParticles = parseInt(document.getElementById('bapp-particles')?.value) || 60;
                a.bodyAlpha = (parseFloat(document.getElementById('bapp-body-alpha')?.value) || 100) / 100;
                a.brainAlpha = (parseFloat(document.getElementById('bapp-brain-alpha')?.value) || 100) / 100;
                a.brainSize = parseFloat(document.getElementById('bapp-brain-size')?.value) || 1;
                a.eyeY = parseFloat(document.getElementById('bapp-eye-y')?.value) || 6;
                a.eyeSpread = parseFloat(document.getElementById('bapp-eye-spread')?.value) || 15;
                a.eyeScale = parseFloat(document.getElementById('bapp-eye-scale')?.value) || 1;
                a.mouthY = parseFloat(document.getElementById('bapp-mouth-y')?.value) || 22;
                a.mouthScale = parseFloat(document.getElementById('bapp-mouth-scale')?.value) || 1;
                a.colors = {};
                ['happy','surprised','sleepy','_default'].forEach(function(k) {
                    var el = document.getElementById('bapp-color-' + k);
                    if (el) a.colors[k] = el.value;
                });
                _blobbySaveAppearance(a);
                _self._loadAppearance();
            } catch {}
        };

        function _onAppChange() { _saveAppearance(); }

        // Charger valeurs actuelles
        var _app = _blobbyLoadAppearance({});

        appContent.appendChild(makeSlider(t("bl.particles"), 'bapp-particles', 10, 120, 5, _app.numParticles || 60, '', _onAppChange));

        var sep1 = document.createElement('hr');
        Object.assign(sep1.style, { border: 'none', borderTop: '1px solid #333', margin: '4px 0' });
        appContent.appendChild(sep1);

        var secLabel = document.createElement('span');
        secLabel.textContent = t("bl.transparencies");
        Object.assign(secLabel.style, { fontSize: '11px', color: '#64748b', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px' });
        appContent.appendChild(secLabel);
        appContent.appendChild(makeSlider(t("bl.body"), 'bapp-body-alpha', 0, 100, 5, Math.round((_app.bodyAlpha || 1) * 100), '%', function(v) { _onAppChange(); }));
        appContent.appendChild(makeSlider(t("bl.brain"), 'bapp-brain-alpha', 0, 100, 5, Math.round((_app.brainAlpha || 1) * 100), '%', _onAppChange));

        var sep2 = document.createElement('hr');
        Object.assign(sep2.style, { border: 'none', borderTop: '1px solid #333', margin: '4px 0' });
        appContent.appendChild(sep2);

        var secLabel2 = document.createElement('span');
        secLabel2.textContent = t("bl.eyes");
        Object.assign(secLabel2.style, { fontSize: '11px', color: '#64748b', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px' });
        appContent.appendChild(secLabel2);
        appContent.appendChild(makeSlider(t("bl.height"), 'bapp-eye-y', -20, 30, 1, _app.eyeY || 6, '', _onAppChange));
        appContent.appendChild(makeSlider(t("bl.spacing"), 'bapp-eye-spread', 5, 40, 1, _app.eyeSpread || 15, '', _onAppChange));
        appContent.appendChild(makeSlider(t("bl.size"), 'bapp-eye-scale', 0.2, 3, 0.1, _app.eyeScale || 1, '', _onAppChange));

        var sep3 = document.createElement('hr');
        Object.assign(sep3.style, { border: 'none', borderTop: '1px solid #333', margin: '4px 0' });
        appContent.appendChild(sep3);

        var secLabel3 = document.createElement('span');
        secLabel3.textContent = t("bl.mouth");
        Object.assign(secLabel3.style, { fontSize: '11px', color: '#64748b', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px' });
        appContent.appendChild(secLabel3);
        appContent.appendChild(makeSlider(t("bl.height"), 'bapp-mouth-y', 10, 40, 1, _app.mouthY || 22, '', _onAppChange));
        appContent.appendChild(makeSlider(t("bl.size"), 'bapp-mouth-scale', 0.2, 3, 0.1, _app.mouthScale || 1, '', _onAppChange));

        var sep4 = document.createElement('hr');
        Object.assign(sep4.style, { border: 'none', borderTop: '1px solid #333', margin: '4px 0' });
        appContent.appendChild(sep4);

        var secLabel4 = document.createElement('span');
        secLabel4.textContent = t("bl.brain");
        Object.assign(secLabel4.style, { fontSize: '11px', color: '#64748b', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px' });
        appContent.appendChild(secLabel4);
        appContent.appendChild(makeSlider(t("bl.size"), 'bapp-brain-size', 0.2, 3, 0.1, _app.brainSize || 1, '', _onAppChange));

        var sep5 = document.createElement('hr');
        Object.assign(sep5.style, { border: 'none', borderTop: '1px solid #333', margin: '4px 0' });
        appContent.appendChild(sep5);

        var secLabel5 = document.createElement('span');
        secLabel5.textContent = t("bl.colorsByMood");
        Object.assign(secLabel5.style, { fontSize: '11px', color: '#64748b', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '1px' });
        appContent.appendChild(secLabel5);

        var moods = [
            { key: 'happy', label: t("bl.moodHappy") },
            { key: 'surprised', label: t("bl.moodSurprised") },
            { key: 'sleepy', label: t("bl.moodSleepy") },
            { key: '_default', label: t("bl.moodNeutral") },
        ];
        moods.forEach(function(m) {
            var curColors = _app.colors || {};
            var c = curColors[m.key] || Blobby.colors[m.key] || '#FF8F00';
            // On remplace makeColorPicker pour controler l'id
            var row = document.createElement('div');
            Object.assign(row.style, { display: 'flex', alignItems: 'center', gap: '8px' });
            var lbl = document.createElement('span');
            lbl.textContent = m.label;
            Object.assign(lbl.style, { fontSize: '11px', color: '#94a3b8', flex: '1' });
            var input = document.createElement('input');
            input.type = 'color';
            input.id = 'bapp-color-' + m.key;
            input.value = c;
            Object.assign(input.style, { width: '32px', height: '24px', padding: '0', border: 'none', borderRadius: '4px', cursor: 'pointer', background: 'transparent' });
            input.oninput = function() { _onAppChange(); };
            row.appendChild(lbl);
            row.appendChild(input);
            appContent.appendChild(row);
        });

        tabContent.appendChild(provContent);
        tabContent.appendChild(appContent);

        // ── Body wrapper pour la v2 (tabsBar + tabContent) ──
        var bodyWrapper = document.createElement('div');
        Object.assign(bodyWrapper.style, {
            display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden',
        });
        tabsBar.style.flexShrink = '0';
        bodyWrapper.appendChild(tabsBar);
        tabContent.style.flex = '1';
        tabContent.style.overflowY = 'auto';
        bodyWrapper.appendChild(tabContent);

        // ── Créer la modale via v2 ──
        var m = window.aihOpenModalV2({
            title: t("bl.settingsTitle"),
            content: bodyWrapper,
            width: '380px',
            minWidth: '300px',
            minHeight: '200px',
            maxWidth: '90vw',
            maxHeight: '80vh',
            className: 'blobby-chat-settings',
            resizable: false,
            draggable: true,
            closeOnEscape: true,
        });
        // Supprimer le padding par défaut du body v2 car on gère le layout nous-mêmes
        m.body.style.padding = '0';
        // Zoom de contenu via --aih-zoom-factor (posé sur le body par AIH.Dialog).
        m.body.style.zoom = 'var(--aih-zoom-factor, 1)';

        // Activer le premier onglet
        switchTab('provider');
    },

    getCharacter: function() {
        // La personnalite evolue via le systeme memoire, pas par edition manuelle
        // L'ADN de base est le point de depart, les souvenirs l'enrichissent
        return _blobbyDefaultCharacter;
    },

    _saveChatHistory() {
        var msgs = document.getElementById('blobby-chat-msgs');
        if (!msgs) return;
        var history = [];
        msgs.querySelectorAll('.blobby-msg').forEach(function(el) {
            if (el.dataset.role === 'action') {
                // Les boutons « Annuler » ne sont vivants que pour la session
                // courante (la pile undo n'est pas persistée) : on ne stocke
                // pas leur HTML mort. On persiste le libellé BRUT + le compteur
                // ×N → la restauration re-rend les puces groupées à l'identique
                // (idempotent) ; msg.undo garde le caractère non fusionnable
                // d'une mutation restaurée.
                var entry = {
                    role: 'action',
                    text: (el.dataset.actionLabel !== undefined)
                        ? el.dataset.actionLabel
                        : _blobbyActionRawLabel((el.querySelector('.blobby-action-label') || el).textContent || ''),
                };
                var c = parseInt(el.dataset.actionCount, 10);
                if (isFinite(c) && c >= 2) entry.count = c;
                if (_blobbyChipHasUndo(el)) entry.undo = true;
                history.push(entry);
                return;
            }
            history.push({ role: el.dataset.role, text: el.innerHTML });
        });
        if (history.length > 50) history = history.slice(-50);
        // Double écriture : `chatHistory` reste le MIROIR de la discussion
        // active (compatibilité harnais + sync existante), et l'index des
        // discussions est la source de vérité.
        _blobbySaveChatHistory(history);
        this._blobbyCommitDiscussionMsgs(history);
    },

    // Persiste les messages du fil courant dans la discussion ACTIVE : la crée
    // si nécessaire (titre dérivé du premier message utilisateur), puis
    // resynchronise updatedAt/messageCount. Les 50 derniers messages sont
    // déjà garantis par l'appelant.
    _blobbyCommitDiscussionMsgs(history) {
        try {
            var msgs = Array.isArray(history) ? history.slice() : [];
            var index = _blobbyLoadDiscussions();
            var active = HolafDiscussions.getActive(index);
            if (!active) {
                var firstUser = '';
                for (var i = 0; i < msgs.length; i++) {
                    if (msgs[i] && msgs[i].role === 'user') { firstUser = msgs[i].text || ''; break; }
                }
                var res = HolafDiscussions.addDiscussion(index, {
                    title: HolafDiscussions.deriveTitle(firstUser) || t('bl.discussions.new'),
                    msgs: msgs,
                });
                HolafDiscussions.setActive(index, res.item.id);
            } else {
                active.msgs = msgs;
                HolafDiscussions.touchDiscussion(index, active.id, { messageCount: msgs.length });
            }
            _blobbySaveDiscussions(index);
        } catch (e) {}
    },

    _openChatModal() {
        // Si deja ouverte, la ramener au premier plan. Selecteur sur la classe
        // RÉELLE de la modale v2 (AIH.Dialog pose `blobby-chat-modal` sur son
        // élément racine `.aih-dialog-root`) — l'ancien `.aih-modal` (modale v1)
        // ne matchait plus en production : chaque openChat empilait une NOUVELLE
        // modale + un 2ᵉ #blobby-chat-msgs, et le 🗑 (qui cible le 1er id)
        // effaçait la mauvaise fenêtre.
        var existing = document.querySelector('.blobby-chat-modal');
        if (existing) {
            existing.querySelector('.blobby-chat-input')?.focus();
            return;
        }

        // Restaurer la position/taille/opacite sauvegardees (ancien système AIH_config)
        var savedState = {};
        try { var scfg = JSON.parse(localStorage.getItem('AIH_config')) || {}; savedState = scfg.blobbyChatState || {}; } catch {}

        // ── Migration : ancien AIH_config.blobbyChatState → store unifié ──
        // Convertit x/y (y = distance au bas du viewport) /w/h/alpha. Ne s'exécute
        // qu'une seule fois, si `aih:blobby-chat` n'existe pas encore dans
        // `aih_window_rects`. La transparence (alpha) est persistée à part.
        try {
            var unifiedStore = JSON.parse(localStorage.getItem('aih_window_rects') || '{}');
            if (!unifiedStore['aih:blobby-chat'] && (savedState.w !== undefined || savedState.x !== undefined)) {
                var mw = savedState.w || 360;
                var mh = savedState.h || 420;
                var left = (typeof savedState.x === 'number') ? savedState.x : Math.max(20, (window.innerWidth - mw) / 2);
                var top = (typeof savedState.y === 'number')
                    ? (window.innerHeight - savedState.y - mh)
                    : Math.max(20, (window.innerHeight - mh) / 3);
                saveWindowRect('aih:blobby-chat', {
                    left: Math.round(left),
                    top: Math.round(top),
                    width: Math.round(mw),
                    height: Math.round(mh),
                });
            }
        } catch {}

        // Transparence persistée à part (alpha non inclus dans le schéma rect)
        var savedAlpha = (function () {
            try {
                var a = parseInt(localStorage.getItem('aih:blobby-chat-alpha'), 10);
                if (!isNaN(a)) return a;
            } catch {}
            return (savedState.alpha || 100);
        })();


        var _self = this;

        // ── Contenu interne : mode + messages + ctx + input ──
        var bodyWrapper = document.createElement('div');
        Object.assign(bodyWrapper.style, {
            display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden',
        });

        // ── Barre de mode (étape 3) : 🔵 Lecture seule / 🟠 Actif ──
        // Première barre du corps, juste sous le header ; PAS de badge séparé
        // (décision utilisateur) — la barre EST l'indicateur d'état et sa
        // bordure basse change de couleur (bleu read / orange active).
        // Source d'état unique : Blobby.getMode() ; tout changement passe par
        // Blobby.setMode() (validation + persistance + enforcement).
        _blobbyEnsureChatCSS();
        var modeBar = document.createElement('div');
        modeBar.id = 'blobby-chat-modebar';
        modeBar.className = 'blobby-chat-modebar';
        var modeBarLabel = document.createElement('label');
        modeBarLabel.className = 'blobby-chat-mode-label';
        modeBarLabel.setAttribute('for', 'blobby-chat-mode-select');
        modeBarLabel.textContent = t('bl.mode.label');
        var modeSelect = document.createElement('select');
        modeSelect.id = 'blobby-chat-mode-select';
        modeSelect.className = 'blobby-chat-mode-select';
        var optReadBody = document.createElement('option');
        optReadBody.value = 'read';
        optReadBody.textContent = t('bl.mode.read'); // 🔵 Lecture seule
        var optActiveBody = document.createElement('option');
        optActiveBody.value = 'active';
        optActiveBody.textContent = t('bl.mode.active'); // 🟠 Actif
        modeSelect.appendChild(optReadBody);
        modeSelect.appendChild(optActiveBody);
        // ── Case « Autoriser l'accès au shell » (à côté du sélecteur de mode) ──
        // Défaut décochée ; l'autorisation effective n'existe qu'en mode Actif.
        // Le titre porte l'avertissement (exécution réelle de commandes).
        var shellWrap = document.createElement('label');
        shellWrap.id = 'blobby-chat-shell';
        shellWrap.className = 'blobby-chat-shell';
        shellWrap.setAttribute('for', 'blobby-chat-shell-checkbox');
        var shellCheck = document.createElement('input');
        shellCheck.type = 'checkbox';
        shellCheck.id = 'blobby-chat-shell-checkbox';
        shellCheck.className = 'blobby-chat-shell-check';
        var shellText = document.createElement('span');
        shellText.textContent = t('bl.shell.label');
        shellWrap.appendChild(shellCheck);
        shellWrap.appendChild(shellText);
        function _syncShellBar() {
            // Reflète TOUJOURS l'état persisté réel (jamais un état tenté).
            var mode = _self.getMode();
            var on = _self.getShellAccess();
            var effective = _self.isShellAllowed();
            shellCheck.checked = on;
            shellWrap.title = (mode === 'active') ? t('bl.shell.tooltip') : (t('bl.shell.tooltip') + ' — ' + t('bl.shell.needsActive'));
            shellCheck.setAttribute('aria-label', t('bl.shell.tooltip'));
            shellWrap.classList.toggle('blobby-shell-on', effective);
            shellWrap.classList.toggle('blobby-shell-off', !effective);
        }
        function _syncModeBar() {
            // Reflète TOUJOURS l'état réellement APPLIQUÉ (jamais l'état tenté) :
            // une valeur inconnue serait rejetée par setMode, le <select> ne
            // doit pas afficher un mode qui n'est pas actif.
            var applied = _self.getMode();
            modeSelect.value = applied;
            modeSelect.title = t('bl.mode.tooltip');
            modeBar.classList.toggle('blobby-mode-read', applied === 'read');
            modeBar.classList.toggle('blobby-mode-active', applied === 'active');
            // Le mode est la 1ʳᵉ barrière : changer de mode re-rend l'état shell effectif.
            _syncShellBar();
        }
        modeSelect.onchange = function(e) {
            e.stopPropagation();
            var prev = _self.getMode();
            // setMode est la SEULE fenêtre de changement : il valide et persiste.
            var applied = _self.setMode(modeSelect.value);
            _syncModeBar();
            if (applied !== prev) {
                // Le nouveau mode prend effet au prochain tour. Un tour déjà en
                // cours conserve la consigne construite à son démarrage mais
                // reste borné par l'enforcement live du dispatcher (aucune
                // mutation possible si on repasse en Lecture seule en cours de
                // route) — la boucle n'est jamais cassée, au pire les tool_calls
                // suivants sont refusés proprement.
                _self._addChatMessage(messages, 'system', t('bl.mode.switched', { mode: applied === 'active' ? t('bl.mode.active') : t('bl.mode.read') }));
            }
        };
        shellCheck.onchange = function(e) {
            e.stopPropagation();
            // setShellAccess est la SEULE fenêtre de changement : il valide,
            // persiste (blobbyData) et publie vers le pack (blobby.json).
            var applied = _self.setShellAccess(shellCheck.checked);
            _syncShellBar();
            var mode = _self.getMode();
            // TOAST (et non fil) : la barre affiche DÉJÀ l'état effectif de la
            // case (coche + couleur + infobulle + valeur persistée). L'ancienne
            // ligne système revenait après rechargement sans plus rien dire.
            // L'avertissement garde 7 s (activer le shell est sensible).
            if (applied && mode === 'active') {
                _blobbyNotify(messages, t('bl.shell.enabled'), 'warning', 7000);
            } else if (applied) {
                _blobbyNotify(messages, t('bl.shell.needsActive'), 'warning', 7000);
            } else {
                _blobbyNotify(messages, t('bl.shell.disabled'), 'info');
            }
        };
        _syncModeBar();
        modeBar.appendChild(modeBarLabel);
        modeBar.appendChild(modeSelect);
        modeBar.appendChild(shellWrap);

        // ── Case « Accès web (lecture de pages) » (à côté de la case shell) ──
        // Défaut DÉCOCHÉE : sans elle, l'outil read_page n'est jamais proposé
        // au LLM et le dispatcher le refuse (web_forbidden). Indépendante du
        // mode : lire une page n'est pas une mutation du graphe.
        var webWrap = document.createElement('label');
        webWrap.id = 'blobby-chat-web';
        webWrap.className = 'blobby-chat-web';
        webWrap.setAttribute('for', 'blobby-chat-web-checkbox');
        var webCheck = document.createElement('input');
        webCheck.type = 'checkbox';
        webCheck.id = 'blobby-chat-web-checkbox';
        webCheck.className = 'blobby-chat-web-check';
        var webText = document.createElement('span');
        webText.textContent = t('bl.web.label');
        webWrap.appendChild(webCheck);
        webWrap.appendChild(webText);
        function _syncWebBar() {
            // Reflète TOUJOURS l'état persisté réel (jamais un état tenté).
            var on = _self.getWebRead();
            webCheck.checked = on;
            webWrap.title = t('bl.web.tooltip');
            webCheck.setAttribute('aria-label', t('bl.web.tooltip'));
            webWrap.classList.toggle('blobby-web-on', on);
            webWrap.classList.toggle('blobby-web-off', !on);
        }
        webCheck.onchange = function(e) {
            e.stopPropagation();
            // setWebRead est la SEULE fenêtre de changement : il valide et persiste.
            var applied = _self.setWebRead(webCheck.checked);
            _syncWebBar();
            // TOAST : confirmation d'un opt-in dont l'état est déjà porté par la
            // case et sa couleur (aucune valeur conversationnelle).
            _blobbyNotify(messages, applied ? t('bl.web.enabled') : t('bl.web.disabled'), 'info');
        };
        _syncWebBar();
        modeBar.appendChild(webWrap);

        // ── Case « Connaissance des modèles » (ACTIVÉE par défaut) ──
        // Opt-out : décocher arrête le scan de fond du pack et retire les outils
        // resolve_model_stack / validate_model_stack. Sans elle, Blobby devine
        // les VAE / text encoders — c'est précisément l'erreur à éviter.
        var knowledgeWrap = document.createElement('label');
        knowledgeWrap.id = 'blobby-chat-knowledge';
        knowledgeWrap.className = 'blobby-chat-knowledge';
        knowledgeWrap.setAttribute('for', 'blobby-chat-knowledge-checkbox');
        var knowledgeCheck = document.createElement('input');
        knowledgeCheck.type = 'checkbox';
        knowledgeCheck.id = 'blobby-chat-knowledge-checkbox';
        knowledgeCheck.className = 'blobby-chat-knowledge-check';
        var knowledgeText = document.createElement('span');
        knowledgeText.textContent = t('bl.knowledge.label');
        knowledgeWrap.appendChild(knowledgeCheck);
        knowledgeWrap.appendChild(knowledgeText);
        function _syncKnowledgeBar() {
            var on = _self.getModelKnowledge();
            knowledgeCheck.checked = on;
            knowledgeWrap.title = t('bl.knowledge.tooltip');
            knowledgeCheck.setAttribute('aria-label', t('bl.knowledge.tooltip'));
            knowledgeWrap.classList.toggle('blobby-knowledge-on', on);
            knowledgeWrap.classList.toggle('blobby-knowledge-off', !on);
        }
        knowledgeCheck.onchange = function(e) {
            e.stopPropagation();
            // setModelKnowledge est la SEULE fenêtre de changement : il valide,
            // persiste (blobbyData) et publie vers le pack (blobby.json).
            var applied = _self.setModelKnowledge(knowledgeCheck.checked);
            _syncKnowledgeBar();
            // TOAST : simple confirmation de case (état déjà visible et persisté).
            _blobbyNotify(messages, applied ? t('bl.knowledge.enabled') : t('bl.knowledge.disabled'), 'info');
        };
        _syncKnowledgeBar();
        modeBar.appendChild(knowledgeWrap);

        // ── Case « Accès web (téléchargement de fichiers) » + DESTINATION ──
        // Défaut DÉCOCHÉE : sans elle, l'outil download_file n'est ni proposé au
        // LLM ni autorisé par le dispatcher (web_forbidden). INDÉPENDANTE de la
        // lecture de pages : télécharger ÉCRIT un fichier sur la machine
        // ComfyUI, donc l'opt-in est distinct. La destination est un ENUM de
        // deux labels serveur (aucun chemin libre).
        var dlWrap = document.createElement('label');
        dlWrap.id = 'blobby-chat-download';
        dlWrap.className = 'blobby-chat-download';
        dlWrap.setAttribute('for', 'blobby-chat-download-checkbox');
        var dlCheck = document.createElement('input');
        dlCheck.type = 'checkbox';
        dlCheck.id = 'blobby-chat-download-checkbox';
        dlCheck.className = 'blobby-chat-download-check';
        var dlText = document.createElement('span');
        dlText.textContent = t('bl.web.downloadLabel');
        dlWrap.appendChild(dlCheck);
        dlWrap.appendChild(dlText);

        var dlDir = document.createElement('select');
        dlDir.id = 'blobby-chat-download-dir';
        dlDir.className = 'blobby-chat-download-dir';
        var dlOptInput = document.createElement('option');
        dlOptInput.value = 'input';
        dlOptInput.textContent = t('bl.web.downloadDir.input');
        var dlOptDownloads = document.createElement('option');
        dlOptDownloads.value = 'downloads';
        dlOptDownloads.textContent = t('bl.web.downloadDir.downloads');
        dlDir.appendChild(dlOptInput);
        dlDir.appendChild(dlOptDownloads);

        function _syncDownloadBar() {
            // Reflète TOUJOURS l'état persisté réel (jamais un état tenté).
            var on = _self.getWebDownload();
            dlCheck.checked = on;
            dlDir.value = _self.getDownloadDir();
            dlDir.disabled = !on;
            dlWrap.title = t('bl.web.downloadTooltip');
            dlCheck.setAttribute('aria-label', t('bl.web.downloadTooltip'));
            dlDir.title = t('bl.web.downloadDir.tooltip');
            dlWrap.classList.toggle('blobby-download-on', on);
            dlWrap.classList.toggle('blobby-download-off', !on);
        }
        dlCheck.onchange = function(e) {
            e.stopPropagation();
            // setWebDownload est la SEULE fenêtre de changement : il valide,
            // persiste et publie vers le pack (blobby.json).
            var applied = _self.setWebDownload(dlCheck.checked);
            _syncDownloadBar();
            // TOAST : confirmation d'opt-in (l'écriture sur disque est réelle,
            // d'où le ton d'avertissement à l'activation) — l'état est déjà
            // affiché par la case et le sélecteur de destination.
            if (applied) {
                _blobbyNotify(messages, t('bl.web.downloadEnabled', { dir: _self.getDownloadDir() }), 'warning', 7000);
            } else {
                _blobbyNotify(messages, t('bl.web.downloadDisabled'), 'info');
            }
        };
        dlDir.onchange = function(e) {
            e.stopPropagation();
            var applied = _self.setDownloadDir(dlDir.value);
            _syncDownloadBar();
            // TOAST : le sélecteur affiche DÉJÀ la destination choisie.
            _blobbyNotify(messages, t('bl.web.downloadDir.changed', { dir: applied }), 'info');
        };
        _syncDownloadBar();
        modeBar.appendChild(dlWrap);
        modeBar.appendChild(dlDir);

        // Messages area
        var messages = document.createElement('div');
        messages.id = 'blobby-chat-msgs';
        Object.assign(messages.style, {
            flex: '1', overflowY: 'auto', padding: '10px 12px',
            display: 'flex', flexDirection: 'column', gap: '8px',
        });

        // HÔTE DE DÉFILEMENT (nouveau) : enveloppe de MÊME taille que la zone de
        // messages et seule POSITIONNÉE (`position: relative`) — c'est le point
        // d'ancrage du bouton « aller en bas ».
        // Deux raisons de ne PAS mettre le bouton DANS `#blobby-chat-msgs` :
        //   1) la fenêtre déportée publie CHAQUE enfant du fil (instantané) : un
        //      bouton s'y retrouverait sans sa feuille de style (parité cassée) ;
        //   2) il compte alors comme une ligne de conversation pour tout code
        //      qui parcourt le fil (`_blobbyLoadChatHistory`, miroir, tests).
        var scrollHost = document.createElement('div');
        Object.assign(scrollHost.style, {
            position: 'relative', display: 'flex', flexDirection: 'column',
            flex: '1', minHeight: '0',
        });
        scrollHost.appendChild(messages);

        // Un seul contrôleur à la fois : une réouverture ne doit pas laisser un
        // ancien jeu d'écouteurs derrière elle.
        _blobbyScrollDestroy();
        _blobbyChatScroll = {
            container: messages,
            ctrl: HolafChatScroll.createScrollController({
                container: messages,
                mount: scrollHost,
                labels: { scrollToBottom: t('bl.scrollToBottom') },
            }),
        };

        // Restaurer l'historique (discussion ACTIVE ; legacy `chatHistory` si
        // l'index des discussions n'existe pas encore — migration à la volée).
        var history = _blobbyLoadActiveMsgs();
        _blobbyRenderHistory(messages, history);

        if (messages.children.length === 0) {
            // Message de bienvenue si aucun historique
            this._addChatMessage(messages, 'blobby', t("bl.welcome"));
        }
        // Ouverture du chat : on se place en bas et on ÉPINGLE le fil (le suivi
        // reprend ensuite la main à chaque croissance).
        _blobbyScrollToBottom(messages);

        // Compteur de tokens : élément #blobby-chat-ctx, monté plus bas DANS la
        // barre d'activité (même ligne que l'indicateur), aligné à droite.
        var ctxBar = document.createElement('div');
        ctxBar.id = 'blobby-chat-ctx';
        // Compteur de tokens : vit DANS la barre d'activité (appendChild plus
        // bas), poussé à DROITE (marginLeft:auto) face au libellé à gauche.
        // Aucun borderTop ici : la barre porte déjà sa bordure supérieure.
        Object.assign(ctxBar.style, {
            padding: '0 0 0 8px', fontSize: '10px', color: '#555',
            textAlign: 'right', flexShrink: '0', userSelect: 'none',
            marginLeft: 'auto', whiteSpace: 'nowrap',
        });
        // Valeur + source initiales : celles du preset sélectionné (GET
        // /api/presets), sinon inconnues → « ? max ». Jamais de repli chiffré.
        ctxBar.dataset.ctxSource = 'unknown';
        function _updateCtxBar() {
            _blobbyUpdateContextBar(messages, ctxBar);
        }
        _updateCtxBar();

        // Point d'entrée pour définir une fenêtre inconnue/estimée : ouvre
        // l'onglet Provider LLM où vit le champ « Contexte (tokens) ».
        ctxBar.onclick = function() {
            if (ctxBar.dataset.ctxSource !== 'unknown' && ctxBar.dataset.ctxSource !== 'family') return;
            if (window.AIHMenu && typeof window.AIHMenu.openSettings === 'function') {
                window.AIHMenu.openSettings('aih-providers');
            } else {
                _self._openChatSettings();
            }
        };

        // Charge le contexte du preset Blobby sélectionné (best-effort) : la
        // barre reste honnête même si l'appel échoue.
        (function _initCtxFromPreset() {
            var presetId = '';
            try { presetId = JSON.parse(localStorage.getItem('AIH_config'))?.blobbyPreset || ''; } catch {}
            var baseUrl = _blobbyGetBackendUrl();
            if (!baseUrl || !presetId) return;
            remoteGet(baseUrl + '/api/presets').then(function(presets) {
                if (!document.body.contains(ctxBar)) return; // modale fermée
                var p = (presets || []).find(function(x) { return String(x.id) === String(presetId); });
                if (p) {
                    ctxBar.dataset.maxCtx = (p.context_length !== null && p.context_length !== undefined && p.context_length !== '')
                        ? String(p.context_length) : '';
                    ctxBar.dataset.ctxSource = p.context_source || 'unknown';
                }
                _updateCtxBar();
            }).catch(function() { /* valeur inconnue conservée */ });
        })();

        // Input area — la ZONE DE SAISIE est portée par la brique
        // `HolafChatComposer` : textarea AUTO-DIMENSIONNÉE (1…6 lignes) + bouton
        // unique ➤/⏹ + TRAY DE PIÈCES JOINTES, et surtout le CONTRAT CLAVIER
        // commun des trois chats (Entrée = envoyer, Maj+Entrée = retour à la
        // ligne, composition IME jamais envoyée).
        // PIÈCES JOINTES : le tray est ACTIVÉ, mais `uploadFile` est LOCAL (lire
        // le fichier, le réduire dans un canvas, rendre une data URL) — aucun
        // réseau, aucun endpoint. C'est la seule voie où le tray ne promet pas
        // une fonction absente : la pièce jointe est vraiment rendue dans le fil
        // et persiste au rechargement. LIMITE : le modèle ne voit pas l'image
        // (il reçoit seulement `[image jointe : nom]`, cf. `_blobbyChatSubmit`).
        // Les CLASSES du pack (`blobby-chat-input`, `blobby-chat-send`,
        // `blobby-chat-stop`) sont conservées : feuille de style partagée avec
        // la fenêtre déportée et publication `inputArea` inchangées.
        var inputArea = document.createElement('div');
        Object.assign(inputArea.style, {
            display: 'flex', gap: '6px', padding: '8px 10px',
            borderTop: '1px solid #333', background: '#2a2a2e',
        });
        var composer = HolafChatComposer.createComposer({
            mount: inputArea,
            // La feuille du chat est la SOURCE UNIQUE (panneau + popup) : la
            // brique n'injecte donc pas la sienne, son CSS est ajouté à
            // `_blobbyChatCssText()`.
            injectStyles: false,
            attachments: true,
            maxFiles: _BLOBBY_ATTACH_MAX_FILES,
            // Garde-fou AVANT préparation (le vrai plafond par type est appliqué
            // par `_blobbyLocalUploadFile`, qui parle des images et du texte).
            maxFileSize: _BLOBBY_ATTACH_RAW_MAX_BYTES,
            uploadFile: _blobbyLocalUploadFile,
            maxRows: 6,
            placeholder: t("bl.inputPlaceholder"),
            sendId: 'blobby-chat-send',
            classNames: {
                input: 'holaf-chat-composer__input blobby-chat-input',
                send: 'holaf-chat-composer__send blobby-chat-send',
                sendStop: 'holaf-chat-composer__send--stop blobby-chat-stop',
            },
            // Libellés (dont ceux du tray de pièces jointes) : SOURCE UNIQUE
            // `_blobbyComposerLabels`, reposée à chaque `_blobbySyncSendBtn`
            // (setLabels remplace l'objet complet).
            labels: _blobbyComposerLabels(),
            // Envoi = _blobbyChatSubmit : MÊME point d'entrée que la fenêtre
            // déportée (aucune duplication de la voie d'envoi). Rendre `false`
            // CONSERVE la saisie : un abandon ne fait pas perdre le texte.
            onSubmit: function (text, attachments) {
                return _blobbyChatSubmit(messages, text, attachments) === 'sent';
            },
            // Bouton ⏹ pendant un tour = abandon du tour courant.
            onStop: function () { _blobbyAbortTurn(); },
        });
        _blobbyComposer = composer;
        var input = composer.input;
        // Le cycle de tour (⏹ Stop) pilote CE bouton via `_blobbySyncSendBtn`
        // (qui délègue à `composer.setBusy`).
        _blobbySyncSendBtn();

        // Barre d'ACTIVITÉ + COMPTEUR (hors zone de défilement) : TOUJOURS
        // affichée. À gauche les points + libellé d'activité (visibles pendant
        // un tour) ; à droite le compteur de tokens. La zone live (role=status)
        // ne porte QUE le libellé d'activité pour ne pas annoncer le compteur.
        // Structure + ARIA portées par la brique `HolafChatStatusLine` (classes
        // du pack conservées, aucune feuille injectée, pas de slot compteur :
        // le compteur est ajouté ci-dessous comme troisième enfant direct).
        var activityBar = HolafChatStatusLine.createStatusLine({
            classNames: _BL_STATUSLINE_CLASSES,
            withCounter: false,
        }).el;
        activityBar.id = 'blobby-chat-activity';
        activityBar.className = 'blobby-chat-activity';
        // Le compteur de tokens rejoint la MÊME ligne (à droite) : il ne vit
        // plus dans/à côté du conteneur des messages et ne peut donc plus le
        // recouvrir. Il reste visible au repos comme pendant un tour.
        activityBar.appendChild(ctxBar);

        bodyWrapper.appendChild(modeBar);
        bodyWrapper.appendChild(scrollHost);
        bodyWrapper.appendChild(activityBar);
        bodyWrapper.appendChild(inputArea);

        // ── Liste des discussions : panneau rendu par la brique HolafDiscussions,
        // SUPERPOSÉ dans bodyWrapper — FRÈRE du fil, JAMAIS enfant de
        // #blobby-chat-msgs (la fenêtre déportée publie chaque enfant du fil ;
        // un panneau publié sans sa feuille de style casserait la parité).
        var discPanelHost = document.createElement('div');
        Object.assign(discPanelHost.style, {
            position: 'absolute', inset: '0', zIndex: '20', display: 'none',
            background: 'rgba(18, 18, 22, 0.98)',
        });
        bodyWrapper.style.position = 'relative';
        bodyWrapper.appendChild(discPanelHost);

        // ── Créer la modale via v2 (store unifié `aih:blobby-chat`) ──
        var m = window.aihOpenModalV2({
            title: t("bl.chatTitle"),
            content: bodyWrapper,
            width: '360px',
            height: '420px',
            minWidth: '280px',
            minHeight: '200px',
            maxWidth: '90vw',
            maxHeight: '85vh',
            className: 'blobby-chat-modal',
            resizable: true,
            draggable: true,
            storageKey: 'aih:blobby-chat',
            persistSize: true,
            persistPos: true,
            closeOnEscape: false, // Le chat a son propre handling via l'input
            onClose: function() {
                // Fermer le chat pendant un tour : on l'abandonne proprement
                // (aucun flux/timer/listener orphelin) avant de perdre le conteneur.
                if (_blobbyTurnActive()) _blobbyAbortTurn();
                // Zone de saisie : écouteurs détachés avant de perdre le nœud.
                if (_blobbyComposer) { try { _blobbyComposer.destroy(); } catch (e) {} }
                _blobbyComposer = null;
                // Suivi du défilement : écouteurs + bouton retirés AVANT de perdre
                // le conteneur (aucun listener orphelin sur un nœud détaché).
                _blobbyScrollDestroy();
                _blobbyMirrorEls.modeBar = null;
                _blobbyMirrorEls.inputArea = null;
                _blobbyMirrorEls.activity = null;
                _blobbyMirrorEls.messages = null;
                try { if (_blobbyMirrorFormObserver) { _blobbyMirrorFormObserver.disconnect(); _blobbyMirrorFormObserver = null; } } catch (e) {}
                // La fenêtre déportée n'a plus de moteur : on le lui DIT (elle
                // passe en « session arrêtée » au lieu de rester muette).
                try { if (_blobbyMirror.ch) _blobbyMirror.ch.postMessage({ type: 'detached' }); } catch (e) {}
                _saveChatState();
            },
        });
        // Supprimer le padding du body v2 (on a notre propre padding dans les enfants)
        m.body.style.padding = '0';
        m.body.style.overflow = 'hidden';
        // Zoom de contenu : le mécanisme unifié pose --aih-zoom-factor sur le body
        // (exclut le header). La propriété CSS `zoom` reflow correctement tout le
        // contenu (même les tailles inline en px) — supporté Chromium/Firefox ≥126.
        m.body.style.zoom = 'var(--aih-zoom-factor, 1)';

        // Transparence (persistée à part, non incluse dans le schéma rect unifié)
        m.modal.style.opacity = (savedAlpha || 100) / 100;

        // SyncDot dans le titre (classe AIH.Dialog : .aih-dialog-title)
        var titleEl = m.header.querySelector('.aih-dialog-title');
        if (titleEl) {
            titleEl.innerHTML = '🧡 <b>Blobby</b>';
            titleEl.style.color = '#FF8F00';
            var syncDot = document.createElement('span');
            syncDot.id = 'blobby-sync-status';
            Object.assign(syncDot.style, { fontSize: '9px', marginLeft: '4px', cursor: 'help' });
            titleEl.appendChild(syncDot);
        }
        setTimeout(function() { _blobbySyncIndicator(); }, 100);

        // ── Header right buttons (groupe AIH.Dialog .aih-dialog-header-right) ──
        var headerRight = (m.headerRight) || m.header.querySelector('.aih-dialog-header-right');
        // Insère les boutons custom AVANT les contrôles standard (zoom −/+, ✕)
        // qui occupent déjà la fin de .aih-dialog-header-right.
        function _appendHeaderBtn(btn) {
            if (!headerRight) return;
            headerRight.insertBefore(btn, headerRight.firstChild);
        }

        // ── Bouton « Fenêtre » : dans la BARRE DE TITRE (demande utilisateur) ──
        // Motif copié du Remote Comparer (js/holaf_remote_comparer.js : un
        // <button> dans le groupe de boutons de la barre de titre, icône SVG
        // décorative, `title` porteur du nom accessible ET des limites,
        // mousedown neutralisé pour ne pas démarrer un drag de fenêtre).
        // Le SVG est écrit ICI (même choix que les boutons flottants du
        // comparateur) et NON via la façade d'icônes : ce fichier figure dans la
        // liste FORBIDDEN_CONSUMERS de js/test_helpers/icon_perimeter.mjs
        // (emoji de protocole assertés par d'autres tests), et cette garde doit
        // rester verte.
        // Ouvre la page MIROIR du pack (même origine) et lui pousse les messages
        // par BroadcastChannel : la popup n'embarque AUCUNE logique de chat (pas
        // de duplication du pont ni du flux). Si le navigateur bloque la popup,
        // on l'écrit en clair dans le fil — jamais une fenêtre morte.
        var mirrorBtn = document.createElement('button');
        mirrorBtn.type = 'button';
        mirrorBtn.id = 'blobby-chat-mirror';
        mirrorBtn.className = 'blobby-chat-mirror';
        // Icône « ouvrir dans une fenêtre » (flèche sortante), décorative :
        // le nom accessible est porté par `title`/`aria-label`.
        mirrorBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none"'
            + ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
            + ' aria-hidden="true" focusable="false"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'
            + '<polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
        // L'infobulle porte TOUJOURS les limites du miroir (aucun envoi depuis
        // la popup, dépendance à l'onglet principal) : c'est le nom accessible.
        mirrorBtn.title = t('bl.mirror.tooltip');
        mirrorBtn.setAttribute('aria-label', t('bl.mirror.tooltip'));
        Object.assign(mirrorBtn.style, {
            background: 'none', border: 'none', color: '#888', cursor: 'pointer',
            padding: '0 4px', display: 'inline-flex', alignItems: 'center',
        });
        mirrorBtn.onmouseenter = () => { mirrorBtn.style.color = '#fff'; };
        mirrorBtn.onmouseleave = () => { mirrorBtn.style.color = '#888'; };
        // Comme les boutons de la barre de titre : aucun début de drag.
        mirrorBtn.onmousedown = (e) => e.stopPropagation();
        mirrorBtn.onclick = function(ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            var opened = _blobbyOpenMirror(messages);
            if (!opened.ok) {
                // TOAST : l'action vient d'échouer (popup bloquée / pas de
                // BroadcastChannel), l'utilisateur a besoin de CE message
                // maintenant ; il n'a aucune valeur conversationnelle et le
                // panneau reste pleinement utilisable.
                _blobbyNotify(messages, opened.reason === 'blocked'
                    ? t('bl.mirror.blocked')
                    : t('bl.mirror.unsupported'), 'error', 9000);
            }
        };
        _appendHeaderBtn(mirrorBtn);

        // ── Bouton « Discussions » (headerRight) : point d'entrée le moins
        // invasif — aucun nouveau slot dans la barre de mode, aucun élément dans
        // le fil (parité miroir intacte). Le panneau est monté au premier
        // ouverture (discPanelHost, frère du fil, ci-dessus).
        var discBtn = document.createElement('button');
        discBtn.type = 'button';
        discBtn.id = 'blobby-chat-discussions';
        discBtn.className = 'blobby-chat-discussions';
        discBtn.textContent = '🗂';
        discBtn.title = t('bl.discussions.tooltip');
        discBtn.setAttribute('aria-label', t('bl.discussions.tooltip'));
        Object.assign(discBtn.style, { background: 'none', border: 'none', color: '#888', cursor: 'pointer', fontSize: '12px', padding: '0 4px' });
        discBtn.onmouseenter = () => { discBtn.style.color = '#fff'; };
        discBtn.onmouseleave = () => { discBtn.style.color = '#888'; };
        discBtn.onmousedown = (e) => e.stopPropagation();
        discBtn.onclick = (e) => { e.stopPropagation(); _blobbyToggleDiscussions(); };
        _appendHeaderBtn(discBtn);

        // ── Logique des discussions (scope _openChatModal : capture `messages`,
        // `_updateCtxBar`, `discPanelHost`, `_self`).
        //
        // DÉCISION actée — bascule PENDANT un tour actif : REFUSÉE (toast).
        // Abandonner le flux en cours compliquerait le teardown de
        // _blobbyLlmStream (watchdog, timers, listeners) pour un bénéfice
        // faible ; le refus est explicite et l'utilisateur garde la main.
        var _discList = null;
        function _blobbyDiscList() {
            if (_discList) return _discList;
            var container = document.createElement('div');
            discPanelHost.appendChild(container);
            _discList = HolafDiscussions.createDiscussionList({
                container: container,
                labels: {
                    panelTitle: t('bl.discussions.title'),
                    new: t('bl.discussions.new'),
                    empty: t('bl.discussions.empty'),
                    rename: t('bl.discussions.rename'),
                    pin: t('bl.discussions.pin'),
                    unpin: t('bl.discussions.unpin'),
                    remove: t('bl.discussions.remove'),
                    removeAll: t('bl.discussions.deleteAll'),
                    messageCount: function (p) { return t('bl.discussions.messageCount', { count: p.count }); },
                    activeTitle: t('bl.discussions.active'),
                },
                onSelect: _blobbySwitchDiscussion,
                onNew: _blobbyNewDiscussion,
                onRename: _blobbyRenameDiscussion,
                onPin: _blobbyTogglePinDiscussion,
                onDelete: _blobbyDeleteDiscussion,
                onDeleteAll: _blobbyDeleteAllDiscussions,
            });
            return _discList;
        }
        // Re-rend le fil de la discussion active (miroir + compteur inclus).
        function _blobbyRenderActiveDisc(index) {
            var active = HolafDiscussions.getActive(index);
            messages.innerHTML = '';
            var msgs = (active && Array.isArray(active.msgs)) ? active.msgs : [];
            _blobbyRenderHistory(messages, msgs);
            // Nouvelle discussion vide : message de bienvenue (jamais de fil vide
            // sans explication).
            if (!msgs.length && typeof Blobby !== 'undefined' && Blobby._addChatMessage) {
                Blobby._addChatMessage(messages, 'blobby', t('bl.welcome'));
            }
            _blobbyScrollToBottom(messages);
            _updateCtxBar();
            _blobbyMirrorSnapshot(messages);
        }
        function _blobbyDiscBusy() {
            if (_blobbyTurnActive && _blobbyTurnActive()) {
                _blobbyNotify(messages, t('bl.discussions.busy'), 'warning');
                return true;
            }
            return false;
        }
        function _blobbySwitchDiscussion(id) {
            if (_blobbyDiscBusy()) return;
            // Persister le fil courant dans sa discussion AVANT de changer.
            _self._saveChatHistory();
            var index = _blobbyLoadDiscussions();
            if (!HolafDiscussions.setActive(index, id)) return;
            _blobbySaveDiscussions(index);
            _blobbyRenderActiveDisc(index);
            var list = _blobbyDiscList();
            list.render(index);
            discPanelHost.style.display = 'none';
        }
        function _blobbyNewDiscussion() {
            if (_blobbyDiscBusy()) return;
            _self._saveChatHistory();
            var index = _blobbyLoadDiscussions();
            var res = HolafDiscussions.addDiscussion(index, { title: t('bl.discussions.new'), msgs: [] });
            HolafDiscussions.setActive(index, res.item.id);
            _blobbySaveDiscussions(index);
            _blobbyRenderActiveDisc(index);
            var list = _blobbyDiscList();
            list.render(index);
            discPanelHost.style.display = 'none';
        }
        function _blobbyRenameDiscussion(id) {
            var index = _blobbyLoadDiscussions();
            var item = null;
            for (var i = 0; i < index.items.length; i++) {
                if (index.items[i].id === id) { item = index.items[i]; break; }
            }
            if (!item) return;
            var A = window.AIH;
            if (!A || typeof A.prompt !== 'function') return;
            Promise.resolve(A.prompt(t('bl.discussions.renameTitle'), '', item.title)).then(function (val) {
                if (val === null || val === undefined) return;
                var idx2 = _blobbyLoadDiscussions();
                var r = HolafDiscussions.renameDiscussion(idx2, id, val);
                if (r.ok) _blobbySaveDiscussions(idx2);
                else if (r.error === 'duplicate') {
                    _blobbyNotify(messages, t('bl.discussions.renameDuplicate'), 'warning');
                }
                _blobbyDiscList().render(idx2);
            });
        }
        function _blobbyTogglePinDiscussion(id) {
            var index = _blobbyLoadDiscussions();
            for (var i = 0; i < index.items.length; i++) {
                if (index.items[i].id === id) { index.items[i].pinned = !index.items[i].pinned; break; }
            }
            _blobbySaveDiscussions(index);
            _blobbyDiscList().render(index);
        }
        async function _blobbyDeleteDiscussion(id) {
            if (_blobbyDiscBusy()) return;
            var index = _blobbyLoadDiscussions();
            var wasActive = index.activeId === id;
            HolafDiscussions.removeDiscussion(index, id);
            if (wasActive) {
                // La discussion supprimée était affichée : basculer sur la plus
                // récente, sinon créer une discussion vide (jamais de fil orphelin).
                var ordered = HolafDiscussions.sortIndex(index);
                if (ordered.length) HolafDiscussions.setActive(index, ordered[0].id);
                else {
                    var res = HolafDiscussions.addDiscussion(index, { title: t('bl.discussions.new'), msgs: [] });
                    HolafDiscussions.setActive(index, res.item.id);
                }
            }
            _blobbySaveDiscussions(index);
            if (wasActive) _blobbyRenderActiveDisc(index);
            _blobbyDiscList().render(index);
        }
        async function _blobbyDeleteAllDiscussions() {
            if (_blobbyDiscBusy()) return;
            // Confirmation DESTRUCTIVE (AIH.Dialog, même chemin que 🗑).
            var ok = await _blobbyConfirmClearChat();
            if (!ok) return;
            var index = HolafDiscussions.createIndex();
            var res = HolafDiscussions.addDiscussion(index, { title: t('bl.discussions.new'), msgs: [] });
            HolafDiscussions.setActive(index, res.item.id);
            _blobbySaveDiscussions(index);
            _blobbySaveChatHistory([]);
            _blobbyRenderActiveDisc(index);
            _blobbyDiscList().render(index);
        }
        function _blobbyToggleDiscussions() {
            var open = discPanelHost.style.display !== 'none';
            if (open) { discPanelHost.style.display = 'none'; return; }
            var list = _blobbyDiscList();
            list.render(_blobbyLoadDiscussions());
            discPanelHost.style.display = 'block';
        }

        // ── Barre de mode (étape 3) : le <select> vit dans le CORPS, en 1er
        // enfant sous le header (design validé) — aucun badge ni contrôle de
        // mode dans le header. Voir la construction de bodyWrapper ci-dessus.

        // Settings button
        var settingsBtn = document.createElement('button');
        settingsBtn.innerHTML = '⚙️';
        Object.assign(settingsBtn.style, { background: 'none', border: 'none', color: '#888', cursor: 'pointer', fontSize: '14px', padding: '0 4px' });
        settingsBtn.onmouseenter = () => settingsBtn.style.color = '#fff';
        settingsBtn.onmouseleave = () => settingsBtn.style.color = '#888';
        settingsBtn.onclick = (e) => { e.stopPropagation(); _self._openChatSettings(); };
        _appendHeaderBtn(settingsBtn);

        // Clear button
        var clearBtn = document.createElement('button');
        clearBtn.textContent = '🗑';
        clearBtn.title = t("bl.clearChat");
        Object.assign(clearBtn.style, { background: 'none', border: 'none', color: '#888', cursor: 'pointer', fontSize: '12px', padding: '0 4px' });
        clearBtn.onmouseenter = () => clearBtn.style.color = '#f87171';
        clearBtn.onmouseleave = () => clearBtn.style.color = '#888';
        clearBtn.onclick = async function(e) {
            e.stopPropagation();
            // Confirmation DESTRUCTIVE (AIH.Dialog) avant tout effet :
            // Annuler / Échap / clic sur le fond → ok=false → AUCUNE suppression
            // (ni locale, ni distante). Seul « Supprimer » poursuit.
            var ok = await _blobbyConfirmClearChat();
            if (!ok) return;
            // Cible la zone de messages de CETTE modale (fermeture sur `messages`),
            // jamais un getElementById global : avec une éventuelle modale
            // résiduelle, le 1er id du document serait le mauvais.
            if (messages) { messages.innerHTML = ''; }
            // Ne vide que la DISCUSSION COURANTE (chatHistory miroir + msgs de
            // l'active) : les autres discussions sont conservées.
            _blobbyClearCurrentDiscussion();
            if (typeof Blobby !== 'undefined' && Blobby._addChatMessage) {
                Blobby._addChatMessage(messages, 'blobby', t("bl.welcome"));
            }
        };
        _appendHeaderBtn(clearBtn);

        // Forget button (confirmation via v2)
        var forgetBtn = document.createElement('button');
        forgetBtn.textContent = '🧹';
        forgetBtn.title = t("bl.forgetMemory");
        Object.assign(forgetBtn.style, { background: 'none', border: 'none', color: '#888', cursor: 'pointer', fontSize: '12px', padding: '0 4px' });
        forgetBtn.onmouseenter = () => forgetBtn.style.color = '#f87171';
        forgetBtn.onmouseleave = () => forgetBtn.style.color = '#888';
        forgetBtn.onclick = async function(e) {
            e.stopPropagation();
            // Confirmation DESTRUCTIVE (AIH.Dialog rouge) avant tout effet :
            // Annuler / Échap / clic sur le fond → confirmed=false → AUCUNE
            // écriture locale et AUCUN POST /api/blobby/memory/forget.
            var confirmed = await _blobbyConfirmForgetAll();
            if (!confirmed) return;
            await _blobbyForgetAll();
            _blobbyMsgCounter = 0;
            // « Oublier » vide la DISCUSSION COURANTE uniquement (décision
            // utilisateur) : la mémoire du compagnon part, les autres
            // discussions sont conservées.
            var msgsEl = document.getElementById('blobby-chat-msgs');
            if (msgsEl) msgsEl.innerHTML = '';
            _blobbyClearCurrentDiscussion();
            _self._addChatMessage(msgsEl, 'system', t("bl.forgotAll"));
        };
        _appendHeaderBtn(forgetBtn);

        // ── Sauvegarde de la transparence (rect géré par le store unifié) ──
        function _saveChatState() {
            try {
                var alpha = parseInt((m.modal.style.opacity || 1) * 100);
                if (isNaN(alpha)) alpha = 100;
                localStorage.setItem('aih:blobby-chat-alpha', String(alpha));
            } catch {}
        }
        // ResizeObserver : sauvegarde la transparence quand l'opacité est ajustée.
        // La taille/position du chat est désormais persistée via aih_window_rects
        // (drag/resize/close de la modale v2 avec storageKey `aih:blobby-chat`).
        var ro = new ResizeObserver(_saveChatState);
        ro.observe(m.modal);

        // ── Éléments publiés à la fenêtre déportée (barre de mode, saisie,
        // activité, fil) : la popup les AFFICHE, elle ne les reconstruit pas.
        // Enregistrés ici, une fois le corps complet, et purgés à la fermeture.
        _blobbyMirrorEls.modeBar = modeBar;
        _blobbyMirrorEls.inputArea = inputArea;
        _blobbyMirrorEls.activity = activityBar;
        _blobbyMirrorEls.messages = messages;
        _blobbyMirrorWatchForm();
        // Fenêtre déportée déjà ouverte (chat fermé puis rouvert) : elle doit
        // reprendre l'historique de CE corps, sinon elle resterait figée.
        if (_blobbyMirror.ch) _blobbyMirrorSnapshot(messages);

        // Focus input
        input.focus();
    },

    _addChatMessage(container, role, text, opts) {
        var self = this;
        var div = null;
        // HTML PRÉ-RENDU par une brique (carte d'erreur) : la bulle l'insère tel
        // quel au lieu de son texte. Jamais une donnée utilisateur : c'est le
        // renderer de la brique qui échappe, et le seul appelant est
        // `_blobbyAddChatError`. Le texte reste passé (secours du miroir).
        var rawHtml = (opts && typeof opts.html === 'string') ? opts.html : '';
        if (role === 'action') {
            // PASTILLE D'OUTIL : l'ÉLÉMENT lui-même vient de la brique
            // HolafChatToolChip (arbre interne + styles de pliage + câblage
            // souris/clavier) ; l'hôte ne garde que SA couleur, son dataset
            // (undoId) et son bouton « Annuler » (`extraButton`).
            div = _blobbyCreateActionChip(text, opts, self, container);
        } else {
            div = document.createElement('div');
            div.className = 'blobby-msg';
            div.dataset.role = role;
            Object.assign(div.style, {
                padding: '6px 10px', borderRadius: '8px', fontSize: '12px',
                lineHeight: '1.4', maxWidth: '85%', wordBreak: 'break-word',
                whiteSpace: 'pre-wrap',
            });
            if (role === 'user') {
                div.style.background = 'var(--aih-accent, #D8700D)';
                div.style.color = '#fff';
                div.style.alignSelf = 'flex-end';
                div.textContent = text;
                // PROMPT EXACT du tour (texte + marqueurs de pièces jointes) :
                // mémorisé hors DOM (WeakMap) pour que « Réessayer » rejoue le
                // MÊME envoi. Jamais persisté : le format `{role, text}` de
                // `_saveChatHistory` est figé.
                if (opts && typeof opts.sendText === 'string' && opts.sendText) {
                    try { _blobbySendStore.set(div, opts.sendText); } catch (e) { /* pas de rejeu */ }
                }
                // PIÈCES JOINTES LOCALES : les blocs (image / fichier, brique
                // `HolafChatBlock`) sont des ENFANTS DE LA BULLE — jamais des
                // frères dans `#blobby-chat-msgs` (la fenêtre déportée publie
                // chaque enfant du fil, et `_saveChatHistory` compte chaque
                // `.blobby-msg` comme une ligne de conversation). Ils partent
                // donc avec la bulle dans l'historique persisté.
                if (opts && Array.isArray(opts.attachments) && opts.attachments.length) {
                    var blocks = _blobbyCreateAttachmentEls(opts.attachments);
                    for (var bi = 0; bi < blocks.length; bi++) div.appendChild(blocks[bi]);
                }
            } else if (role === 'blobby') {
                div.style.background = '#2a2a2e';
                div.style.color = '#e2e8f0';
                div.style.alignSelf = 'flex-start';
                div.style.border = '1px solid #444';
                div.style.whiteSpace = 'normal';
                div.innerHTML = _blobbyMarkdownToHtml(text);
            } else if (role === 'system') {
                div.style.background = 'transparent';
                div.style.color = '#888';
                div.style.alignSelf = 'center';
                div.style.fontSize = '11px';
                if (rawHtml) {
                    div.innerHTML = rawHtml;
                    _blobbyCardBubbleStyles(div);
                } else {
                    div.textContent = text;
                }
            }
        }
        var placed = _blobbyAppendChatEl(container, div);
        // Défilement : un message de l'UTILISATEUR ramène en bas (il vient d'agir) ;
        // tout autre ajout ne déplace le fil que si l'utilisateur y était collé.
        if (role === 'user') _blobbyScrollToBottom(container);
        else _blobbyScrollFollow(container);
        this._saveChatHistory();
        // Mettre a jour la barre de contexte (valeur + source reelles, jamais inventees)
        var ctxBar = document.getElementById('blobby-chat-ctx');
        if (ctxBar) _blobbyUpdateContextBar(container, ctxBar);
        // Fenêtre déportée éventuelle (no-op si fermée) : elle reçoit le HTML
        // DÉJÀ rendu + la façon de le placer (`row`/`chip`/`plain`) décidée ici.
        // `merged` = puce absorbée dans la précédente (×N) : la popup a déjà reçu
        // son remplacement, il ne faut surtout pas l'ajouter une seconde fois.
        if (placed !== 'merged') _blobbyMirrorPublish(role, text, div, placed);
        return div;
    },

    async _undoChatAction(container, btn, undoId) {
        var app = window.app || window.comfyAPI?.app?.app;
        var res = await BlobbyTools.undoSnapshot(undoId, { app: app, t: t });
        if (res && res.ok) {
            // SUCCÈS : reste DANS le fil — c'est la trace d'une mutation
            // réellement annulée (valeur conversationnelle et auditable).
            this._addChatMessage(container, 'system', t("bl.undoDone", { action: (res.data && res.data.action) || '?' }));
        } else {
            // ÉCHEC : TOAST. Rien n'a changé dans le workflow, les boutons undo
            // sont déjà rafraîchis juste après : garder la ligne dans le fil
            // n'ajoutait qu'une ligne morte de plus à l'historique persisté.
            _blobbyNotify(container, t("bl.undoFail", { error: (res && res.error) || '?' }), 'error', 8000);
        }
        // Après restauration, les actions postérieures deviennent incohérentes :
        // leurs boutons sont désactivés (id sorti de la pile).
        this._refreshUndoButtons(container);
    },

    _refreshUndoButtons(container) {
        if (!container || !container.querySelectorAll) return;
        var btns = container.querySelectorAll('button[data-undo-id]');
        for (var i = 0; i < btns.length; i++) {
            var b = btns[i];
            if (!BlobbyTools.canUndoId(b.getAttribute('data-undo-id'))) {
                b.disabled = true;
                b.style.opacity = '0.4';
                b.title = t("bl.undoExpired");
            }
        }
    },

    // Retire l'indicateur de réflexion (messages system contenant « Blobby… »).
    // Nécessaire parce qu'en mode tool_calls les lignes d'action s'ajoutent
    // APRÈS l'indicateur : il n'est plus le dernier enfant du conteneur.
    _removeThinking(container) {
        if (!container || !container.querySelectorAll) return;
        var sys = container.querySelectorAll('.blobby-msg[data-role="system"]');
        for (var i = sys.length - 1; i >= 0; i--) {
            // Uniquement les VRAIS marqueurs de réflexion (legacy) — jamais un
            // message d'état légitime (shell, mode…) qui peut, lui aussi,
            // mentionner « Blobby ». L'indicateur d'activité les a remplacés.
            if (/^(🤔|🔄|⚡)\s*Blobby/.test(sys[i].textContent || '')) { sys[i].remove(); break; }
        }
    },

    // API de contrôle du TOUR (indicateur + abandon) : utile à l'extérieur du
    // chat (tests, intégration) — un abandon programmatique équivaut au ⏹ Stop.
    _turnActive() { return _blobbyTurnActive(); },
    _abortTurn() { return _blobbyAbortTurn(); },

    // Enveloppe de tour : la brique ouvre le tour (état `streaming`, libellé
    // d'activité, bouton ⏹ Stop) et il est TOUJOURS clôturé en sortie —
    // succès (`done`), erreur (`fail`), abandon (`done`) — via finally : aucun
    // libellé fantôme, aucun timer/écouteur orphelin. Le VERDICT est posé par
    // `_runChatTurn` (`_blobbyTurnMarkError` / `_blobbyTurnMarkAborted`), d'où
    // l'appel SANS argument à `_blobbyTurnEnd()`.
    // `opts.images` : data URLs des images du message COURANT (vision).
    async _handleChatMessage(container, userText, opts) {
        try {
            // Ouverture DANS le try : si `begin()` levait (brique absente, contrat
            // rompu), le finally clôturerait quand même un éventuel handle
            // orphelin — l'indicateur et le bouton ➤/⏹ ne peuvent pas rester
            // bloqués sur un tour jamais ouvert.
            _blobbyTurnBegin(container);
            await this._runChatTurn(container, userText, opts);
        } catch (e) {
            // _runChatTurn ne lève pas aujourd'hui (il rend ses erreurs au fil) :
            // si cela arrivait, le tour se clôt en `error`, jamais en succès.
            _blobbyTurnMarkError(e);
            throw e;
        } finally {
            this._removeThinking(container);
            _blobbyTurnEnd();
        }
    },

    async _runChatTurn(container, userText, opts) {
        var self = this;
        // Images du message COURANT (jamais celles des tours précédents).
        var images = (opts && Array.isArray(opts.images)) ? opts.images : [];
        // Affichage progressif (bulle temporaire) alimenté par les deltas du flux.
        var renderStream = _blobbyMakeStreamRenderer(container);
        // L'indicateur d'activité porte l'état « il travaille » : plus de
        // message système défilant (aucune pollution de l'historique).
        _blobbySetActivity(container, t("bl.thinking"));

        try {
            // Construire le contexte : workflow actuel
            var workflowDesc = this._describeWorkflow();

            // Recuperer le preset LLM depuis AIH_config
            var cfg = {};
            try { cfg = JSON.parse(localStorage.getItem('AIH_config')) || {}; } catch {}
            var presetId = cfg.blobbyPreset || '';

            if (!presetId) {
                this._addChatMessage(container, 'blobby', t("bl.configureProvider"));
                return;
            }

            // ── Recherche de souvenirs pertinents ──
            var memories = [];
            try {
                memories = await _blobbySearchMemories(userText, 5);
            } catch {}
            
            // Construire le bloc mémoire
            var memoryBlock = '';
            if (memories && memories.length > 0) {
                memoryBlock = '\n\n[SOUVENIRS PERTINENTS]\n';
                memories.forEach(function(m) {
                    memoryBlock += '• ' + (m.content || '') + '\n';
                });
            }
            
            // ── Construire le prompt ──
            var character = this.getCharacter();
            var moodDesc = this.mood === 'happy' ? t("bl.moodHappyDesc")
                : this.mood === 'surprised' ? t("bl.moodSurprisedDesc")
                : this.mood === 'sleepy' ? t("bl.moodSleepyDesc")
                : t("bl.moodNeutralDesc");
            // Accès shell effectif (mode Actif ET case cochée) : la commande
            // [SHELL …] n'est ANNONCÉE au LLM que si elle est autorisée
            // (1ʳᵉ barrière front : pas de shell proposé/évoqué quand décoché).
            var shellAllowed = this.isShellAllowed();
            var shellHelp = shellAllowed
                ? '  [SHELL commande] - Execute une commande shell. Ex: [SHELL ls -la], [SHELL dir], [SHELL git status], [SHELL python --version]\n'
                : '  (Accès shell NON autorisé : n\'écris JAMAIS de commande [SHELL …] ni de commande système. Si une action nécessite le shell, réponds que l\'utilisateur doit cocher « Autoriser l\'accès au shell » en mode Actif.)\n';
            var shellTerminalNote = shellAllowed
                ? 'Note : Tu as un VRAI terminal. Reflechis aux commandes a executer. Sauvegarde les procedures qui marchent comme skills. Ne fais pas que parler, agis !\n'
                : 'Note : Tu n\'as PAS accès au shell (case « Autoriser l\'accès au shell » décochée ou mode Lecture seule). N\'exécute aucune commande système.\n';
            var instruction = character + memoryBlock + '\n\n'
                + 'Humeur actuelle : ' + moodDesc + '\n'
                + '(Ton \"Blobby\" doit refletter cette humeur)\n\n'
                + 'Workflow actuel :\n' + workflowDesc + '\n\n'
                + 'Instructions :\n'
                + '- Si l\'utilisateur demande une action, reponds avec la commande entre crochets.\n'
                + '- Commandes disponibles :\n'
                + shellHelp
                + '  [SKILL_SAVE nom | description | commande] - Sauvegarde une procedure pour la reutilisee. Ex: [SKILL_SAVE check_updates | Verifier les mises a jour des nodes | cd custom_nodes && for /d %d in (*) do git -C \"%d\" fetch --quiet && git -C \"%d\" log HEAD..origin/main --oneline]\n'
                + '  [SKILL_RUN nom] - Execute une skill sauvegardee\n'
                + '  [SKILL_LIST] - Liste toutes les skills disponibles\n'
                + '  [MOVE_TO nom] - Deplace la vue vers un noeud du workflow\n'
                + '  [SET nom param valeur] - Modifie un parametre d\'un noeud\n'
                + '  [FOCUS nom] - Met en surbrillance un noeud\n'
                + 'Skills disponibles : ' + JSON.stringify(_blobbyGetSkills().map(function(s){return s.name;})) + '\n'
                + 'Tu peux utiliser le Markdown pour mettre en forme tes reponses (gras, listes, titres, code).\n'
                + shellTerminalNote
                + 'Environnement :\n'
                + '- OS : ' + (navigator.platform || 'inconnu') + '\n'
                + (shellAllowed ? '- Shell : /bin/bash (Linux) ou cmd (Windows) — utilise des commandes simples et compatibles\n' : '')
                + '- ComfyUI est installe dans le dossier custom_nodes/ de ComfyUI\n'
                + '- Le repo AIH Tools est dans custom_nodes/AIH_Tools/\n'
                + (shellAllowed ? '- Pour les boucles, prefere des commandes simples (ex: ls, find, xargs) plutot que des scripts complexes\n' : '')
                + '\n'
                + this._modeInstruction() + '\n\n'
                + 'Message de l\'utilisateur : ' + userText;

            // Aucune URL par défaut codée en dur : sans serveur configuré,
            // le chat affiche une invitation au lieu d'appeler une destination
            // arbitraire.
            var baseUrl = _blobbyGetBackendUrl();
            if (!baseUrl) {
                this._removeThinking(container);
                this._addChatMessage(container, 'blobby', t("bl.notConfigured"));
                return;
            }
            var headers = { 'Content-Type': 'application/json' };
            // Garde-fou : ne jamais envoyer un texte de masquage en Bearer
            // (clé copiée par erreur depuis un champ masqué → 401).
            if (cfg.apiKey && !isMaskedApiKey(cfg.apiKey)) headers['Authorization'] = 'Bearer ' + cfg.apiKey;

            // ── Étape 2 : chemin tool_calls (les DEUX modes) ──────────────────
            // La liste d'outils est TOUJOURS filtrée par le mode (getToolsForMode
            // = 1ʳᵉ barrière) : en Lecture seule, seuls les outils 'read' sont
            // envoyés au LLM (aucun outil mutant ne peut fuir) ; en Actif, tous
            // les outils autorisés le sont. Le dispatcher applique la 2ᵉ barrière
            // (mode_forbidden/shell_forbidden) pour tout appel mutant émis
            // malgré tout → refus visible dans le chat. Le parsing texte
            // historique ([SHELL]/[SET…]/[MOVE_TO]…) ne reste que comme repli 4b
            // (fournisseur sans tool-calling) — conservé inchangé ci-dessous.
            var finalReply = '';
            var toolRan = false;
            var toolFallbackText = false;
            var toolSchemas = null;
            // Shell effectif : `isShellAllowed()` reste faux en Lecture seule
            // (le mode est la 1ʳᵉ barrière) → run_shell jamais proposé.
            try { toolSchemas = BlobbyTools.getToolsForMode(this.getMode(), { shellAccess: this.isShellAllowed(), webRead: this.getWebRead(), knowledgeAccess: this.getModelKnowledge(), webDownload: this.getWebDownload() }); } catch (eTool) { toolSchemas = null; }
            if (!toolSchemas || toolSchemas.length === 0) toolSchemas = null; // registre vide → repli texte
            if (toolSchemas) {
                var toolRun = await this._runToolModeChat(container, {
                    baseUrl: baseUrl, presetId: presetId, userText: userText,
                    character: character, moodDesc: moodDesc, memoryBlock: memoryBlock,
                    workflowDesc: workflowDesc, tools: toolSchemas, images: images
                });                if (toolRun.ok) {
                    finalReply = toolRun.finalReply;
                    toolRan = true;
                } else if (toolRun.fallbackToText) {
                    // Repli 4b : le fournisseur/modèle ne gère pas les tools.
                    toolFallbackText = true; // le tour continue en chemin texte
                } else if (toolRun.aborted) {
                    // ABANDON VOLONTAIRE pendant le tour d'outils : état clair,
                    // distinct de l'inactivité, aucun faux succès écrit.
                    _blobbyTurnMarkAborted();
                    this._addChatMessage(container, 'system', _blobbyInterruptedText());
                    return;
                } else {
                    var toolErr = toolRun.sendError;
                    _blobbyTurnMarkError(toolErr);
                    this._removeThinking(container);
                    // CARTE D'ERREUR (brique) ; le texte « Désolé… » reste le
                    // REPLI exact si la brique ne rend rien.
                    _blobbyAddChatError(container, toolErr, {
                        role: 'blobby',
                        text: t("bl.sorry", { error: (toolErr && toolErr.data && toolErr.data.error) || (toolErr && toolErr.message) || t("bl.errorStatus", { status: toolErr && toolErr.status }) })
                    });
                    return;
                }
            }
            if (toolFallbackText) {
                // Repli 4b : avertissement clair PUIS reprise du même message via
                // le chemin texte historique — le tour n'est pas cassé.
                this._addChatMessage(container, 'system', t("bl.toolsUnsupported"));
            }

                        // ── Boucle agentic : LLM → commandes → résultats → LLM → ... ──
            // Pas de limite fixe — Blobby continue jusqu'à ce qu'il ait fini.
            // Sécurité : détection de boucle infinie (même réponse 2x de suite).
            // toolRan ⇒ le chemin tool_calls a déjà produit la réponse finale.
            var currentInstruction = instruction;
            var allCommandResults = [];
            var lastReplyHash = '__INITIAL__';
            var repeatedCount = 0;  // 0 = première occurrence, 1 = 2ème occurrence identique → break

            for (var turn = 0; !toolRan && turn < 100; turn++) {  // 100 = sécurité, jamais atteint en pratique
                // Abandon entre deux tours d'outils : AUCUN tour suivant lancé.
                if (_blobbyTurnAborted()) {
                    _blobbyTurnMarkAborted();
                    this._addChatMessage(container, 'system', _blobbyInterruptedText());
                    return;
                }
                // Indicateur d'activité : état du tour (réflexion / analyse).
                _blobbySetActivity(container, turn === 0
                    ? t("bl.thinking")
                    : t("bl.analyzing", { turn: turn }));

                var data;
                try {
                    // Streaming + watchdog d'INACTIVITÉ : aucune durée totale.
                    // `signal` relie l'ABANDON du tour (bouton ⏹) au flux.
                    data = await _blobbyLlmStream(baseUrl, '/api/keywords/llm-process/stream', {
                        preset_id: parseInt(presetId),
                        instruction: currentInstruction
                    }, { onDelta: _blobbyDeltaSink(renderStream), signal: _blobbyTurnSignal() });
                } catch (e) {
                    if ((e && e.code === 'turn_aborted') || _blobbyTurnAborted()) {
                        _blobbyTurnMarkAborted();
                        this._addChatMessage(container, 'system', _blobbyInterruptedText());
                        return;
                    }
                    _blobbyTurnMarkError(e);
                    this._removeThinking(container);
                    // CARTE D'ERREUR (brique), message texte en REPLI.
                    _blobbyAddChatError(container, e, {
                        role: 'blobby',
                        text: t("bl.sorry", { error: _blobbyErrText(e) || t("bl.errorStatus", { status: e && e.status }) })
                    });
                    return;
                }

                // Fenêtre de contexte renvoyée par llm-process : max_context
                // (int OU null) + context_source. null ⇒ inconnu ; on ÉCRASE le
                // dataset (jamais de repli chiffré arbitraire) et on re-rend la barre.
                if (data && (data.max_context !== undefined || data.context_source !== undefined)) {
                    var ctxBar = document.getElementById('blobby-chat-ctx');
                    if (ctxBar) {
                        ctxBar.dataset.maxCtx = (data.max_context !== null && data.max_context !== undefined)
                            ? String(data.max_context) : '';
                        ctxBar.dataset.ctxSource = data.context_source || 'unknown';
                        _blobbyUpdateContextBar(container, ctxBar);
                    }
                }

                var reply = data.output || '...';

                // Détection de boucle : si le LLM répond la même chose 2x de suite, on force l'arrêt
                // repeatedCount = 0 : première occurrence jamais vue
                // repeatedCount = 1 : 2ème occurrence identique → on break
                var replyHash = reply.replace(/\[SHELL[^\]]*\]/g, '').trim();
                if (replyHash === lastReplyHash) {
                    repeatedCount++;
                    if (repeatedCount >= 1) {
                        reply = this._executeCommands(reply);
                        finalReply = reply;
                        break;
                    }
                } else {
                    repeatedCount = 0;
                }
                lastReplyHash = replyHash;

                // Verifier les [SHELL] AVANT _executeCommands
                var hasShellCommands = /\[SHELL\s+.+\]/i.test(reply);

                // 2ᵉ barrière front « shell » : sans autorisation EFFECTIVE
                // (mode Actif + case cochée), aucun [SHELL] n'est exécuté —
                // refus clair affiché, jamais d'appel réseau (aucun échec silencieux).
                if (hasShellCommands && !this.isShellAllowed()) {
                    reply = reply.replace(/\[SHELL\s+.+\]/gi, t('bl.shell.refused'));
                    reply = await this._executeCommands(reply, container);
                    finalReply = reply;
                    this._addChatMessage(container, 'system', t('bl.shell.refused'));
                    break;
                }

                // Executer les commandes locales (MOVE_TO, SET, FOCUS) — [SET…]
                // passe par le dispatcher d'outils (enforcement + undo), les
                // autres restent des actions de vue sans mutation.
                reply = await this._executeCommands(reply, container);

                if (hasShellCommands) {
                    // Indicateur d'activité pendant l'exécution des commandes.
                    var extCommands = (reply.match(/\[SHELL\s+.+?\]/gi) || []);
                    _blobbySetActivity(container, t("bl.executing", { count: extCommands.length }));

                    var turnResults = await this._executeShellCommandsAsync(reply);
                    allCommandResults = allCommandResults.concat(turnResults);

                    // Abandon pendant l'exécution : on ne relance PAS de tour LLM
                    // (la commande déjà lancée peut finir côté serveur — bornée à 15 s).
                    if (_blobbyTurnAborted()) {
                        _blobbyTurnMarkAborted();
                        this._addChatMessage(container, 'system', _blobbyInterruptedText());
                        return;
                    }

                    // Construire l'instruction pour le tour suivant
                    var resultsText = turnResults.map(function(r) {
                        return t("bl.commandResult", { command: r.command, output: r.output });
                    }).join('\n\n---\n\n');

                    var chatHistory = this._getRecentChatHistory(6);
                    currentInstruction = character + '\n\n'
                        + this._modeInstruction() + '\n\n'
                        + 'Historique de la conversation:\n' + chatHistory + '\n\n'
                        + 'Tu as exécuté des commandes shell. Voici les résultats:\n\n'
                        + resultsText + '\n\n'
                        + 'Analyse ces résultats et réponds à l\'utilisateur.\n'
                        + 'Si tu as besoin d\'autres commandes, utilise [SHELL commande] (tu as le droit d\'enchaîner autant de tours que nécessaire).\n'
                        + 'Sinon, donne ta réponse finale en Markdown (sans commandes [SHELL]).\n'
                        + 'Question actuelle de l\'utilisateur: ' + userText;
                    continue;
                }

                // Pas de commandes shell → c'est la réponse finale
                finalReply = reply;
                break;
            }

            if (!finalReply) {
                finalReply = t("bl.giveUp")
                    + allCommandResults.map(function(r) { return r.output; }).join('\n\n');
            }


            // Nettoyage des marqueurs de réflexion legacy : l'indicateur
            // d'activité est masqué par la fin de tour (cf. _blobbyTurnEnd).
            this._removeThinking(container);

            // Nettoyer les placeholders restants
            finalReply = finalReply.replace(/⏳[^\n]*/g, '').replace(/\n{3,}/g, '\n\n').trim();

            // Afficher la réponse finale avec markdown
            this._addChatMessage(container, 'blobby', finalReply);

            // ── Sauvegarder le souvenir (fire-and-forget) ──
            _blobbyMsgCounter++;
            var memText = 'User: ' + userText + ' → Blobby: ' + finalReply.substring(0, 200);
            var importance = 3;
            if (finalReply.indexOf('⚠️ MEMORABLE') >= 0) importance = 5;
            _blobbySaveMemory(memText, 'episode', importance);

            // ── Mise à jour personnalité tous les 5 messages ──
            if (_blobbyMsgCounter % 5 === 0) {
                // Demander au LLM de mettre à jour la personnalité (fire-and-forget)
                var baseUrl = _blobbyGetBackendUrl();
                if (!baseUrl) return; // Serveur non configuré : skip silencieux
                var updateInstruction = 'Tu es Blobby. Voici ta personnalite actuelle et la conversation recente. '
                    + 'Mets a jour ta personnalite en gardant 80% de l\'ancienne et en ajoutant max 20% de nouveau. '
                    + 'Reste concis (max 200 caracteres). Reponds UNIQUEMENT avec la nouvelle description de personnalite.\n\n'
                    + 'Personnalite actuelle: ' + character + '\n\n'
                    + 'Derniers echanges: ' + userText.substring(0, 200);
                _blobbyLlmStream(baseUrl, '/api/keywords/llm-process/stream', {
                    preset_id: parseInt(presetId),
                    instruction: updateInstruction
                }).then(function(d) {
                    if (d.output) {
                        // Sauvegarder la nouvelle personnalite
                        _blobbySaveCharacter(d.output.trim().substring(0, 300));
                        _blobbySaveMemory('Personnalite mise a jour: ' + d.output.trim().substring(0, 100), 'personality', 4);
                    }
                }).catch(function() {});
            }

        } catch (e) {
            // Abandon volontaire : état « interrompu » clair — jamais un faux
            // message d'erreur (la coupure n'est pas un incident).
            if ((e && e.code === 'turn_aborted') || _blobbyTurnAborted()) {
                _blobbyTurnMarkAborted();
                this._addChatMessage(container, 'system', _blobbyInterruptedText());
                return;
            }
            _blobbyTurnMarkError(e);
            this._removeThinking(container);
            // CARTE D'ERREUR (brique) ; « ❌ Erreur … » reste le REPLI exact.
            _blobbyAddChatError(container, e, {
                role: 'system',
                text: t("bl.error") + ' ' + (e.message || '')
            });
        }
    },

    // ─── Étape 2 : boucle tool_calls (les DEUX modes) ──────────────────────
    // Contrat backend (étape 1) : POST accepte `messages` (liste complète,
    // remplace la construction system+user), `tools` et `tool_choice` ; la
    // réponse contient `tool_calls` en forme PROVIDER VERBATIM
    // `[{id, type:'function', function:{name, arguments}}]` (arguments =
    // STRING à JSON.parse) et `output` (peut être null sur un tour d'outil
    // pur). Chaque tool_call est dispatché (enforcement + snapshot/undo dans
    // blobby_tools.js), loggé comme ligne d'action (bouton « Annuler » si
    // mutation), puis les résultats repartent en messages role:'tool'
    // (tool_call_id) pour le tour suivant, jusqu'à une réponse texte. L'écho
    // du message assistant conserve la forme provider (`type` + `function`) :
    // c'est ce que DeepSeek/OpenAI exigent au tour suivant.
    async _runToolModeChat(container, p) {
        var self = this;
        var app = window.app || window.comfyAPI?.app?.app;
        var messages = this._buildToolModeMessages(p);
        // Affichage progressif partagé par tous les tours de la boucle d'outils.
        var renderStream = _blobbyMakeStreamRenderer(container);
        // Texte ASSISTANT émis à côté d'un tool_calls (ex. « je vais chercher X »).
        // Retenu ici et rendu EN PERSISTANCE juste avant la pastille du tour :
        // c'est le correctif de la disparition des messages intermédiaires (cf.
        // commentaire détaillé dans send() et onToolCall ci-dessous).
        var pendingAssistantText = '';
        // REPLI multimodal : passe à true après la reprise en texte seul (une
        // seule fois par tour, quel que soit le nombre de tours d'outils).
        var visionDropped = false;

        var result = await BlobbyTools.runToolLoop({
            messages: messages,
            maxTurns: 100, // même garde anti-boucle que la boucle agentic texte
            send: async function(convo) {
                // ABANDON : on NE lance PAS le tour suivant (le signal du tour,
                // s'il vient d'être aborté, coupe aussi le flux en cours).
                if (_blobbyTurnAborted()) throw _blobbyAbortError();
                // Streaming + watchdog d'INACTIVITÉ : un outil/LLM long mais actif
                // n'est plus coupé par le plafond de 30 s de la brique HolafFetch.
                var body = function (convoMsgs) {
                    return {
                        preset_id: parseInt(p.presetId),
                        messages: convoMsgs,
                        tools: p.tools,
                        tool_choice: 'auto'
                    };
                };
                var streamOpts = { onDelta: _blobbyDeltaSink(renderStream), signal: _blobbyTurnSignal() };
                // Après un refus vision, TOUS les tours suivants repartent en
                // texte : renvoyer l'image refusée échouerait à nouveau.
                var outgoing = visionDropped ? _blobbyTextOnlyMessages(convo) : convo;
                var data;
                try {
                    data = await _blobbyLlmStream(p.baseUrl, '/api/keywords/llm-process/stream', body(outgoing), streamOpts);
                } catch (sendErr) {
                    // REPLI VISION : le fournisseur refuse les parties de contenu
                    // (400/415/422, « image_url », « content type »…). On réessaie
                    // UNE fois les MÊMES messages en TEXTE seul — les marqueurs
                    // `[image jointe : nom]` sont conservés, rien n'est perdu —
                    // et on prévient l'utilisateur par un toast discret.
                    var canRetry = !visionDropped
                        && !_blobbyTurnAborted()
                        && Array.isArray(p.images) && p.images.length > 0
                        && _blobbyIsVisionRejection(sendErr);
                    if (!canRetry) throw sendErr;
                    visionDropped = true;
                    _blobbyNotify(container, t('bl.attach.visionUnsupported'), 'warning', 8000);
                    data = await _blobbyLlmStream(p.baseUrl, '/api/keywords/llm-process/stream',
                        body(_blobbyTextOnlyMessages(convo)), streamOpts);
                }
                // ── CAUSE du bug « messages intermédiaires disparus » ─────────
                // 1. la bulle de streaming est TEMPORAIRE : `onDelta(null)` la
                //    retire en fin de flux (_blobbyMakeStreamRenderer), donc le
                //    texte d'un tour d'outil s'effaçait à la fin du tour ;
                // 2. ce texte n'était JAMAIS ré-ajouté en persistance :
                //    onToolCall ne rendait que la pastille, et runToolLoop ne
                //    renvoie que le finalReply du DERNIER tour (le texte
                //    intermédiaire ne servait qu'à l'écho provider).
                // Correctif à la SOURCE : on retient le texte du tour courant
                // ici, onToolCall le rend AVANT la pastille → ordre
                // texte → pastille → texte → pastille → texte strictement
                // préservé, aucun contenu écrasé, aucun historique occulte.
                pendingAssistantText = '';
                try {
                    var turnCalls = BlobbyTools.extractToolCalls(data);
                    var turnText = (data && data.output !== undefined && data.output !== null)
                        ? String(data.output).trim() : '';
                    if (turnCalls && turnCalls.length && turnText) pendingAssistantText = turnText;
                } catch (e) { pendingAssistantText = ''; }
                // Fenêtre de contexte renvoyée par llm-process : max_context
                // (int OU null) + context_source — même mise à jour honnête
                // de la barre que le chemin texte (jamais de repli chiffré).
                if (data && (data.max_context !== undefined || data.context_source !== undefined)) {
                    var ctxBar = document.getElementById('blobby-chat-ctx');
                    if (ctxBar) {
                        ctxBar.dataset.maxCtx = (data.max_context !== null && data.max_context !== undefined)
                            ? String(data.max_context) : '';
                        ctxBar.dataset.ctxSource = data.context_source || 'unknown';
                        _blobbyUpdateContextBar(container, ctxBar);
                    }
                }
                return data;
            },
            dispatch: function(name, args) {
                // ABANDON : garde AVANT toute exécution. Le clic ⏹ peut tomber
                // pile entre deux tours de la boucle : sans cette garde, un
                // run_shell ou une MUTATION partirait encore après l'abandon (le
                // `send()` suivant refuse bien de démarrer, mais l'outil déjà
                // dispatché, lui, s'exécuterait). Le refus repart au LLM comme
                // résultat d'outil (`turn_aborted`), et le `send()` du tour
                // suivant lève : la boucle se clôt en « interrompu ».
                if (_blobbyTurnAborted()) return { ok: false, code: 'turn_aborted', error: t('bl.interrupted') };
                // Indicateur d'activité : outil en cours d'exécution ; `toolActive`
                // est vrai TANT QUE l'outil tourne (message d'abandon adapté).
                _blobbySetActivity(container, t("bl.toolRunning", { name: name }));
                if (_blobbyTurn) _blobbyTurn.toolActive = true;
                var dispatchP = BlobbyTools.dispatchToolCall(name, args, {
                    app: app,
                    mode: self.getMode(), // enforcement 2ᵉ barrière (blobby_tools)
                    shellAccess: self.getShellAccess(), // enforcement shell (2ᵉ barrière)
                    webRead: self.getWebRead(), // enforcement accès web (2ᵉ barrière)
                    webDownload: self.getWebDownload(), // enforcement téléchargement (2ᵉ barrière)
                    knowledgeAccess: self.getModelKnowledge(), // enforcement connaissance modèles
                    t: t
                });
                var done = function() { if (_blobbyTurn) _blobbyTurn.toolActive = false; };
                if (dispatchP && typeof dispatchP.then === 'function') return dispatchP.then(function(r) { done(); return r; }, function(e) { done(); throw e; });
                done();
                return dispatchP;
            },
            onToolCall: function(res, tc) {
                // Texte assistant du tour : rendu AVANT la première pastille de ce
                // tour (une seule fois), par la voie normale (_addChatMessage →
                // markdown échappé, jamais d'innerHTML du texte brut).
                if (pendingAssistantText) {
                    var assistantText = pendingAssistantText;
                    pendingAssistantText = '';
                    self._addChatMessage(container, 'blobby', assistantText);
                }
                var labelTxt = (res && res.action) ? res.action : String(BlobbyTools.toolCallName(tc));
                var undoId = (res && res.ok && res.snapshotId) ? res.snapshotId : null;
                // Détail du dépliage (double-clic) : arguments demandés par le
                // modèle + résultat rendu par renderToolContent (plafonné à
                // TOOL_CONTENT_MAX = 8000, INCHANGÉ). Stocké à part et rendu au
                // PREMIER dépliage seulement : zéro coût pendant le stream.
                var toolDetail = {
                    name: String(BlobbyTools.toolCallName(tc) || ''),
                    args: _blobbyClipToolText(_blobbyArgsText(tc), 2000),
                    result: _blobbyClipToolText(BlobbyTools.renderToolContent(res), 8000),
                };
                self._addChatMessage(container, 'action', labelTxt, { undoId: undoId, toolDetail: toolDetail });
                // Refus shell (désactivé côté front OU serveur) : message
                // compréhensible VISIBLE, jamais un échec silencieux.
                if (res && res.ok === false && res.code === 'shell_forbidden') {
                    self._addChatMessage(container, 'system', t('bl.shell.refused'));
                }
                // Refus « accès web » (case décochée côté front, ou accès web
                // désactivé sur le compte côté backend) : message compréhensible
                // VISIBLE, jamais un échec silencieux.
                if (res && res.ok === false && res.code === 'web_forbidden') {
                    // Deux cases distinctes ⇒ deux messages distincts : un refus
                    // de read_page n'est pas un refus de téléchargement.
                    var refusedWebTool = String(BlobbyTools.toolCallName(tc) || '');
                    self._addChatMessage(container, 'system',
                        refusedWebTool === 'download_file'
                            ? t('bl.web.downloadRefused')
                            : t('bl.web.refused'));
                }
                // Refus de MUTATION en Lecture seule (2ᵉ barrière dispatcher) :
                // le tour N'EST PAS cassé (le refus repart au LLM comme résultat
                // d'outil), mais l'utilisateur VOIT pourquoi l'action a échoué —
                // jamais un refus silencieux.
                if (res && res.ok === false && res.code === 'mode_forbidden') {
                    var refusedName = String(BlobbyTools.toolCallName(tc) || '');
                    self._addChatMessage(container, 'system', t('bl.toolErr.forbiddenChat', { name: refusedName, mode: self.getMode() }));
                }
            }
        });

        if (result.ok) {
            // La réponse finale passe AUSSI par _executeCommands : les
            // commandes locales [SET…]/[MOVE_TO]/[FOCUS] restent comprises
            // dans les deux modes ([SET…] via le dispatcher : enforcement +
            // snapshot/undo). [SHELL]/[SKILL_*] ne sont traités que par la
            // boucle texte historique (fournisseurs sans tools / read).
            var reply = result.finalReply;
            // [SHELL] résiduel dans le chemin outils : jamais exécuté ici. S'il
            // apparaît alors que l'accès shell n'est pas autorisé, on le
            // remplace par un refus explicite (jamais un placeholder trompeur) ;
            // s'il est autorisé, le texte est conservé (le modèle doit utiliser
            // l'outil run_shell, on n'exécute pas de commande hors dispatcher).
            if (/\[SHELL\s+.+\]/i.test(reply) && !self.isShellAllowed()) {
                reply = reply.replace(/\[SHELL\s+.+\]/gi, t('bl.shell.refused'));
                self._addChatMessage(container, 'system', t('bl.shell.refused'));
            }
            try { reply = await self._executeCommands(reply, container); } catch { /* jamais bloquant */ }
            return { ok: true, finalReply: reply, turns: result.turns };
        }

        if (result.exhausted) {
            // Garde anti-boucle atteinte : on rend ce qui est connu.
            return { ok: true, finalReply: t("bl.giveUp") + (result.lastOutput || ''), turns: result.turns };
        }

        // ── Repli 4b : détection DÉLIMITÉE au 1ᵉʳ tour ──
        // - erreur d'envoi au 1ᵉʳ tour dont le message/le payload signale un
        //   refus des tools (payload error, champ detail…) ;
        // - réponse 200 inattendue au 1ᵉʳ tour (ni tool_calls ni output).
        if (result.turns === 1
            && (result.unexpected
                || BlobbyTools.detectToolsUnsupported(result.resp, result.sendError))) {
            return { ok: false, fallbackToText: true };
        }

        if (result.sendError) {
            // Abandon volontaire (le signal a coupé le flux ou le send a refusé
            // de démarrer) : état « interrompu », jamais une erreur d'outil.
            if ((result.sendError && result.sendError.code === 'turn_aborted') || _blobbyTurnAborted()) {
                return { ok: false, aborted: true };
            }
            return { ok: false, sendError: result.sendError };
        }
        return { ok: false, sendError: new Error('tool loop: ' + JSON.stringify(result).substring(0, 200)) };
    },

    // Messages du tour initial : conversation récente (DOM) + message courant
    // enrichi (caractère, humeur, souvenirs, workflow). Le bloc d'instructions
    // [SHELL]/[SET…] du chemin texte est remplacé par la consigne d'outils —
    // les schémas voyagent dans `tools`, pas dans le texte.
    _buildToolModeMessages(p) {
        var msgs = this._getRecentChatMessages(8); // [{role:'user'|'assistant', content}]
        // Le message courant est déjà dans l'historique (ajouté au DOM avant
        // _handleChatMessage) : on le retire pour ne pas le doubler dans
        // l'instruction enrichie qui se termine par « Message de l'utilisateur ».
        if (msgs.length && msgs[msgs.length - 1].role === 'user' && msgs[msgs.length - 1].content === p.userText) {
            msgs.pop();
        }
        var shellOn = this.isShellAllowed();
        // Liste DYNAMIQUE des outils réellement envoyés (p.tools = schémas déjà
        // filtrés par mode + accès shell) : plus de liste codée en dur à
        // maintenir quand le registre blobby_tools.js évolue (subgraphs, modes…).
        var toolNames = (Array.isArray(p.tools) ? p.tools : [])
            .map(function (tool) { return tool && tool.function ? tool.function.name : null; })
            .filter(function (name) { return !!name; });
        // Instruction ADAPTÉE au mode : en Lecture seule le modèle doit savoir
        // qu'il peut INSPECTER (outils 'read' fournis) mais PAS modifier — un
        // éventuel appel mutant serait refusé par le dispatcher.
        var readOnly = this.getMode() !== 'active';
        // Accès web en lecture : quand il est autorisé, la consigne anti-injection
        // est AJOUTÉE au tour (le texte d'une page est une donnée non fiable).
        var webOn = this.getWebRead();
        var instruction = p.character + (p.memoryBlock || '') + '\n\n'
            + 'Humeur actuelle : ' + p.moodDesc + '\n'
            + '(Ton "Blobby" doit refletter cette humeur)\n\n'
            + 'Workflow actuel :\n' + p.workflowDesc + '\n\n'
            + this._modeInstruction() + '\n'
            + (readOnly
                ? t('bl.toolsIntro.read', { tools: toolNames.join(', ') }) + '\n'
                  + t('bl.toolsHow.read') + '\n'
                : t('bl.toolsIntro.active', { tools: toolNames.join(', ') }) + '\n'
                  + t('bl.toolsHow.active') + '\n')
            + (shellOn
                ? '- L\'accès au shell est AUTORISÉ : tu peux exécuter des commandes locales avec l\'outil run_shell\n'
                  + '  (plafond dur de 15 s). ⚠️ Les commandes s\'exécutent réellement ; n\'en lance que sur demande claire.\n'
                  + '- Les commandes texte [SHELL]/[SKILL_*] ne sont PAS traitées ici ; utilise l\'outil run_shell.\n'
                  + '  ([SET…]/[MOVE_TO] dans le texte restent compris, mais préfère les outils.)\n'
                : '- L\'accès au shell est DÉSACTIVÉ : l\'outil run_shell ne t\'est PAS fourni et n\'est pas autorisé.\n'
                  + '  N\'exécute aucune commande système ; si besoin, demande à l\'utilisateur de cocher\n'
                  + '  « Autoriser l\'accès au shell » dans le chat. Les commandes texte [SHELL]/[SKILL_*] ne sont PAS traitées ici.\n'
                  + '  ([SET…]/[MOVE_TO] dans le texte restent compris, mais préfère les outils.)\n')
            + (webOn ? t('bl.web.promptOn') + '\n' : t('bl.web.promptOff') + '\n')
            + (webOn && this.getWebDownload()
                ? t('bl.web.download.promptOn', { dir: this.getDownloadDir() }) + '\n'
                : t('bl.web.download.promptOff') + '\n')
            + 'Environnement :\n'
            + '- OS : ' + (navigator.platform || 'inconnu') + '\n'
            + (shellOn ? '- Shell : /bin/bash (Linux) ou cmd (Windows) — utilise des commandes simples et compatibles\n' : '')
            + '- ComfyUI est installe dans le dossier custom_nodes/ de ComfyUI\n'
            + '- Le repo AIH Tools est dans custom_nodes/AIH_Tools/\n'
            + 'Tu peux utiliser le Markdown pour mettre en forme tes reponses.\n\n'
            + 'Message de l\'utilisateur : ' + p.userText;
        // VISION : contenu MULTIMODAL seulement pour ce dernier message (les
        // images du tour COURANT). Les messages d'historique restent des
        // chaînes : aucune data URL n'est recopiée dans le contexte.
        msgs.push({ role: 'user', content: _blobbyMultimodalContent(instruction, p.images) });
        return msgs;
    },

    // Historique structuré (messages OpenAI-like) pour le contrat `messages`.
    _getRecentChatMessages(count) {
        var msgs = document.getElementById('blobby-chat-msgs');
        if (!msgs) return [];
        var out = [];
        var allMsgs = msgs.querySelectorAll('.blobby-msg');
        var start = Math.max(0, allMsgs.length - count);
        for (var i = start; i < allMsgs.length; i++) {
            var el = allMsgs[i];
            var role = el.dataset.role;
            var text = (el.textContent || '').trim();
            if (!text) continue;
            if (role === 'user') out.push({ role: 'user', content: text });
            else if (role === 'blobby') out.push({ role: 'assistant', content: text.substring(0, 300) });
            // 'system'/'action' exclus : lignes d'état, pas de la conversation.
        }
        return out;
    },

    _getRecentChatHistory(count) {
        var msgs = document.getElementById('blobby-chat-msgs');
        if (!msgs) return '';
        var history = [];
        var allMsgs = msgs.querySelectorAll('.blobby-msg');
        var start = Math.max(0, allMsgs.length - count);
        for (var i = start; i < allMsgs.length; i++) {
            var el = allMsgs[i];
            var role = el.dataset.role;
            var text = el.textContent || '';
            if (role === 'user') {
                history.push(t("bl.historyUser") + text);
            } else if (role === 'blobby') {
                history.push(t("bl.historyBlobby") + text.substring(0, 300));
            }
        }
        return history.join('\n');
    },

    _describeWorkflow() {
        var app = window.app || window.comfyAPI?.app?.app;
        if (!app || !app.graph || !app.graph.nodes) return t("bl.noWorkflow");

        var nodes = app.graph.nodes;
        var desc = t("bl.workflowDesc", { count: nodes.length });
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var title = n.title || n.comfyClass || t("bl.unknown");
            var widgets = '';
            if (n.widgets && n.widgets.length > 0) {
                widgets = ' [' + n.widgets.map(function(w) {
                    if (w.type === 'number' || w.type === 'slider') return w.name + '=' + w.value;
                    if (w.type === 'combo') return w.name + '=' + (w.value || '');
                    return w.name;
                }).join(', ') + ']';
            }
            desc += '  - ' + title + widgets + '\n';
        }
        return desc;
    },

    async _executeCommands(reply, container) {
        // Executer les commandes [MOVE_TO ...], [SET ...], [FOCUS ...]
        // ([SET…] passe par le dispatcher d'outils : enforcement du mode +
        // snapshot/undo — en Lecture seule il est refusé avec un message,
        // il ne mute jamais en douceur).
        var app = window.app || window.comfyAPI?.app?.app;
        if (!app || !app.graph || !app.graph.nodes) return reply;

        var self = this;
        var result = reply;

        // [SET nom param valeur] — extraction d'abord (replace synchrone),
        // puis exécution async et réinjection des résultats.
        var setCommands = [];
        result = result.replace(/\[SET\s+([^\]]+)\]/gi, function(match, argsStr) {
            var parts = argsStr.trim().split(/\s+/);
            if (parts.length < 3) {
                setCommands.push({ error: t("bl.setFormat") });
                return '⏳BSET' + (setCommands.length - 1) + '⏳';
            }
            setCommands.push({ nodeName: parts[0], widget: parts[1], value: parts.slice(2).join(' ') });
            return '⏳BSET' + (setCommands.length - 1) + '⏳';
        });
        for (var s = 0; s < setCommands.length; s++) {
            var c = setCommands[s];
            var rep;
            if (c.error) {
                rep = c.error;
            } else {
                var nameLc = c.nodeName.toLowerCase();
                var nodeFound = null;
                for (var i = 0; i < app.graph.nodes.length; i++) {
                    var n = app.graph.nodes[i];
                    var title = (n.title || n.comfyClass || '').toLowerCase();
                    if (title.includes(nameLc)) { nodeFound = n; break; }
                }
                if (!nodeFound) {
                    rep = t("bl.nodeNotFound", { name: c.nodeName });
                } else {
                    var resSet = await BlobbyTools.dispatchToolCall('set_widget_value',
                        { id: nodeFound.id, widget: c.widget, value: c.value },
                        { app: app, mode: self.getMode(), t: t });
                    rep = resSet.ok
                        ? (resSet.action || t("bl.done"))
                        : '⚠️ ' + (resSet.error || t("bl.error"));
                    if (resSet.ok && resSet.snapshotId && container) {
                        // Ligne d'action avec bouton « Annuler », comme le chemin tool_calls.
                        self._addChatMessage(container, 'action', resSet.action || t("bl.done"), { undoId: resSet.snapshotId });
                    }
                }
            }
            result = result.replace('⏳BSET' + s + '⏳', rep);
        }

        // [MOVE_TO nom_du_noeud]
        result = result.replace(/\[MOVE_TO\s+([^\]]+)\]/gi, (match, nodeName) => {
            var name = nodeName.trim().toLowerCase();
            for (var i = 0; i < app.graph.nodes.length; i++) {
                var n = app.graph.nodes[i];
                var title = (n.title || n.comfyClass || '').toLowerCase();
                if (title.includes(name)) {
                    app.canvas.centerOnNode(n);
                    return t("bl.viewMoved", { name: n.title || n.comfyClass });
                }
            }
            return t("bl.nodeNotFound", { name: nodeName.trim() });
        });

        // [FOCUS nom_du_noeud]
        result = result.replace(/\[FOCUS\s+([^\]]+)\]/gi, (match, nodeName) => {
            var name = nodeName.trim().toLowerCase();
            for (var i = 0; i < app.graph.nodes.length; i++) {
                var n = app.graph.nodes[i];
                var title = (n.title || n.comfyClass || '').toLowerCase();
                if (title.includes(name)) {
                    // Mettre en surbrillance en centrant + animant
                    n.color = '#FF8F00';
                    n.bgcolor = '#2a1a00';
                    app.canvas.centerOnNode(n);
                    app.graph.setDirtyCanvas(true, true);
                    setTimeout(() => {
                        n.color = undefined;
                        n.bgcolor = undefined;
                        app.graph.setDirtyCanvas(true, true);
                    }, 2000);
                    return t("bl.focusOn", { name: n.title || n.comfyClass });
                }
            }
            return t("bl.nodeNotFound", { name: nodeName.trim() });
        });

        // [SHELL], [SKILL_SAVE], [SKILL_LIST], [SKILL_RUN] sont gérés par la boucle agentic
        // Ne PAS les remplacer par des placeholders ici

        return result;
    },

    async _executeShellCommandsAsync(reply) {
        // Execute les commandes [SHELL ...] de maniere synchrone et retourne les resultats
        var localUrl = window.location.origin.replace(/\/+$/, '');
        var headers = { 'Content-Type': 'application/json' };
        var results = [];

        // 2ᵉ barrière front « shell » : sans autorisation effective (mode Actif
        // ET case cochée), AUCUNE commande n'atteint la route serveur ; chaque
        // commande reçoit un refus explicite (jamais un échec silencieux).
        var allowed = this.isShellAllowed();

        // Extraire toutes les commandes [SHELL ...]
        var commands = [];
        var textWithoutShell = reply.replace(/\[SHELL\s+(.+)\]/gi, function(match, cmd) {
            commands.push(cmd.trim());
            return '⏳';
        });

        // Executer chaque commande sequentiellement
        for (var i = 0; i < commands.length; i++) {
            if (!allowed) {
                results.push({ command: commands[i], output: t('bl.shell.refused') });
                continue;
            }
            try {
                var execOpts = {
                    method: 'POST',
                    raw: true,
                    body: { action: 'shell', command: commands[i] }
                };
                var r = await HolafFetch.request(localUrl + '/aih/blobby/exec', execOpts);
                var data = await r.json().catch(() => ({}));
                // Refus serveur (barrière 3) : message traduit si le code est connu.
                var output = (data && data.error === 'shell_forbidden')
                    ? t('bl.shell.refused')
                    : (data.output || (data.ok ? t("bl.done") : t("bl.error")));
                results.push({ command: commands[i], output: output });
            } catch(e) {
                results.push({ command: commands[i], output: t("bl.networkError") + ' ' + e.message });
            }
        }

        // Traiter aussi [SKILL_SAVE] et [SKILL_LIST] et [SKILL_RUN]
        textWithoutShell = textWithoutShell.replace(/\[SKILL_SAVE\s+(.+)\]/gi, function(match, args) {
            var parts = args.split('|').map(function(s) { return s.trim(); });
            if (parts.length >= 3) {
                _blobbySaveSkill(parts[0], parts[1], parts.slice(2).join('|').trim());
                return t("bl.skillSaved", { name: parts[0] });
            }
            return t("bl.skillFormat");
        });

        textWithoutShell = textWithoutShell.replace(/\[SKILL_LIST\]/gi, function() {
            var skills = _blobbyListSkills();
            if (skills.length === 0) return t("bl.noSkills");
            return skills.map(function(s) { return '• ' + s.name + ': ' + s.description; }).join('\n');
        });

        textWithoutShell = textWithoutShell.replace(/\[SKILL_RUN\s+(.+)\]/gi, function(match, name) {
            var skill = _blobbyGetSkill(name.trim());
            if (!skill) return t("bl.skillNotFound", { name: name.trim() });
            // Re-executer la commande de la skill
            if (skill.command) {
                results.push({ command: skill.command, output: t("bl.skillExec", { name: name.trim() }) });
            }
            return t("bl.skillRunning", { name: name.trim() });
        });

        return results;
    },

    _executeRemoteCommands(reply, callback) {
        // Execute les commandes [SHELL ...] et [SKILL_* ...] via le serveur ComfyUI local
        var localUrl = window.location.origin.replace(/\/+$/, '');
        var headers = { 'Content-Type': 'application/json' };

        var commands = [];
        var output = reply;

        // [SHELL commande] — greedy match to last ] (commands may contain ] in bash tests like [ -d "$x" ])
        output = output.replace(/\[SHELL\s+(.+)\]/gi, function(match, cmd) {
            commands.push({ action: 'shell', command: cmd.trim() });
            return '⏳';
        });

        // [SKILL_SAVE nom | description | commande]
        // greedy match: the commande part may contain ] in bash syntax
        output = output.replace(/\[SKILL_SAVE\s+(.+)\]/gi, function(match, args) {
            var parts = args.split('|').map(function(s) { return s.trim(); });
            if (parts.length >= 3) {
                _blobbySaveSkill(parts[0], parts[1], parts.slice(2).join('|').trim());
                return t("bl.skillSaved", { name: parts[0] });
            }
            return t("bl.skillFormat");
        });

        // [SKILL_LIST]
        output = output.replace(/\[SKILL_LIST\]/gi, function() {
            var skills = _blobbyListSkills();
            if (skills.length === 0) return t("bl.noSkills");
            var lines = skills.map(function(s) {
                return '• ' + s.name + ' : ' + s.description;
            });
            return t("bl.skillsAvailable") + '\n' + lines.join('\n');
        });

        // [SKILL_RUN nom]
        output = output.replace(/\[SKILL_RUN\s+([^\]]+)\]/gi, function(match, skillName) {
            var skill = _blobbyGetSkill(skillName.trim());
            if (!skill) return t("bl.skillNotFoundList", { name: skillName.trim() });
            commands.push({ action: 'shell', command: skill.command });
            return '⏳';
        });

        if (commands.length === 0) {
            if (callback) callback(output);
            return;
        }

        // 2ᵉ barrière front « shell » (même règle que _executeShellCommandsAsync) :
        // sans autorisation effective (mode Actif ET case cochée), on remplace
        // chaque placeholder par un refus explicite et on n'appelle AUCUNE
        // route d'exécution.
        if (!this.isShellAllowed()) {
            output = output.replace(/⏳/g, '\n\n' + t('bl.shell.refused'));
            if (callback) callback(output);
            return;
        }

        // Executer les commandes sequentiellement
        var idx = 0;
        function runNext() {
            if (idx >= commands.length) {
                if (callback) callback(output);
                return;
            }
            var cmd = commands[idx];
            var execOpts = {
                method: 'POST',
                raw: true,
                body: { action: 'shell', command: cmd.command }
            };
            HolafFetch.request(localUrl + '/aih/blobby/exec', execOpts)
            .then(function(r) {
                return r.json();
            })
            .then(function(data) {
                var result = '';
                if (data.ok) {
                    result = '\n\n' + (data.output || t("bl.doneExclam"));
                } else {
                    result = '\n\n❌ ' + (data.error || data.output || t("bl.error"));
                }
                output = output.replace('⏳', result.trim());
                idx++;
                runNext();
            })
            .catch(function(err) {
                output = output.replace('⏳', '\n\n' + t("bl.error") + ' ' + (err.message || ''));
                idx++;
                runNext();
            });
        }
        runNext();
    },
};

// ─── Exposition publique pour le menu AIH ───
window.BlobbyCompanion = {
    activate: () => Blobby.activate(),
    deactivate: () => Blobby.deactivate(),
    isActive: () => Blobby.isActive(),
    // Mode d'agent (étape 2) : le dropdown de l'étape 3 passera par ces
    // deux points — setMode() est la SEULE fenêtre de changement.
    setMode: (m) => Blobby.setMode(m),
    getMode: () => Blobby.getMode(),
    toggle: () => {
        const newState = !Blobby.isActive();
        if (newState) { Blobby.activate(); } else { Blobby.deactivate(); }
        const cfg = _getAIHConfig();
        cfg.blobbyActive = newState;
        _setAIHConfig(cfg);
        return newState;
    },
    openChat: () => {
        // Ouvre le chat indépendamment de l'état d'activation de Blobby
        // (découplage : le chat est accessible même quand Blobby est fermé).
        Blobby._openChatModal();
    },
    chatVisible: () => {
        var m = document.querySelector('.blobby-chat-modal');
        return m && m.style.display !== 'none';
    }
};

// Accès complet à l'objet (historiquement absent : `_self = window.Blobby || Blobby`
// retombait toujours sur le module). Sert aux tests, à l'étape 3 (dropdown de
// mode) et au diagnostic console ; la façade ci-dessus reste l'API officielle.
window.Blobby = Blobby;

// Accès de TEST au rendu de flux (fonction privée du module) : il permet de
// vérifier qu'une RAFALE de jetons ne déclenche pas une rafale de rendus
// markdown (le chat deviendrait inutilisable). Aucune API produit ici.
Blobby._makeStreamRendererForTest = _blobbyMakeStreamRenderer;

// ─── Auto-init ───
(function waitForApp() {
    const app = window.app || window.comfyAPI?.app?.app;
    if (!app) { setTimeout(waitForApp, 100); return; }

    app.registerExtension({
        name: "Blobby.Companion",
        async setup() {
            const canvas = app.canvas;
            if (!canvas) { console.warn("[Blobby] Pas de canvas"); return; }
            Blobby.init(canvas);

            // Mode d'agent (étape 2) : 'read' par défaut, restauré depuis la
            // persistance via setMode() — la seule fenêtre de changement
            // (l'UI dropdown de l'étape 3 s'y branchera).
            Blobby._initMode();
            // Accès shell : désactivé par défaut, restauré depuis la persistance
            // et re-publié vers le pack (barrière serveur).
            Blobby._initShellAccess();
            // Accès web (lecture de pages) : DÉSACTIVÉ par défaut, restauré
            // depuis la persistance (blobbyData.blobbyWebRead).
            Blobby._initWebRead();
            // Téléchargement de fichiers : DÉSACTIVÉ par défaut, restauré puis
            // RE-PUBLIÉ vers le pack (barrière serveur = autorité).
            Blobby._initWebDownload();
            Blobby._initDownloadDir();
            // Connaissance des modèles : ACTIVÉE par défaut, restaurée puis
            // re-publiée vers le pack (c'est le pack qui décide de lancer son
            // worker de scan et d'exposer les outils de connaissance).
            Blobby._initModelKnowledge();

            const cfg = _getAIHConfig();
            if (cfg.blobbyActive) {
                Blobby.activate();
            }

            console.log("%c🧡 Blobby Companion chargé. Menu AIH > Activer Blobby", "font-size: 13px; color: #FF8F00;");
        }
    });
})();

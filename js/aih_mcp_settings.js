/*
 * Copyright (C) 2026 Holaf
 * AIH — Onglet « AIH · MCP » de la fenêtre Settings (passerelle MCP, lot ②).
 *
 * Ce module ne crée AUCUN panneau : il fournit le renderer d'onglet consommé par
 * js/holaf_settings_manager.js (même mécanisme que les onglets « Compte » et
 * « Provider LLM » de js/aih_menu.js — un seul système de réglages, pas deux).
 *
 * Ce qu'il expose :
 *   - l'interrupteur DÉDIÉ `blobbyMcpEnabled` (≠ `blobbyShellAccess` /
 *     `blobbyWebDownload`, qui sont des permissions d'OUTIL) ;
 *   - les PERMISSIONS d'outils (`lecture`, `ecriture`, `shell`, `web`) : les
 *     cases sont construites à partir de l'état renvoyé par le serveur, donc
 *     aucune permission ne peut exister sans contrôle (ni l'inverse) ;
 *   - le jeton `blobbyMcpToken` : MASQUÉ à l'affichage, affichable à la demande,
 *     régénérable (l'ancien devient immédiatement invalide) ;
 *   - l'endpoint à configurer dans le client MCP (`POST {origine}/mcp`) ;
 *   - le compteur « N clients connectés » (mémoire du serveur, pas de persistance).
 *
 * Les réglages vivent dans `blobby.json`, le fichier des barrières Blobby
 * existantes, via les routes du pack :
 *   GET  /aih/mcp/status[?reveal=1]   état + jeton (masqué ou en clair) + permissions
 *   POST /aih/mcp/enabled             {enabled: bool} (crée le jeton si absent)
 *   POST /aih/mcp/permissions         {permissions: {<id>: bool}}
 *   POST /aih/mcp/token               régénère le jeton
 *
 * Aucun de ces appels ne transporte le jeton dans l'URL : il n'apparaît donc
 * jamais dans les journaux d'accès du reverse-proxy.
 */

import { HolafFetch } from "./vendor/holaf/holaf-fetch.js";

(function () {
    "use strict";

    // Helper i18n central (même règle que js/aih_menu.js : clé brute si absente).
    const t = (key, params) => {
        const I = window.AIH && window.AIH.I18n;
        return I && typeof I.t === "function" ? I.t(key, params) : key;
    };

    const STYLE = {
        section:
            "padding:12px; background:#1a1a1e; border:1px solid #333; border-radius:6px; margin-bottom:12px;",
        title: "margin:0 0 8px; font-size:13px; font-weight:600; color:#eee;",
        hint: "margin:0 0 10px; font-size:11px; color:#888; line-height:1.5;",
        row: "display:flex; align-items:center; gap:8px; margin-bottom:10px; flex-wrap:wrap;",
        btn: (bg = "#ff8c00") =>
            `padding:6px 12px; border-radius:4px; border:none; background:${bg}; color:white; cursor:pointer; font-size:12px; font-weight:600;`,
        btnSecondary:
            "padding:6px 12px; border-radius:4px; border:1px solid #555; background:transparent; color:#ccc; cursor:pointer; font-size:12px;",
        mono:
            "font-family:ui-monospace,monospace; font-size:12px; padding:6px 8px; border-radius:4px; background:#111; border:1px solid #333; color:#ddd; word-break:break-all; flex:1 1 220px;",
        value: "font-size:12px; color:#ddd;",
        error: "margin:8px 0 0; font-size:11px; color:#f87171;",
        permRow: "margin:0 0 12px;",
        permLine: "display:flex; align-items:center; gap:8px; flex-wrap:wrap;",
        permHelp: "margin:4px 0 0 24px; font-size:11px; color:#888; line-height:1.5;",
        permState: "font-size:11px; color:#888;",
        input:
            "font-family:ui-monospace,monospace; font-size:12px; padding:4px 8px; border-radius:4px; background:#111; border:1px solid #444; color:#ddd; min-width:120px;",
    };

    function make(tag, css, text) {
        const el = document.createElement(tag);
        if (css) el.style.cssText = css;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    function button(label, css, onClick) {
        const b = make("button", css, label);
        b.type = "button";
        b.addEventListener("click", onClick);
        return b;
    }

    /** Racine same-origin (les routes MCP vivent sur le PromptServer). */
    function origin() {
        try {
            return (window.location.origin || "").replace(/\/+$/, "");
        } catch {
            return "";
        }
    }

    async function apiGet(path) {
        const url = origin() + path;
        if (typeof HolafFetch !== "undefined" && HolafFetch && HolafFetch.get) {
            return await HolafFetch.get(url);
        }
        const r = await fetch(url, { credentials: "same-origin" });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
    }

    async function apiPost(path, body) {
        const url = origin() + path;
        if (typeof HolafFetch !== "undefined" && HolafFetch && HolafFetch.post) {
            return await HolafFetch.post(url, { body: body || {} });
        }
        const r = await fetch(url, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body || {}),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
    }

    /** « N clients connectés » — pluriel géré par l'i18n. */
    function clientsLabel(count) {
        const n = Number(count) || 0;
        return t(n === 1 ? "settings.mcpClientsOne" : "settings.mcpClientsMany", { n });
    }

    function renderTab(container) {
        container.innerHTML = "";

        // ── Section 1 : interrupteur du serveur + endpoint ────────────────
        const sectionEtat = make("div", STYLE.section);
        sectionEtat.appendChild(make("p", STYLE.title, t("settings.mcpServerTitle")));
        sectionEtat.appendChild(make("p", STYLE.hint, t("settings.mcpServerHint")));

        const rowToggle = make("div", STYLE.row);
        const toggle = make("input");
        toggle.type = "checkbox";
        toggle.id = "aih-mcp-enabled";
        const labelToggle = make("label", "font-size:12px; color:#ddd; cursor:pointer;",
            t("settings.mcpEnabledLabel"));
        labelToggle.htmlFor = "aih-mcp-enabled";
        rowToggle.append(toggle, labelToggle);

        const statut = make("span", STYLE.value, t("settings.mcpLoading"));
        rowToggle.appendChild(statut);
        sectionEtat.appendChild(rowToggle);

        const rowEndpoint = make("div", STYLE.row);
        const endpoint = make("code", STYLE.mono, origin() + "/mcp");
        const copier = button(t("settings.mcpCopy"), STYLE.btnSecondary, async () => {
            try {
                await navigator.clipboard.writeText(endpoint.textContent);
                copier.textContent = t("settings.mcpCopied");
            } catch {
                copier.textContent = t("settings.mcpCopyFailed");
            }
        });
        rowEndpoint.append(endpoint, copier);
        sectionEtat.appendChild(rowEndpoint);
        sectionEtat.appendChild(make("p", STYLE.hint, t("settings.mcpTransportHint")));

        // ── Section 2 : permissions d'outils (construites par le serveur) ──
        const sectionPerms = make("div", STYLE.section);
        sectionPerms.appendChild(make("p", STYLE.title, t("settings.mcpPermsTitle")));
        sectionPerms.appendChild(make("p", STYLE.hint, t("settings.mcpPermsHint")));
        const listePerms = make("div");
        const etatPerms = make("p", STYLE.permState, "—");
        sectionPerms.append(listePerms, etatPerms);

        /** Une case par permission RENVOYÉE PAR LE SERVEUR (aucune liste en dur). */
        const casesPerms = new Map();

        function lignePermission(id, info) {
            const ligne = make("div", STYLE.permRow);
            const entete = make("div", STYLE.permLine);
            const input = make("input");
            input.type = "checkbox";
            input.id = `aih-mcp-perm-${id}`;
            input.setAttribute("data-mcp-permission", id);
            const label = make("label", "font-size:12px; color:#ddd; cursor:pointer;",
                t(info.label_key || id));
            label.htmlFor = input.id;
            const detail = make("span", STYLE.permState, "");
            entete.append(input, label, detail);
            ligne.appendChild(entete);
            ligne.appendChild(make("p", STYLE.permHelp, t(info.help_key || "")));
            if (info.shared) {
                ligne.appendChild(make("p", STYLE.permHelp, t("settings.mcpPermsShared")));
            }
            input.addEventListener("change", async () => {
                const cible = input.checked;
                input.disabled = true;
                try {
                    const data = await apiPost("/aih/mcp/permissions", {
                        permissions: { [id]: cible },
                    });
                    appliquerPermissions(data.permissions);
                } catch (err) {
                    input.checked = !cible;
                    afficherErreur(err);
                } finally {
                    input.disabled = false;
                }
                await rafraichir();
            });
            listePerms.appendChild(ligne);
            return { input, detail };
        }

        /** Reflète l'état EFFECTIF renvoyé par le serveur (jamais une supposition). */
        function appliquerPermissions(permissions) {
            if (!permissions || typeof permissions !== "object") {
                return;
            }
            const ouvertes = [];
            let outils = 0;
            for (const [id, info] of Object.entries(permissions)) {
                let elements = casesPerms.get(id);
                if (!elements) {
                    elements = lignePermission(id, info);
                    casesPerms.set(id, elements);
                }
                elements.input.checked = info.value === true;
                const nombre = Array.isArray(info.tools) ? info.tools.length : 0;
                elements.detail.textContent = info.value
                    ? t("settings.mcpPermsAllowed", { n: nombre })
                    : t("settings.mcpPermsDenied");
                elements.detail.style.color = info.value ? "#4ade80" : "#f87171";
                if (info.value) {
                    ouvertes.push(t(info.label_key || id));
                    outils += nombre;
                }
            }
            etatPerms.textContent = t("settings.mcpPermsEffective", {
                list: ouvertes.length ? ouvertes.join(", ") : t("settings.mcpPermsNone"),
                n: outils,
            });
        }

        // ── Section 3 : jeton (masqué, affichable, régénérable) ───────────
        const sectionJeton = make("div", STYLE.section);
        sectionJeton.appendChild(make("p", STYLE.title, t("settings.mcpTokenTitle")));
        sectionJeton.appendChild(make("p", STYLE.hint, t("settings.mcpTokenHint")));

        const rowJeton = make("div", STYLE.row);
        const jetonEl = make("code", STYLE.mono, "—");
        let jetonVisible = false;

        const basculer = button(t("settings.mcpReveal"), STYLE.btnSecondary, async () => {
            jetonVisible = !jetonVisible;
            await rafraichir();
        });
        const regenerer = button(t("settings.mcpRegenerate"), STYLE.btn("#c2410c"), async () => {
            try {
                const data = await apiPost("/aih/mcp/token", {});
                // Le nouveau jeton est affiché UNE fois en clair : l'ancien est mort.
                jetonVisible = true;
                jetonEl.textContent = data.token || "—";
                basculer.textContent = t("settings.mcpHide");
                await rafraichir({ garderJetonVisible: true });
            } catch (err) {
                afficherErreur(err);
            }
        });
        rowJeton.append(jetonEl, basculer, regenerer);
        sectionJeton.appendChild(rowJeton);

        // ── Section 4 : clients connectés ────────────────────────────────
        const sectionClients = make("div", STYLE.section);
        sectionClients.appendChild(make("p", STYLE.title, t("settings.mcpClientsTitle")));
        const rowClients = make("div", STYLE.row);
        const clientsEl = make("span", STYLE.value, "—");
        const rafraichirClients = button(t("settings.mcpRefresh"), STYLE.btnSecondary, async () => {
            await rafraichir();
        });
        rowClients.append(clientsEl, rafraichirClients);
        sectionClients.appendChild(rowClients);
        sectionClients.appendChild(make("p", STYLE.hint, t("settings.mcpClientsHint")));

        // ── Section 5 : réglages de l'outil shell (construits par le serveur) ──
        // ⚠️ AUCUN réglage n'est nommé en dur ici : la liste (racine cwd,
        // délai par défaut, délai maximal, plafond de sortie) vient de
        // `data.shell` (catalogue serveur `aih/mcp_shell.py`). Ajouter un
        // réglage côté serveur sans contrôle ici casse le test de couverture.
        const sectionShell = make("div", STYLE.section);
        sectionShell.appendChild(make("p", STYLE.title, t("settings.mcpShellTitle")));
        sectionShell.appendChild(make("p", STYLE.hint, t("settings.mcpShellHint")));
        const listeShell = make("div");
        const etatShell = make("p", STYLE.permState, "—");
        sectionShell.append(listeShell, etatShell);
        // ⚠️ Le terminal interactif (PTY Holaf) n'est PAS exposé en MCP.
        sectionShell.appendChild(make("p", STYLE.hint, t("settings.mcpPtyHint")));

        const champsShell = new Map();

        /** Un contrôle par réglage RENVOYÉ PAR LE SERVEUR, écrit immédiatement. */
        function ligneReglageShell(info) {
            const ligne = make("div", STYLE.permRow);
            const entete = make("div", STYLE.permLine);
            const idChamp = `aih-mcp-shell-${info.id}`;
            const input = make("input", STYLE.input);
            input.id = idChamp;
            input.setAttribute("data-mcp-shell-setting", info.id);
            if (info.type === "entier") {
                input.type = "number";
                input.min = String(info.min);
                input.max = String(info.max);
                input.step = "1";
                input.value = String(info.value);
            } else {
                input.type = "text";
                input.value = info.value === null || info.value === undefined ? "" : String(info.value);
                input.placeholder = info.effective ? String(info.effective) : "";
            }
            const label = make("label", "font-size:12px; color:#ddd; cursor:pointer;",
                t(info.label_key || info.id));
            label.htmlFor = idChamp;
            const enregistrer = button(t("settings.mcpShellSave"), STYLE.btnSecondary, async () => {
                await envoyer();
            });
            async function envoyer() {
                const brut = input.value;
                const valeur = info.type === "entier" ? Number(brut) : String(brut);
                input.disabled = true;
                try {
                    const data = await apiPost("/aih/mcp/shell", {
                        settings: { [info.id]: valeur },
                    });
                    appliquerShell(data.shell);
                } catch (err) {
                    afficherErreur(err);
                    input.disabled = false;
                }
            }
            input.addEventListener("change", envoyer);
            entete.append(input, label, enregistrer);
            ligne.appendChild(entete);
            ligne.appendChild(make("p", STYLE.permHelp, t(info.help_key || "")));
            listeShell.appendChild(ligne);
            return { input, info };
        }

        /** Reflète l'état EFFECTIF des réglages shell (jamais une supposition). */
        function appliquerShell(reglages) {
            if (!Array.isArray(reglages)) {
                return;
            }
            for (const info of reglages) {
                let champs = champsShell.get(info.id);
                if (!champs) {
                    champs = ligneReglageShell(info);
                    champsShell.set(info.id, champs);
                }
                champs.input.disabled = false;
                if (info.type === "entier") {
                    champs.input.value = String(info.value);
                } else {
                    champs.input.value = info.value === null || info.value === undefined
                        ? "" : String(info.value);
                    champs.input.placeholder = info.effective ? String(info.effective) : "";
                }
            }
            const racine = reglages.find((entree) => entree.effective && entree.type === "chemin");
            etatShell.textContent = t("settings.mcpShellEffective", {
                root: racine ? String(racine.effective) : "—",
            });
        }

        const erreurEl = make("p", STYLE.error, "");
        erreurEl.style.display = "none";

        container.append(sectionEtat, sectionPerms, sectionJeton, sectionClients,
            sectionShell, erreurEl);

        function afficherErreur(err) {
            erreurEl.textContent = t("settings.mcpError", { error: (err && err.message) || err });
            erreurEl.style.display = "block";
        }

        /** Recharge l'état serveur et reflète les réglages dans l'UI. */
        async function rafraichir(opts = {}) {
            try {
                const data = await apiGet("/aih/mcp/status" + (jetonVisible ? "?reveal=1" : ""));
                erreurEl.style.display = "none";
                toggle.checked = data.enabled === true;
                statut.textContent = data.enabled
                    ? t("settings.mcpStateOn", { mode: data.mode })
                    : t("settings.mcpStateOff");
                statut.style.color = data.enabled ? "#4ade80" : "#f87171";
                if (!opts.garderJetonVisible) {
                    jetonEl.textContent = data.token_present
                        ? (jetonVisible ? data.token : data.token_masked)
                        : t("settings.mcpNoToken");
                }
                basculer.textContent = jetonVisible
                    ? t("settings.mcpHide")
                    : t("settings.mcpReveal");
                basculer.disabled = !data.token_present;
                clientsEl.textContent = clientsLabel(data.clients);
                appliquerPermissions(data.permissions);
                appliquerShell(data.shell);
            } catch (err) {
                afficherErreur(err);
            }
        }

        toggle.addEventListener("change", async () => {
            const cible = toggle.checked;
            toggle.disabled = true;
            try {
                await apiPost("/aih/mcp/enabled", { enabled: cible });
            } catch (err) {
                toggle.checked = !cible;
                afficherErreur(err);
            } finally {
                toggle.disabled = false;
            }
            await rafraichir();
        });

        rafraichir();
    }

    // Merge sûr : n'écrase jamais une API déjà exposée.
    window.AIHMcpSettings = Object.assign({}, window.AIHMcpSettings, { renderTab });
})();

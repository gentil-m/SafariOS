# RESTE À FAIRE — Safari OS (Workpeg Kigali Tourism Hackathon 2026)

> Audit du **17 novembre 2026, 11 h 50** (heure locale). Sources : `prompt.md` (spécification), `PLAN.md` (plan vivant + journal des décisions), `tasks.md`, `docs/adr/001-*.md`, `docs/adr/002-*.md`, `docs/seed-data-sources.md`, `shared/VERIFY.md`, et inspection directe du code.
>
> ⚠️ **`backend/` est en cours d'écriture par un worker au moment de l'audit.** Dernier fichier source modifié : `backend/test/payments.test.ts` à 11 h 15. Tests relancés à 11 h 46 et 11 h 50. Empreinte des 49 fichiers `.ts` de `backend/src` + `backend/test` : `d04def8c…`. **Tout ce qui est écrit ici sur le backend peut changer dans l'heure** : revérifier avant d'agir.

---

## Verdict

Environ **35 % du projet existe**, et ce qui existe est de bonne qualité : le contrat (`shared/`), les données de démo (`seed-data/`) et le socle backend (3 Durable Objects, 22 routes, schémas zod partagés) sont réels et testés. Mais **le produit n'est pas encore démontrable** : le Peg opérateur n'existe pas (2 fichiers Python, dont un généré ; `workpeg ui build` échoue sur `no main.py`), `agents/` est absent, `tourist-web/` est absent, aucun appel LLM n'existe nulle part, et le backend ne sait pas encore produire un itinéraire, un devis ou une réservation. **Le risque n° 1 pour la démo du 11-12 décembre n'est pas technique, il est administratif : la candidature doit être déposée avant le 4 décembre 23 h 59 CAT (17 jours) et l'approbation du Peg prend jusqu'à 3 jours ouvrés, donc l'enregistrement du Peg doit être fait au plus tard vers le 1er décembre.** Le risque n° 2 est que le chemin d'écriture des agents (inbound key → `agent_orders` → page Peg ouverte) n'a jamais tourné une seule fois : `WorkpegWriter` est écrit et testé (28 tests) mais **n'est instancié nulle part** et le backend **ne crée jamais d'ordre**.

---

## Tableau d'état

| Partie | État | Ce qui existe concrètement |
|---|---|---|
| `shared/` — le contrat | ✅ fait | 16 fichiers source, 9 fichiers de test, **201 tests verts**. 22 tables complètes (schéma + métadonnées de colonnes + générateurs de `ref`), pricing (`computeQuote`, `route_not_offered`), validation d'itinéraire (types de violations), `events.ts` (11 types, 2 familles de rooms), `orders.ts` (+ règle d'auto-apply), `money.ts` (`Cents`), `ids.ts`, `settings.ts`, schémas API de **tous** les endpoints du §11. `shared/VERIFY.md` : V5, V7, V8, V9, V10 encore ouverts. |
| `seed-data/` — données de démo | ✅ fait | 25 fichiers JSON : 22 fichiers de table (**239 lignes**), `templates.json` (4 modèles : Gorillas + Lake Kivu 6 j, Akagera 3 j, Nyungwe 4 j, Complete Rwanda 10 j), `demo-scenario.json` (3 imprévus + route Goma), `_sources.json` (**107 entrées `_verify`**). Validateur CLI : `seed validation OK: 239 rows, 0 warning(s)`. 5 fichiers de test, **93 tests verts**. Générateur Peg opérationnel : `pnpm gen --check` → « up to date (239 rows) ». |
| `backend/` — Hono + DO | ⏳ en cours | 38 fichiers source, 9 fichiers `*.test.ts` (+ 2 helpers). **167 tests verts / 5 en échec** (`test/payments.test.ts`), `pnpm typecheck` **échoue** (`payload is not defined` à `payments.test.ts:560`). 3 Durable Objects réels : `ReplicaDO` (SQLite, snapshot/delta/append/remove/tokens), `RealtimeHub` (WebSocket Hibernation, rooms), `OrchestratorDO` (alarmes, 1 étape par alarme, idempotence par event id, max 8 itérations, retry + fallback). Routes : 7 touristes + webhook Flutterwave, 6 sync, 1 opérateur, 4 simulateurs, agent-logs, health, `/ws`. `WorkpegWriter` complet (token bucket, `Idempotency-Key`, 256 Kio) mais **jamais instancié hors tests**. `wrangler deploy --dry-run` passe (1067 Kio / 188 Kio gzip). |
| `peg/` — Peg opérateur | ❌ quasi absent | **2 fichiers** : `ui/generated/__init__.py` et `ui/generated/seed.py` (532 lignes, généré, 22 méthodes `seed_rows_*`). **Absents : `main.py`, `app_shell.py`, `components.py`, `pages/*.py`, `workpeg.json`, `AGENTS.md`, `function/`.** `workpeg ui build peg/safarios/ui/` → `ERROR: no main.py found in 'peg/safarios/ui'`. `workpeg doctor` : « no Peg project here (no main.py or workpeg.json) ». |
| `agents/` — agents IA | ❌ absent | Le dossier n'existe pas. Aucun client OpenRouter, aucun prompt, aucun outil, aucun test avec LLM simulé nulle part dans le dépôt. Le seul « agent » exécutable est `backend/src/orchestrator/stub-runner.ts` : 3 à 4 appels d'outils factices par agent, `{ok: true, stub: true}`, aucun effet métier. |
| `tourist-web/` — React | ❌ absent | Le dossier n'existe pas. Aucune page, aucun client API, aucun client WS, aucun `.env.example`. |
| `scripts/` — helpers | ❌ absent | Le dossier n'existe pas. Pas de `demo-reset`, pas de smoke test, pas de générateur de schéma. |
| `docs/` | ⏳ partiel | `01`–`04` + 2 ADR + `seed-data-sources.md` (16 Ko, très complet). **Absents : `backend/VERIFY.md`** (cité par `flutterwave.ts:22`), `docs/demo-checklist.md` (§17), doc d'API, instructions de lancement dans `README.md` (24 lignes, renvoie seulement vers `PLAN.md`). |
| Déploiement | ❌ absent | Aucun déploiement, aucun compte Cloudflare, aucun secret posé, aucun fichier `.dev.vars.example`, aucun `.github/` (pas de CI). `.gitignore` est correct (`.venv/`, `node_modules/`, `dist/`, `.wrangler/`, `.dev.vars`, `.env*`, `peg/safarios/ui/dist/`, `*.pem`). |

**Outillage local vérifié** : Node `v24.14.0` (⚠️ `.nvmrc` dit `22`), pnpm `12.8.1`, Python `3.14.4`, `workpeg 0.167.0`. `mkcert` **non installé**, `ruff` **non installé**, `net.ipv4.ip_unprivileged_port_start = 1024` (le port 443 reste à débloquer).

**Git** : 1 seul commit (`e2de66c`), **aucun remote**. Non suivis : `backend/`, `peg/`, `seed-data/data/`, `seed-data/src/`, `seed-data/test/`, `docs/seed-data-sources.md`. Modifiés non commités : `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `seed-data/package.json`, `seed-data/tsconfig.json`. `pnpm-workspace.yaml` ne déclare que `shared`, `seed-data`, `backend` (les 3 autres packages sont en commentaire).

---

## 1. Blocages externes (Gentil uniquement)

Ces items ne dépendent d'aucun code. Chacun bloque une partie de la démo, et certains ont une date dure.

- [ ] **Déposer la candidature au hackathon avant le 4 déc. 2026 à 23 h 59 CAT** — 17 jours à partir d'aujourd'hui. Dernière action possible avant que tout le reste ne serve à rien. `(prompt.md §13 Phase 0, tasks.md)`
- [ ] **Enregistrer le Peg `safarios` (« New peg ») depuis l'entreprise de développement — au plus tard le 1er déc.** L'approbation prend jusqu'à 3 jours ouvrés ; sans elle : pas de `--fake-cloud`, pas de `WORKPEG_PK`, pas de `cdn submit`, pas de test de Workpeg AI, donc pas de démo de l'assistant opérateur. `(prompt.md §6.2, §13 Phase 0)`
- [ ] Créer les **deux entreprises Workpeg** (développement + production). Ne jamais développer contre les lignes de production. `(prompt.md §6.2)`
- [ ] **Demander l'octroi du scope `inbound` à l'entreprise** (pas seulement la déclaration `"scopes": ["inbound"]` dans `workpeg.json`). Sans cet octroi, `create_inbound_key` renvoie 403 et **tout le chemin d'écriture des agents est mort**. `(R3, PLAN.md décision du 17 nov.)`
- [ ] **Générer `WORKPEG_PK`** (developers.workpeg.com → Peg → API & SDK) et le garder dans le shell uniquement, jamais dans un fichier. `(R11, §12)`
- [ ] Créer la clé **OpenRouter** (compte + crédit suffisant pour les répétitions). `(§6.4)`
- [ ] Créer le **compte Cloudflare** et lancer `pnpm --filter backend exec wrangler login`. `(§6.3)`
- [ ] Récupérer les **clés sandbox Flutterwave** (`FLW_PUBLIC_KEY`, `FLW_SECRET_KEY`, `FLW_WEBHOOK_HASH`). Tâche explicitement réservée à Gentil : ne jamais s'inscrire ni chercher des clés à sa place. `(R13)`
- [ ] Installer **mkcert** (`sudo apt install mkcert libnss3-tools`) et débloquer le **port 443** (soit `sudo setcap cap_net_bind_service=+ep "$(pwd)/.venv/bin/python3"`, soit `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443`). Prérequis de `workpeg ui serve --fake-cloud`. Jamais `workpeg` en sudo. `(§6.2)`
- [ ] **Écrire aux organisateurs** (contact@workpeg.com) pour les 21 questions du §20 — le contenu est à préparer par Cursor, l'envoi est à Gentil. Les 4 plus urgentes : travail préalable autorisé ? code externe accepté ? frais de 75 $ applicables ? comment la démo est-elle jugée si le builder ne tourne pas ?
- [ ] **Confirmer le taux de TVA rwandaise** applicable aux services touristiques (18 % par défaut) et son assiette (la marge porte-t-elle la TVA ? les permis de parc en sont-ils exonérés ?) auprès d'un comptable ou du RRA. Le taux est en `settings.tax_pct`, donc corrigeable sans rebuild. `(shared/VERIFY.md V7, seed-data-sources.md §5)`
- [ ] **Confirmer le nom du coéquipier et la répartition finale** (la répartition de `docs/01` est obsolète ; `PLAN.md` dit : coéquipier = app touriste React). `(PLAN.md Questions ouvertes)`
- [ ] **Trancher l'hébergement de `tourist-web`** : Workers static assets **ou** Pages. Décision ouverte depuis le 14 nov., à enregistrer dans un ADR. `(§6.5, §20)`
- [ ] **Trancher le stockage des 4 modèles d'itinéraire** : ajouter une table `itinerary_templates` au contrat (= modifier `shared/`, gelé) **ou** garder `seed-data/data/templates.json` et les charger en code dans `agents/`. Aujourd'hui le fichier est validé mais **le Peg ne les charge pas** et le backend ne les lit pas. `(docs/seed-data-sources.md §3.1)`

---

## 2. Peg opérateur (Workpeg) — le plus gros trou

`peg/safarios/` ne contient que `ui/generated/`. Tout le reste est à écrire, et rien ne peut être validé tant que `main.py` n'existe pas.

### 2.1 Squelette et outillage

- [ ] Créer le projet : `mkdir -p peg && cd peg && workpeg project create safarios` — produit `AGENTS.md`, `CLAUDE.md`, `README.md`, `workpeg.json`, `ui/`, `function/`. **Lire l'`AGENTS.md` généré : il est contraignant.** `(§6.2)`
- [ ] Écrire `ui/main.py` (point d'entrée absent → `workpeg ui build` échoue aujourd'hui).
- [ ] Écrire `ui/app_shell.py` : sidebar + routage des pages.
- [ ] Écrire `ui/components.py` : `EmptyState`, tableau, badge de statut, **helper de formatage monétaire `amount / 100`** et **helper read-modify-write** (obligatoire avant toute page d'édition, car `update_row` **remplace** toute la charge `data`). `(§7, §11)`
- [ ] Vérifier après chaque changement : `workpeg ui build peg/safarios/ui/` **puis** `workpeg ui verify <dist> --sdk <ver> --namespace safarios --source ui` (11 contrôles) et `workpeg doctor <ui> --offline`. Ne jamais laisser un `dist` produit par `ui serve` quitter la machine (il est refusé par `ui verify`). `(§6.2)`
- [ ] Livrer le **« hello world » validé** : une table + une action + une skill qui passent `workpeg ui build` **et** `ui verify`. Critère d'acceptation de la Phase 0. `(§13 Phase 0)`

### 2.2 Tables

- [ ] Créer les **22 tables** depuis des **littéraux inline** dans la page Admin (`workpeg.create_table({name, alias, namespace, permission: "760", columns: [{id, name, type, position, required}]})`), de façon **idempotente** au montage. Pas de structure Python au niveau module, pas d'import de schéma généré — le compilateur Workpeg le refuse (`Unknown name in expression`). `(§7, ADR 002)`
- [ ] Chaque table porte un **`alias`** (nécessaire aux actions Workpeg AI) et un `permission: "760"`. `(§7)`
- [ ] Colonnes monétaires : `number` + `options: {decimal_places: 0}`, valeurs en **cents entiers**. Jamais le type `currency` (il stocke un code ISO-4217, pas un montant). `(ADR 001, §7)`
- [ ] Page Admin : bouton **« Load demo data »** appelant les méthodes `seed_rows_*()` de `SeedData`, insertion en masse par `add_rows`, **upsert par `ref`** ; le chargeur ne doit **jamais** créer de doublon de `ref` (via.key refuse l'ambiguïté). `(§8, ADR 002)`
- [ ] Page Admin : **gestion des clés inbound** — `create_inbound_key`, `get_inbound_keys`, `revoke_inbound_key` pour les **11 tables** concernées (`trips`, `customers`, `quotes`, `bookings`, `invoices`, `payments`, `channel_messages`, `incidents`, `agent_orders`, `agent_logs`, `trip_steps`). Sans `get_inbound_keys`, recréer 11 clés à la main à chaque déploiement est infaisable. `(§7)`
- [ ] Page Admin : statut de synchro (`GET /sync/status`), URL du backend et `sync_token` lus depuis la table `settings` (jamais codés en dur dans le JS compilé). `(§7)`

### 2.3 Pages opérateur (`prompt.md §13 Phase 2` — les 12 écrans)

- [ ] **Dashboard** : 3–4 chiffres clés + alertes (CA, voyages en cours, impayés, véhicules indisponibles). `(MVP §19)`
- [ ] **Trips** : liste (statut, canal, client, dates) + détail jour par jour (`trip_steps`).
- [ ] **Inbox** : messages `channel_messages` (web réel + WhatsApp/e-mail simulés) + bouton « message reçu » qui appelle `POST /api/sim/channel-message`.
- [ ] **Resources** : véhicules, chauffeurs, guides + planning par jour, avec détection de conflit visible.
- [ ] **Partners** : hébergements, parcs, types de permis, inventaire de permis.
- [ ] **Pricing** : table `trajets` éditable (création/modification), avec `notes_touriste` et bascule `actif` / `sur_devis`.
- [ ] **Finance** : devis, factures, paiements, impayés, commissions.
- [ ] **Customers** : fiche client + historique + préférences.
- [ ] **Agent log** : liste en direct depuis `GET /api/agent-logs?since=` (sondage 2 s) **ou** WebSocket `operator` — **un seul canal par page** ; jamais WS *et* SSE sur la même page. `(R5, §11)`
- [ ] **Agent orders** : liste des ordres, **Approuver / Rejeter**, application via `POST /sync/orders/:ref/claim` (gérer le **409**), puis `POST /sync/order-result`. Auto-application des ordres `low` si `settings.auto_apply_low_risk_orders = true` (décision validée le 17 nov.).
- [ ] **Simulator panel** : 4 boutons appelant les 4 endpoints `/api/sim/*` (retard de vol, panne, parc fermé, message canal).
- [ ] **Admin / Settings / Sync status** : voir §2.2 (tables, seed, clés, réglages, fraîcheur de synchro).

### 2.4 Module de synchronisation (côté Peg)

- [ ] Snapshot initial : pousser chaque table du Peg vers `POST /sync/snapshot` au montage, avec `X-Sync-Token`.
- [ ] Deltas : `on_table_change` → `POST /sync/delta` (`upsert` / `delete`).
- [ ] Boucle d'application des ordres : `GET /sync/orders?status=pending` → `claim` → appliquer sur la table → `order-result`. Le `claim` **avant** application, jamais un lease sur le `GET`. `(R4)`
- [ ] Map `ref → row id` maintenue en mémoire de page (les agents ne connaissent que les `ref`).
- [ ] **Prototype aller-retour option B, jamais réalisé à ce jour** : le backend ajoute une ligne `agent_orders` par inbound key → la page Peg ouverte l'applique → la synchro renvoie le changement → le réplica est à jour → l'événement s'affiche. Critère : **< 10 s**, sinon à consigner explicitement comme bloqué par l'approbation du Peg avec la démo `ui serve` + clé collée à la main. `(§13 Phase 1, tasks.md)`

### 2.5 `workpeg.json` : 22 actions + 4 skills

- [ ] Déclarer `"scopes": ["inbound"]` au niveau **racine** du manifeste.
- [ ] `summary` au niveau **Peg** (≤ 200 octets, sans les mots interdits : you, your, always, never, must, do not, don't, instead of, ignore, disregard, override).
- [ ] Les **22 actions** du plan, en forme **`operation`** (`list`/`get`/`create`/`update`/`delete`), jamais la forme `phase` (les fonctions ne tournent pas chez Workpeg) : `list_trips`, `get_trip`, `update_trip`, `list_trip_steps`, `list_bookings`, `list_vehicles`, `update_vehicle`, `list_drivers`, `list_guides`, `list_customers`, `get_customer`, `list_invoices`, `update_invoice`, `list_payments`, `list_trajets`, `create_trajet`, `update_trajet`, `list_incidents`, `list_agent_orders`, `update_agent_order`, `list_accommodations`, `list_permit_inventory`. Garder 2 places libres sur la limite de **24** (au-delà, les actions sont supprimées **silencieusement**). `(§10.3)`
- [ ] Chaque `get_*` / `update_*` porte **`"via": {"table": "<alias>", "key": "ref"}`** — obligatoire, sinon l'opérateur et Workpeg AI n'ont pas d'id de ligne à fournir. `(§10.3)`
- [ ] Clés d'action **autorisées uniquement** : `name, title, description, risk, via, parameters, returns, confirm`. Un `summary` dans une action fait échouer le build. `title` est tronqué à 80 caractères par la plateforme. `(§10.3)`
- [ ] `risk` ∈ `read|write|exec|external` ; `create`/`update`/`delete` exigent `write` ou `exec`.
- [ ] Les **4 skills** : `who-is-free`, `remind-unpaid`, `weekly-report`, `devis-trajet` (texte d'instructions ; `tools` n'est pas lu par la plateforme).
- [ ] **Ne pas** déclarer `compose_reminder` : `compose` est inutilisable pour nous (alias abstrait créé par l'opérateur uniquement). Le brouillon de relance est une **action de page** appelant `POST /api/operator/commands`, pas une action Workpeg AI. `(§10.3)`
- [ ] Publier le manifeste : `workpeg ui build ui/` puis `workpeg cdn submit ui/dist/manifest.json --path manifest.json --overwrite`. ⚠️ `ui build` n'écrit **aucun** `manifest.json` s'il n'y a pas de section manifeste → `cdn submit` échoue en ENOENT. `(§6.2)`
- [ ] Se souvenir du **cache d'actions de 15 min par chat** : toujours ouvrir un **nouveau chat** après un changement de manifeste pendant la démo. `(§6.2)`
- [ ] Tester les actions en dev install : `https://developers.workpeg.com/dev-install/safarios`, puis « Install for testing » (obligatoire pour le listener de fonction seulement).

### 2.6 Fonction Python (optionnelle)

- [ ] Si et seulement si `DEV_FUNCTIONS_ENABLED` est actif : `function/app/main.py`, `requirements.txt`, `Dockerfile`, et `workpeg function test` (enveloppes payload / agent / action / post_save). **Chemin non testé sur Python 3.14.** Sinon, documenter que le hook `post_save_hook` est inutilisable et que la synchro par l'UI est le seul chemin. `(R5, §6.2)`

---

## 3. Backend

Le socle est là. Ce qui manque est le **métier** : rien ne produit d'itinéraire, de devis, de réservation, et le chemin d'écriture Workpeg n'est pas branché.

### 3.1 Endpoints — état réel

| Endpoint (§11) | État |
|---|---|
| `POST /api/trips/request` | ✅ implémenté (crée client, voyage `draft`, ligne `channel_messages` `web`, token de voyage, run). Répond en 201. |
| `GET /api/trips/:ref` | ✅ implémenté — mais renvoie `itinerary: null`, `quote: null`, `steps: []` en pratique (voir §3.2). |
| `POST /api/trips/:ref/messages` | ✅ implémenté (202 + `runId`). |
| `POST /api/trips/:ref/quote/accept` | ⚠️ code présent mais **inutilisable** : aucun devis n'est jamais créé, donc répond `404 Quote not found`. |
| `POST /api/trips/:ref/payments` | ✅ implémenté (simulateur + Flutterwave), confirmé par `waitUntil` après un délai. |
| `GET /api/trips/:ref/today` | ✅ implémenté (jour courant en Africa/Kigali, contacts, alertes). |
| `POST /api/trips/:ref/assistant` | ⚠️ implémenté en **classification par mots-clés**, pas en LLM. |
| `POST /api/webhooks/flutterwave` | ⚠️ implémenté (`verif-hash` + revérification) mais **5 tests en échec** et `typecheck` cassé. |
| `POST /sync/snapshot` | ✅ |
| `POST /sync/delta` | ✅ |
| `GET /sync/orders` | ✅ |
| `POST /sync/orders/:ref/claim` | ✅ avec 409 documenté et testé. |
| `POST /sync/order-result` | ✅ |
| `GET /sync/status` | ✅ |
| `POST /api/operator/commands` | ✅ 3 commandes (`who_is_free`, `remind_unpaid`, `report`), déterministes, en cents. **Aucun test dédié.** |
| `POST /api/sim/*` (4) | ✅ 4 routes présentes. Aucun test de scénario de bout en bout. |
| `GET /api/agent-logs` | ✅ |
| `GET /health` | ✅ (renvoie 22 tables à **0 ligne** aujourd'hui). |
| `GET /ws` | ✅ WebSocket uniquement. **Aucun repli SSE**, alors que §11 le prévoit. |

- [ ] **Corriger le générateur de seed du backend** : `backend/scripts/gen-seed-index.mjs` calcule `resolve(here, '../../../seed-data/data')`, ce qui pointe sur `/home/gentil-lenoir/WEB/seed-data/data` (inexistant) au lieu de `…/SafariOS/seed-data/data`. Résultat constaté : `[gen:seed] 0 table(s), 0 row(s)`, `SEED_TABLES = {}` et un `/health` à 0 ligne pour les 22 tables. **Tant que ce chemin est faux, `DATA_MODE=local-seed` ne charge aucune donnée et toute la démo tourisme est vide.** Chemin correct : `../../seed-data/data`.
- [ ] Réparer `backend/test/payments.test.ts` (variable `payload` non définie ligne 560) → `pnpm typecheck` et `pnpm test` doivent repasser au vert.
- [ ] Ramener `pnpm lint` à zéro : **60 erreurs, 16 avertissements** (29 de formatage, 12 `complexity/no*`, 3 `style/use*`, 3 `complexity/use*`, 1 `suspicious/no*`). Le contrat de `§21` exige `pnpm lint && pnpm typecheck && pnpm test` verts.
- [ ] Ajouter les **tests manquants** : `/api/operator/commands` (les 3 commandes), et les 4 routes `/api/sim/*` de bout en bout.

### 3.2 Métier absent du backend

- [ ] **Aucun devis n'est jamais créé** : `computeQuote` n'est appelé **nulle part** dans `backend/src` ; `newQuoteRef` n'est jamais utilisé. Conséquence : `GET /api/trips/:ref` renvoie `quote: null`, `quote/accept` renvoie 404, `payments` échoue faute de facture ouverte. `(§10.1, §13 Phase 3)`
- [ ] **Aucune réservation n'est jamais créée** : `newBookingRef` n'est jamais utilisé, la table `bookings` n'est écrite que par la synchro. Le Réservateur ne bloque rien.
- [ ] **Aucun `trip_steps` n'est créé** dans le chemin de démo : `createStep()` existe mais n'est appelé nulle part. Un voyage demandé reste sans programme.
- [ ] **`itinerary_json` n'est jamais écrit** : toujours `null` à la création. Le planificateur ne produit rien.
- [ ] **Aucun ordre n'est jamais créé** : `nextOrderRef()` est exporté mais jamais appelé ; rien n'écrit dans `agent_orders` hors synchro. Donc le mécanisme « les agents écrivent en ajoutant des ordres » n'existe pas encore. `(R4)`
- [ ] **Brancher `WorkpegWriter`** : il est implémenté et testé (28 tests : format `{data}`, `Idempotency-Key`, 256 Kio, retry 429/5xx, pas de retry sur 4xx/403/413, token bucket par clé et par table, priorité basse pour `agent_logs`) mais `buildServices()` ne l'instancie pas et `TripService.appendRow()` se contente de commenter qu'il « devrait » écrire en mode `workpeg`. Le mode `workpeg` est donc, en pratique, identique au mode `local-seed`. `(§4, R3)`
- [ ] **Écrire la ligne `agent_logs` vers Workpeg en priorité basse** (best-effort, batchable, jetable) en plus du réplica. `(§10.2)`
- [ ] **Appliquer les ordres côté backend** : `applyOrder` n'existe pas ; seul `claim` + `order-result` existent. L'application se fait dans la page Peg (c'est voulu), mais le backend doit écrire la ligne optimiste (`sync_state = "pending"`) après application. `(R4)`
- [ ] **Endpoint de reset démo** : `ReplicaClient.reset()` et `OrchestratorClient.reset()` existent mais **ne sont exposés par aucune route**. Aucun moyen de réinitialiser l'état avant une répétition. `(§13 Phase 4)`
- [ ] **Rate limiting sur l'API touriste publique** : `§11` l'exige (« public, rate-limited »). Il n'y a **aucun** limiteur — le seul existant est le token bucket du `WorkpegWriter`.
- [ ] **Repli SSE** sur `/ws` (ou documenter que le repli est le sondage HTTP `GET /api/agent-logs?since=` toutes les 2 s). `(§11)`
- [ ] **Événements jamais émis alors que déclarés dans le contrat** : `order_created` (0), `quote_ready` (0), `booking_updated` (0), `incident_resolved` (0). Les 11 types existent dans `shared/src/events.ts`, mais 4 ne sont produits par personne.
- [ ] **Statut `in_progress` jamais posé** : aucun code ne fait passer un voyage de `confirmed` à `in_progress`, donc l'écran « Mon voyage » du jour ne s'active pas naturellement.

### 3.3 Paiements

- [ ] Simulateur : fonctionnel (confirmation différée, `payment.succeeded`), testé.
- [ ] Flutterwave : adaptateur écrit, **5 tests rouges**, et 4 hypothèses `VERIFY(flutterwave)` non confirmées (endpoints de création et de vérification, noms de champs, forme du webhook `verif-hash` + `{event, data:{id, tx_ref, flw_ref, amount, currency, status}}`). **Créer `backend/VERIFY.md` (F1–F4)** : il est cité par le code mais n'existe pas.
- [ ] Vérifier la signature **et** revérifier la transaction côté serveur avant de marquer payé (déjà codé, à prouver en sandbox réel).
- [ ] Test de **paiement échoué** : le voyage doit rester `accepted` et le touriste pouvoir réessayer. Un test existe (`payments.test.ts`, « leaves the trip accepted when a payment fails ») mais il est **en échec**.

### 3.4 Déploiement et secrets

- [ ] Renseigner les **6 secrets** exigés par `wrangler.jsonc` : `OPENROUTER_API_KEY`, `WORKPEG_INBOUND_KEYS`, `SYNC_TOKEN`, `FLW_PUBLIC_KEY`, `FLW_SECRET_KEY`, `FLW_WEBHOOK_HASH`. Aujourd'hui : aucun.
- [ ] Créer **`backend/.dev.vars.example`** (absent) avec les 6 secrets + les variables locales.
- [ ] Passer `ALLOWED_ORIGINS` à l'origine réelle de l'app touriste déployée (aujourd'hui : `localhost:5173,localhost:8788`).
- [ ] Remplacer `DATA_MODE=local-seed` par **`DATA_MODE=workpeg`** pour la démo (le `wrangler.jsonc` est encore en `local-seed`).
- [ ] Poser `DEMO_MODE=false` hors démo (le fichier est en `true` de façon permanente : les simulateurs sont ouverts à tous sans jeton).
- [ ] Déployer réellement (`wrangler deploy`) et appliquer la migration `v1` des 3 classes SQLite. `--dry-run` passe, aucun déploiement n'a eu lieu.
- [ ] Choisir et fixer les modèles `OPENROUTER_MODEL` / `OPENROUTER_MODEL_FALLBACK` (aujourd'hui `openai/gpt-4o-mini` / `openai/gpt-4.1-mini`, non vérifiés « tools »).

---

## 4. Agents IA (`agents/` — dossier absent)

Rien n'existe. Le backend tourne avec `StubAgentRunner` : chaque agent « exécute » 1 à 4 outils factices qui renvoient `{ok: true, stub: true}`.

### 4.1 Infrastructure

- [ ] Créer le package `@safarios/agents` et l'**enregistrer dans `pnpm-workspace.yaml`**.
- [ ] `src/llm/openrouter.ts` : client `fetch` sur `POST https://openrouter.ai/api/v1/chat/completions`, boucle de tool calling, timeout 45 s, 1 retry, bascule sur le modèle de repli, max 8 itérations d'outils.
- [ ] `src/ports.ts` : interfaces `ReplicaReader`, `WorkpegWriter`, `EventBus`, `Clock`, `PaymentProvider`.
- [ ] `src/orchestrator/` : machine à états (routage événement → agent) — la table existe déjà dans `backend/src/orchestrator/stub-runner.ts` et doit être déplacée/partagée, pas dupliquée.
- [ ] Brancher le runner réel dans `OrchestratorDO` : le constructeur accepte déjà un `AgentRunner` (`runner ?? new StubAgentRunner()`), il suffit de l'injecter.
- [ ] `zod-to-json-schema` pour dériver les schémas d'outils depuis le contrat `shared/`.

### 4.2 Les 6 agents (1 prompt anglais + 1 toolset chacun)

- [ ] **1. Planner** — outils : `extract_request`, `list_itinerary_templates`, `search_locations`, `search_activities`, `search_accommodations(location, tier, dates, rooms)`, `get_trajet(from, to)` (renvoie `not_offered`), `check_permit_availability(type, date, qty)`, `validate_itinerary(itinerary)`. Sortie : un `Itinerary` **validé par le code** ou un « je ne peux pas construire parce que… » explicite. `(§10)`
- [ ] **2. Booker** — outils : `check_availability`, `hold_room`, `hold_permit`, `assign_vehicle`, `assign_driver`, `assign_guide`, `release_hold`. Sortie : lignes `bookings` en `held` + mise à jour des `trip_steps` par ordres. `(§10)`
- [ ] **3. Finance** — outils : `compute_quote` (appelle `shared/pricing`), `create_quote_draft`, `explain_quote` (texte LLM seulement), `create_invoice`, `record_payment`, `compute_commissions`, `list_unpaid`. **Aucun prix ne sort du LLM.** `(R7, §10)`
- [ ] **4. Trip Monitor** — outils : `get_trip_schedule`, `shift_transfer`, `find_free_driver`, `find_free_vehicle`, `reassign_driver`, `reassign_vehicle`, `notify_hotel`, `notify_tourist`, `propose_alternative_activity`, `mark_incident_resolved`, `escalate_to_operator`. Sortie : ordres + notifications + `incidents.resolution_summary` expliquant chaque décision. `(§10)`
- [ ] **5. Operator Assistant** (repli documenté de Workpeg AI) — outils : `who_is_free(date)`, `list_unpaid`, `draft_reminders` (brouillons seulement, **n'envoie jamais**), `generate_report(period)`. `(§10.3)`
- [ ] **6. Travel Assistant** (lecture seule) — outils : `get_trip`, `get_today_schedule`, `get_contacts`, `get_tourist_notes`. Réponse courte, dans la langue du touriste. `(§10)`

### 4.3 Règles et repli

- [ ] Chaque prompt système doit dire : n'utiliser que les données des outils, ne jamais inventer prix/disponibilité/trajet, répondre dans la langue du touriste, rester court, et si un trajet manque, dire qu'il n'est pas proposé et inviter à contacter l'opérateur. `(§10)`
- [ ] **Repli déterministe** si le LLM échoue ou dépasse le timeout : prendre le modèle le plus proche **inchangé** et calculer quand même le devis en code, pour que la démo ne bloque jamais. Le drapeau `usedFallback` existe déjà sur l'enregistrement de run. `(§10.1)`
- [ ] Idempotence par `event_id` (déjà assurée par `OrchestratorDO`).
- [ ] Tests `agents/test/` avec **LLM simulé** : fixtures d'appels d'outils enregistrées, un test par handler, un test par boucle d'agent, les transitions de l'orchestrateur, le repli sur timeout et sur JSON invalide. `(§14)`
- [ ] Script `pnpm --filter @safarios/agents smoke` (vrai OpenRouter, manuel, hors CI).

---

## 5. App touriste (`tourist-web/` — dossier absent)

- [ ] Scaffolder : `pnpm create vite@latest tourist-web -- --template react-ts`, puis `react-router`, `@tanstack/react-query`, `tailwindcss@4` + `@tailwindcss/vite`.
- [ ] Enregistrer le package dans `pnpm-workspace.yaml`.
- [ ] **Home** : pitch + champ de saisie → `POST /api/trips/request`.
- [ ] **Chat** : conversation, ajustements → `POST /api/trips/:ref/messages`, affichage du devis à chaque version, `v1` marqué `superseded`.
- [ ] **Quote** : lignes, `notes_touriste` par trajet, total, acompte, bouton accepter → `POST /api/trips/:ref/quote/accept`.
- [ ] **Pay** : Mobile Money / carte → `POST /api/trips/:ref/payments`, état `simulated`, gestion de l'échec et du réessai.
- [ ] **MyTrip** : programme du jour (`GET /api/trips/:ref/today`), contacts chauffeur/guide, alertes d'incident, questions → `POST /api/trips/:ref/assistant`.
- [ ] `src/lib/api.ts` + `src/lib/ws.ts` typés depuis `shared/` : `Authorization` par `x-trip-token` (le nom du header est `x-trip-token`, ou `?token=` pour un upgrade WS).
- [ ] **Panneau « ce que font les agents »** : petit flux en direct (room `trip:<ref>`) sur `agent_log`.
- [ ] `tourist-web/.env.example` avec `VITE_API_BASE_URL`, `VITE_WS_URL` — **valeurs publiques uniquement**.
- [ ] **CORS** : ajouter l'origine de l'app déployée à `ALLOWED_ORIGINS` (le backend autorise déjà `localhost:*` et `*.workpeg.com`).
- [ ] **Hébergement** : Workers static assets **ou** Pages — décision ouverte, à figer dans un ADR, puis config de déploiement.
- [ ] Mobile-first (les touristes sont sur téléphone), formulaires accessibles, UI en anglais. `(§18)`
- [ ] Tests composants (Vitest + Testing Library) et, si le temps le permet, Playwright sur le chemin chat → devis → acceptation → paiement → Mon voyage.

---

## 6. Données de démo

- [ ] **Confirmer les 107 valeurs `_verify`** contre des sources officielles, par ordre d'impact : le **permis gorille à 1 500 $** (il conditionne toute l'économie de la démo), les 3 quotas, les 3 frais d'entrée de parc, les 22 prix de trajet et les 22 durées de route, les 17 tarifs d'hébergement et 17 commissions, les 4 tarifs de guide, les 11 coûts d'activité, l'heure d'arrivée du **QR 1385 le 2026-12-05**, la TVA. Le détail par ligne est dans `seed-data/data/_sources.json`.
- [ ] Mettre à jour `_sources.json` et `docs/seed-data-sources.md` en même temps que toute correction (le validateur vérifie les deux sens).
- [ ] **Résoudre le trou de contrat des modèles d'itinéraire** : `shared/src/schema/tables.ts` n'a **aucune table** pour les 4 modèles. Aujourd'hui `templates.json` est validé par un schéma local mais n'est chargé ni par le Peg ni par le backend. Décision requise (§1), puis implémentation.
- [ ] **Préconditions du scénario de démo** à vérifier après tout rééquilibrage des données : après 4 h de retard, Eric Habimana n'est plus libre et **exactement un** autre chauffeur l'est (Alice Mukamana) ; un véhicule de rechange libre + Jean-Baptiste Nkurunziza libre pour la panne ; Akagera fermable avec l'alternative du bateau Lake Ihema (moins cher de 35 $/personne → ordre à risque élevé) ; Kigali → frontière de Goma sans `trajet`.
- [ ] **Assumer et expliquer l'écart 4 000 $ → 6 000 $** dans la démo (deux permis gorille à 1 500 $ rendent 6 jours impossibles à 4 000 $). C'est la meilleure preuve que le Financier calcule.
- [ ] Charger les 239 lignes dans les Tables Workpeg depuis le bouton « Load demo data » et **prouver l'idempotence** (deux clics = 239 lignes, pas 478). Aucune clé inbound ne peut être créée avant l'octroi du scope.
- [ ] Vérifier que `ref` est **unique par table** sur les 239 lignes (déjà testé côté `seed-data`, à revérifier sur les données réellement chargées dans Workpeg).

---

## 7. Tests

### 7.1 Matrice du §14

| Couche | État |
|---|---|
| `shared/` (Vitest) | ✅ 201 tests : pricing (chaque type de ligne, arrondis marge/TVA/acompte, `route_not_offered`, dépassement de budget), validation d'itinéraire, IDs, aller-retour des schémas zod. |
| `seed-data/` | ✅ 93 tests : contrat, intégrité, itinéraires, scénario de démo, fautes du validateur, générateur. |
| `agents/` (LLM simulé) | ❌ inexistant. |
| `backend/` (vitest-pool-workers) | ⏳ 167/172 : validation zod, auth (`X-Sync-Token`, `tripToken`), ReplicaDO snapshot/delta, RealtimeHub + hibernation, `WorkpegWriter` (28 tests), webhook Flutterwave (**5 en échec**), simulateurs (**aucun test de scénario**). |
| Peg | ❌ impossible : `workpeg ui build` échoue. |
| `tourist-web/` | ❌ inexistant. |
| Smoke LLM réel | ❌ inexistant. |

- [ ] Rendre la suite **verte** : `pnpm lint && pnpm typecheck && pnpm test`. Aujourd'hui : lint 60 erreurs, typecheck 1 erreur, tests 5 échecs.
- [ ] Ajouter l'étape CI qui vérifie `pnpm gen --check` (le garde-fou existe, aucun `.github/` ne l'exécute).

### 7.2 Les 3 imprévus, en automatisé **et** en direct (6 cases de `tasks.md`)

- [ ] **Imprévu 1 — vol retardé de 4 h, test automatisé** (`local-seed`, LLM simulé) : `POST /api/sim/flight-delay {tripRef, hours: 4}` → le Trip Monitor décale le transfert aéroport, constate que le chauffeur assigné est occupé, réassigne le seul chauffeur libre, prévient l'hôtel (message simulé) et le touriste ; incident `resolved` avec résumé. **Aucun test de ce type n'existe.**
- [ ] **Imprévu 1 — passage en direct** (Peg ouvert, `DATA_MODE=workpeg`).
- [ ] **Imprévu 2 — panne de véhicule, test automatisé** : `POST /api/sim/vehicle-breakdown {vehicleRef}` → véhicule `broken`, réassignation d'un véhicule **et** d'un chauffeur libres sur les étapes touchées, sans double réservation.
- [ ] **Imprévu 2 — passage en direct**.
- [ ] **Imprévu 3 — parc fermé par la météo, test automatisé** : `POST /api/sim/park-closed {parkRef, date}` → activité remplacée par une alternative le même jour dans la même zone, différence de prix recalculée par le Financier (code), touriste prévenu, changement à risque élevé soumis à approbation.
- [ ] **Imprévu 3 — passage en direct**.

### 7.3 Les 3 autres tests explicitement exigés

- [ ] **« Kigali → Goma » refusé** : la demande doit répondre « trajet non proposé, contactez l'opérateur ». Le cas est couvert dans `shared/pricing.test.ts` et dans les fixtures backend (route volontairement absente), **mais aucun test de bout en bout ne prouve que la réponse affichée au touriste est correcte** — à faire une fois le Planner écrit.
- [ ] **Double réservation refusée** : deux runs concurrents ne doivent pas réserver le même chauffeur/véhicule/guide ; sérialisation par ressource via `OrchestratorDO` + vérification contre le réplica et les holds en attente. **Aucun test n'existe.**
- [ ] **Échec de paiement** : le voyage reste `accepted`, le touriste peut réessayer. Test écrit mais **en échec**.
- [ ] Seuil d'acceptation du §13 : devis + itinéraire en **< 60 s** pour la demande de démo ; aller-retour d'un ordre en **< 10 s**.

---

## 8. Démo et soumission

- [ ] Écrire **`scripts/demo-reset`** (le dossier `scripts/` n'existe pas) : vide le réplica, recharge le seed, réinitialise les runs, affiche les instructions pour le bouton « Load demo data » du Peg. Il faut d'abord exposer une route de reset (§3.2).
- [ ] Exposer l'état de départ du scénario : Sarah & Tom Miller existe, son vol est à l'heure, le véhicule et les chauffeurs sont dans la configuration attendue par `demo-scenario.json`.
- [ ] Répéter les **5 minutes du §16 trois fois de suite depuis un reset**, page opérateur ouverte, sur le portable et le réseau de la démo : 0:00 pitch → 0:30 demande → 1:30 ajustement d'hôtel → 2:00 acceptation + acompte → 2:45 vol retardé → 3:45 « weekly report » à Workpeg AI → 4:30 conclusion.
- [ ] Préparer les **lignes de secours** : imprévu 2 ou 3 si le temps le permet, et la démonstration du refus « Kigali → Goma ».
- [ ] **Enregistrer la vidéo de secours** (démo complète, écran + voix). Obligatoire au §21.
- [ ] Écrire `docs/demo-checklist.md` (liste de vérification du jour J : réseau, onglets, secrets, mode de données, reset, vidéo prête).
- [ ] **Répondre aux 3 commandes opérateur** via Workpeg AI (« who is free tomorrow? », « remind unpaid invoices », « weekly report ») — le repli backend existe et fonctionne, le chemin Workpeg AI n'a jamais été testé.
- [ ] Rédiger `README.md` : comment lancer `shared`, `seed-data`, `backend`, `tourist-web`, le Peg, et comment jouer la démo. `(§21)`
- [ ] Mettre à jour le journal des décisions de `PLAN.md` avec toutes les décisions prises depuis le 17 nov. 10 h 50. `(R14)`
- [ ] **Soumission avant le J2 18 h 00 CAT (12 déc.)** : `workpeg project submit 1.0.0 --dry-run` → `workpeg project submit 1.0.0` (branche dev) → `workpeg project submit main:1.0.0`. **Gentil exécute, Cursor prépare.** `(§6.2, §21)`
- [ ] Tagger `demo-v1` / `demo-v2` sur `main` aux états démontrables. Aucun tag aujourd'hui.

---

## 9. Décisions encore ouvertes

### 9.1 Dans `PLAN.md` → « Questions ouvertes »

- [ ] Comment le hackathon impose l'usage de Workpeg, et si le **code externe** est accepté (React + Hono hors Peg). Décision « Validé » côté projet, **non confirmée par les organisateurs**.
- [ ] **Travail préalable autorisé ?** La construction a démarré le 17 nov. sur autorisation de Gentil, mais la question reste ouverte vis-à-vis du règlement.
- [ ] **Frais de compte développeur de 75 $** : applicables aux participants ? (décision « Reportée » le 14 nov.)
- [ ] **Nom du coéquipier et répartition finale.**

### 9.2 Hypothèses techniques non vérifiées

- [ ] `shared/VERIFY.md` **V5** — une colonne `sync_state` (réplica uniquement) envoyée à une table Workpeg qui ne la déclare pas : rejet ou ignorance silencieuse ? Contournement en place (`workpegColumns()` la filtre).
- [ ] `shared/VERIFY.md` **V7** — taux et assiette de la TVA rwandaise (voir §1).
- [ ] `shared/VERIFY.md` **V8** — forme du webhook Flutterwave (`verif-hash`, `{event, data:{...}}`) : docs non consultées.
- [ ] `shared/VERIFY.md` **V9** — Workpeg rejette-t-il vraiment un `number` hors bornes / décimal ? (le contrat valide déjà en `.int()` de son côté).
- [ ] `shared/VERIFY.md` **V10** — `datetime` + `metadata: {datatype: "date"|"time"}` : toutes nos dates et heures sont en `text`.
- [ ] **`sync_token` comme authentification Peg → backend** : aucune solution documentée meilleure. `VERIFY(workpeg)` à lever ou à assumer explicitement.
- [ ] **`backend/VERIFY.md` n'existe pas** alors que `payments/flutterwave.ts` y renvoie (F1–F4). À créer.

### 9.3 Décisions déférées à Gentil

- [ ] **Hébergement de `tourist-web`** : Workers static assets ou Pages. `(§6.5, §20)`
- [ ] **Stockage des modèles d'itinéraire** : nouvelle table au contrat, ou code dans `agents/`. `(docs/seed-data-sources.md §3.1)`
- [ ] **Modèles OpenRouter** à retenir (outils supportés, coût, latence) et confirmation que la clé a du crédit.
- [ ] **Comportement de la démo sur les ordres à faible risque** : déjà tranché le 17 nov. (auto-application activée). À vérifier que le réglage `auto_apply_low_risk_orders = true` est bien présent dans la table `settings` du Peg de démo — il l'est dans `seed-data/data/settings.json`, pas encore dans Workpeg.

### 9.4 Questions adressées aux organisateurs (21 au §20) — brouillon à préparer

- [ ] Priorités : Q1 (Peg obligatoire ?), Q2 (enregistrement anticipé / accélération), Q3 (75 $), Q4 (comment la démo est jugée sans builder), Q13 (octroi du scope `inbound` avant le 11 déc.), Q14 (`DEV_FUNCTIONS_ENABLED`), Q16 (alias abstrait pour `compose`), Q20 (`workpeg project submit` exigé ?).

---

## Hors périmètre hackathon (volontairement exclus — ne pas lister comme manquant)

Ces éléments sont explicitement **roadmap** dans `prompt.md §19` et `PLAN.md` : niveau 2 de tarification (distance × tarif/km), multi-devises / promotions / saisons, vraies API de vols et de météo, WhatsApp Business et e-mail réels, MTN MoMo / Airtel Money / cartes en production, connexion aux systèmes hôteliers et aux permis RDB réels, optimisation automatique et géolocalisation des ressources, comptabilité et exports fiscaux, segmentation CRM et marketing, graphiques et prévisions avancés, commandes libres de l'assistant opérateur, annulation d'une action d'agent et validation humaine fine, multi-agences, voix / multilingue / photos côté touriste, notifications WhatsApp/SMS du Travel Assistant, mode hors ligne.

**Niveau 3 (« sur devis », ex. Kigali → Goma avec tarification manuelle)** : optionnel, « seulement s'il reste du temps ». Le champ `sur_devis` existe déjà dans le contrat et le cas `on_quote` est distingué de `missing` dans `pricing.ts` ; l'interface opérateur correspondante n'est pas à faire avant le reste.

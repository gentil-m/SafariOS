# RESTE À FAIRE — Safari OS (Workpeg Kigali Tourism Hackathon 2026)

> **Audit du 17 novembre 2026, 15 h 45** (heure locale). Sources : `prompt.md` (spécification),
> `PLAN.md`, `tasks.md`, les ADR `docs/adr/001` à `007`, `backend/VERIFY.md`, `peg/safarios/VERIFY.md`,
> `shared/VERIFY.md`, et **exécution réelle** de ce qui est décrit ci-dessous (backend lancé, agents
> exécutés, incidents joués, `scripts/demo-reset.ts` exécuté).
>
> ⚠️ Ce document remplace l'audit du 17 nov. 11 h 50, qui annonçait « ~35 % du projet existe » et
> « le produit n'est pas démontrable ». **C'était vrai à 11 h 50 ; ce n'est plus le cas.** Les six
> derniers commits (`0944f4f` → `121aba0`) ont livré `agents/`, `peg/`, `tourist-web/`, les
> simulateurs et le chemin de démonstration complet.

---

## Verdict

**Le code est fait. Ce qui reste n'est pas du code.**

Mesuré le 17 novembre à 15 h 45 :

- `pnpm -r typecheck` : propre sur 6 paquets.
- `pnpm test` : **709 tests verts**, 42 fichiers (shared 201, seed-data 93, agents 162, tourist-web
  67, backend 186).
- `pnpm lint` (biome) : **0 erreur**, 40 avertissements, tous `noExcessiveCognitiveComplexity`.
- **Le parcours complet a été exécuté avec le modèle DeepSeek réel** (clé valide,
  `keyConfigured:true`), quatre runs d'affilée : demande → devis v1 **5 278,73 $** (12 étapes,
  6 jours, `fallback=false`) → acceptation → facture **1 583,62 $** → paiement → **9 réservations** →
  vol retardé → incident **`resolved`** nommant Alice Mukamana. Coût réel **0,1078 $**,
  372 737 jetons, ~4 min. Le même parcours a aussi été joué sans clé (5 889,38 $, 13 étapes).
- **Un défaut grave a été trouvé par ce run** : la révision (« cheaper hotel in Rubavu ») bascule en
  repli déterministe et transforme le trajet en 3 jours « Akagera Safari » à 1 289 $. Voir A1.
- `scripts/demo-reset.ts` remet le réplica à l'état du seed (22 tables, 239 lignes), de façon
  idempotente et vérifiée.
- `docs/demo-runbook.md` existe : prérequis, ordre de démarrage, script des 5 minutes, tests
  d'incident, modes de panne, checklist.

**Le risque n° 1 de la démo du 11-12 décembre n'est plus technique.** Il tient en quatre phrases :

1. **Aucune ligne n'a jamais atteint une vraie table Workpeg.** Le chemin d'écriture entrant est
   testé (28 tests) contre un faux serveur, et `DATA_MODE=workpeg` n'a jamais été exécuté contre
   `api.workpeg.com`.
2. **Le Peg n'est pas approuvé.** Il existe (14 pages, 22 actions, 4 skills, 6 675 lignes de Python)
   et `workpeg ui build` passe, mais il n'a jamais été ouvert dans une session Workpeg réelle.
3. **L'octroi du scope `inbound` n'est pas confirmé.** Sans lui, `create_inbound_key` renvoie 403 et
   tout le chemin d'écriture des agents est mort.
4. **Les trois applications n'ont jamais tourné ensemble, une seule fois.** Backend et app touriste,
   oui. Le Peg avec les deux autres, non.

Et deux risques administratifs, avec des dates dures, qui appartiennent à Gentil seul :

- **La candidature au hackathon doit être déposée avant le 4 déc. 2026 à 23:59 CAT.**
- **Le Peg doit être enregistré avant le 1er déc.** (l'approbation prend jusqu'à 3 jours ouvrés).

Rien de ce qui reste à coder ne remplace ces deux dates.

---

## Tableau d'état

| Partie | État | Ce qui existe concrètement |
|---|---|---|
| `shared/` — le contrat | ✅ **fait** | 16 fichiers source, 9 de test, **201 tests**. 22 tables (schéma zod strict + colonnes + générateurs de `ref`), pricing (`computeQuote`, `route_not_offered`), validation d'itinéraire, `events.ts`, `orders.ts` (+ `classifyRisk`), `money.ts`, `settings.ts`, schémas API de tous les endpoints. `shared/VERIFY.md` garde 5 items ouverts : V5, V7, V8, V9, V10. |
| `seed-data/` — données de démo | ✅ **fait** | 25 fichiers JSON : 22 tables (**239 lignes**), `templates.json` (4 modèles), `demo-scenario.json` (3 imprévus + route Goma), `_sources.json` (**107 entrées à vérifier**). Validateur : `239 rows, 0 warning`. 5 fichiers de test, **93 tests**. Générateur Peg : `pnpm gen --check` → à jour. |
| `backend/` — Hono + DO | ✅ **fait** | 49 fichiers source, 10 fichiers de test, **186 tests**. 3 Durable Objects réels (`ReplicaDO` SQLite, `RealtimeHub` hibernation, `OrchestratorDO` alarmes). 22 routes. Runner réel branché (`RealAgentRunner`), runner stub conservé. Prix calculés par `compute_quote` uniquement. `backend/VERIFY.md` : ce qui est prouvé, et ce qui est supposé. |
| `agents/` — les 6 agents | ✅ **fait** | 30 fichiers source, 9 de test, **162 tests**. Planner, Booker, Finance, Trip Monitor, Operator Assistant, Travel Assistant. Prompts anglais, outils typés, repli déterministe par agent, budget de jetons, `mergeRequests` (voir défaut §A). Client compatible OpenAI (DeepSeek, OpenRouter). |
| `tourist-web/` — React | ✅ **fait** | 40 fichiers source, 9 de test, **67 tests**. Home, Chat, Quote, Pay, My Trip, panneau d'activité des agents, client WS avec repli sondage, `ErrorBoundary`. |
| `peg/` — Peg opérateur | ✅ **fait, jamais exécuté** | 19 fichiers Python (6 675 lignes de pages), 14 pages, 22 actions, 4 skills, `workpeg.json` avec `"scopes": ["inbound"]`. `peg/safarios/VERIFY.md` liste 10 hypothèses de plateforme non vérifiables localement (V1–V10) et 1 écart de contrat réglé côté backend. |
| `scripts/` — outillage | ✅ **fait** | `demo-smoke.ts` (run live réel, ~0,07 $, hors CI) et `demo-reset.ts` (nouveau : 22 tables, 239 lignes, idempotent, `--check`, sortie non nulle si le backend est injoignable). |
| `docs/` | ✅ **fait** | `01`–`04`, 6 ADR, `seed-data-sources.md`, `backend/VERIFY.md`, `peg/safarios/VERIFY.md`, **`demo-runbook.md`** (nouveau). `README.md` reste court et renvoie à `PLAN.md`. |
| Déploiement | ❌ **absent** | Aucun `wrangler deploy` n'a eu lieu, aucun compte Cloudflare configuré, aucun secret posé en production. La démo tourne en local. |
| CI | ❌ **absent** | Aucun `.github/`. Les contrôles (`typecheck`, `test`, `gen --check`) existent mais personne ne les exécute automatiquement. |
| Tags | ❌ **absent** | 9 commits, **aucun tag**. §21 demande `demo-v1`. |

**Outillage local vérifié** : Node `v24.14.0` (⚠️ `.nvmrc` dit `22`), pnpm `12.8.1`, Python `3.14.4`,
`workpeg 0.167.0`, `wrangler 4.163.0`. `mkcert` non installé, port 443 non débloqué.

**Git** : `main` à `121aba0`, **aucun remote**. Les trois livrables de cet audit sont non commités
(`scripts/demo-reset.ts`, `docs/demo-runbook.md`, ce fichier).

---

## 1. Blocages externes — Gentil uniquement, avec les dates

Ces items ne dépendent d'aucun code, et deux ont une date dure.

- [ ] **Déposer la candidature au hackathon avant le 4 déc. 2026 à 23:59 CAT** — 17 jours à partir
      d'aujourd'hui. **Si cette date est manquée, tout le reste ne sert à rien.**
- [ ] **Enregistrer le Peg `safarios` (« New peg ») depuis l'entreprise de développement — au plus
      tard le 1er déc.** L'approbation prend jusqu'à 3 jours ouvrés. Sans elle : pas de
      `--fake-cloud`, pas de `WORKPEG_PK`, pas de `cdn submit`, pas de Workpeg AI.
- [ ] **Demander l'octroi du scope `inbound` à l'entreprise.** Déclarer `"scopes": ["inbound"]` dans
      `workpeg.json` ne suffit pas (R3). Sans l'octroi, `create_inbound_key` renvoie 403 et **tout le
      chemin d'écriture des agents est mort**. C'est le point n° 1 du `peg/safarios/VERIFY.md` (V1).
- [ ] Créer les **deux entreprises Workpeg** (développement + production). Ne jamais développer
      contre les lignes de production.
- [ ] **Générer `WORKPEG_PK`**, dans le shell uniquement, jamais dans un fichier du dépôt.
- [ ] **Recharger le solde DeepSeek.** ~0,89 $ aujourd'hui, soit **~8 répétitions à 0,10 $** (mesuré :
      un parcours complet = 4 runs, 372 737 jetons, 0,1078 $ — plus cher que les 0,07 $ du brief).
      En dessous de 0,30 $, la répétition générale ne peut plus être faite.
- [ ] Créer le **compte Cloudflare** et lancer `wrangler login`, **si** la démo doit tourner sur un
      Worker déployé plutôt qu'en local. Décision non prise (voir §5).
- [ ] Récupérer les **clés sandbox Flutterwave** (`FLW_PUBLIC_KEY`, `FLW_SECRET_KEY`,
      `FLW_WEBHOOK_HASH`). **Optionnel** : `PAYMENT_PROVIDER=simulator` est la valeur par défaut et
      suffit pour la démo.
- [ ] Installer **mkcert** (`sudo apt install mkcert libnss3-tools && mkcert -install`) et débloquer
      le **port 443**. Prérequis de `workpeg ui serve --fake-cloud`. Jamais `workpeg` en sudo.
- [ ] **Écrire aux organisateurs** (contact@workpeg.com) pour les questions du §20. Les 4 urgentes :
      travail préalable autorisé ? code externe accepté ? frais de 75 $ applicables ? comment la démo
      est-elle jugée si le builder ne tourne pas ?
- [ ] **Confirmer le taux de TVA rwandaise** (18 % par défaut) et son assiette. Le taux est en
      `settings.tax_pct`, corrigeable sans rebuild.
- [ ] **Confirmer le nom du coéquipier et la répartition finale.**
- [ ] **Trancher l'hébergement de `tourist-web`** : Workers static assets ou Pages. `docs/adr/006`
      existe mais la décision de déploiement n'est pas exécutée.

---

## 2. Ce que la démo exige encore, et qui n'est pas du code

### 2.1 Le trou de la synchronisation Peg ↔ backend — **le plus grave**

Le module de synchronisation existe **côté backend** (`/sync/snapshot`, `/sync/delta`,
`/sync/orders`, `claim`, `order-result`, `/sync/status`) et il est testé. **Aucune page du Peg ne
l'appelle.** Vérifié : les seuls appels sortants du Peg sont `claim`, `order-result`,
`/sync/status`, `/api/agent-logs` et `/api/sim/*` (`rg 'http\.(get|post)' peg/safarios/ui`).

Conséquence mesurée : le Peg lit **ses** tables Workpeg, le backend écrit dans **son** réplica, et
les deux ne convergent jamais. Un trajet créé par l'app touriste n'apparaît pas dans le Peg.

- [ ] **Prototype aller-retour option B** (§13 Phase 1, jamais réalisé) : le backend ajoute une ligne
      `agent_orders` → la page Peg ouverte l'applique → le changement revient au réplica → l'événement
      s'affiche. Critère : **< 10 s**. Bloqué par l'approbation du Peg ; dégradable en `ui serve` +
      clé collée à la main, mais **le risque reste ouvert**.
- [ ] Décider si l'on pousse par snapshot au montage d'une page, ou par `on_table_change` → delta.
      La première version peut être un bouton « Push to backend » sur la page Admin : visible,
      répétable, honnête.
- [ ] Tant que ce n'est pas fait : **ne pas montrer les deux écrans comme une seule base.** Le
      runbook (§6.2) explique quoi dire.

### 2.2 Le Peg, à ouvrir pour de vrai

- [ ] Charger les 239 lignes par « Load demo data » et **prouver l'idempotence** : deux clics = 239
      lignes, pas 478.
- [ ] Renseigner `settings.backend_url` et `settings.sync_token` (le seed les laisse vides), puis
      « Check now ».
- [ ] Confirmer `auto_apply_low_risk_orders = "true"` **dans la table du Peg** (le seed la met à
      `true`, mais le Peg a sa propre copie).
- [ ] Vérifier `via.key = "ref"` sur les 6 actions `get_*`/`update_*` (VERIFY V2) : nécessite Workpeg AI.
- [ ] Vérifier `via.filters` (V3) sur les 11 actions `list_*`.
- [ ] Tester les 3 commandes opérateur via Workpeg AI (« who is free tomorrow? », « remind unpaid
      invoices », « weekly report »). Le repli backend (`POST /api/operator/commands`) existe et
      fonctionne ; le chemin Workpeg AI n'a jamais été exécuté.
- [ ] Vérifier `create_inbound_key` / `get_inbound_keys` / `revoke_inbound_key` sur la page Admin
      (V1) — 403 signifie grant manquant, pas bug.

### 2.3 Le mode `DATA_MODE=workpeg`

- [ ] **Le faire tourner une fois de bout en bout.** Mesuré : en `workpeg`, le réplica ne se seed
      plus tout seul (`backend/src/do/replica.ts:406`), donc `/health` renvoie 22 tables à 0 ligne et
      une demande de trajet donne `quote: null`, `reason: pending`. **`demo-reset` comble ce trou** :
      il remplit le réplica par snapshot, et un devis v1 à 5 889,38 $ est ensuite produit (mesuré).
      Reste à le faire avec le Peg ouvert.
- [ ] Poser `WORKPEG_INBOUND_KEYS` (11 tables) dans les secrets du Worker, **après** l'octroi du
      scope.
- [ ] Vérifier qu'un ordre à faible risque est appliqué **par le Peg** et non deux fois (retirer
      `ORDER_APPLIER=local` dès que le Peg est ouvert : deux applicateurs se disputeraient les ordres).

---

## 3. Code restant — peu, et connu

### 3.1 Défauts trouvés pendant cet audit (à corriger, avec l'emplacement exact)

- [ ] **A1 — La révision casse le trajet, et ce n'est pas qu'un problème de repli.** **Mesuré deux
      fois, dont une avec le modèle réel.**
      *Sans clé* : « cheaper hotel in Rubavu » → 3 jours, **1 289,15 $** (au lieu de 6 jours et
      5 889,38 $).
      *Avec DeepSeek* : demande initiale `fallback=false` à 5 278,73 $ / 12 étapes, puis révision
      `fallback=true`, devis v2 **1 289,15 $**, itinéraire **3 jours**, et le planificateur choisit un
      **autre modèle** (« Akagera Safari » au lieu de « Gorillas + Lake Kivu »). Le run a consommé
      20 appels d'outils et 12 tours de modèle sans converger ; le harness a écrit
      `deterministic_fallback` (`agents/src/agents/planner/index.ts:537-561`).
      Deux causes : (a) `mergeRequests` (`agents/src/domain/request.ts:305`) est exporté mais
      **jamais appelé**, donc le planificateur déterministe ne voit pas la durée ni le pax de la
      demande initiale ; (b) le planificateur LLM ne converge pas sur une révision dans son budget.
      **C'est le défaut n° 1 pour la démo.**
      *Contournement immédiat, dans le runbook (§6.4) : ne pas jouer l'étape de révision.*
      *Correctif : passer `mergeRequests` dans les faits du run et le consommer côté planificateur,
      avec un test qui échoue sur la durée perdue.*
- [ ] **A2 — `TripService.appendRow` n'écrit jamais vers Workpeg.** Son commentaire affirme le
      contraire (`backend/src/services/trips/service.ts:505-516`). Conséquence : en `workpeg`, les
      lignes du parcours touriste (client, trajet, message, facture, paiement) restent dans le
      réplica. Mesuré : 15 `workpeg inbound write failed` (`reason: no_key`) sur une seule demande.
- [ ] **A3 — Le reset ne vide pas les runs de l'orchestrateur.** Chaque `OrchestratorDO` garde sa
      table `runs` et aucune route HTTP ne la vide (`backend/src/do/orchestrator.ts:1073`) ; `POST
      /sync/snapshot` ne traite que le réplica. Mesuré : après reset, 2 runs d'incident subsistent
      pour le trajet de Sarah. Sans effet sur la démo, mais l'écran « Agent log » garde un historique.
- [ ] **A4 — Le réservateur passe aussi en repli avec le modèle réel.** Mesuré sur
      `payment.succeeded` : `fallback=true`, 32 itérations, **9 réservations** au lieu des 4 du
      premier passage. Le résultat est acceptable, mais ce n'est pas le modèle qui a décidé — un
      point à assumer si le jury demande « qui a réservé ? ».
- [x] ~~A5 — Un seul incident de panne produit deux runs.~~ **Retiré après vérification** : c'étaient
      deux appels distincts, et le second a survécu au reset parce que le reset ne vide pas les runs
      (A3). Un appel = un run, re-vérifié. Ne pas le compter comme défaut.

### 3.2 Travail explicitement prévu, non fait

- [ ] **`scripts/demo-reset.ts`** — ✅ **fait** dans cet audit. (Le brief le listait comme restant.)
- [ ] **Prototype aller-retour option B** — cf. §2.1. Le seul chantier de code qui reste **avant** la
      démo, et il est bloqué par l'approbation.
- [ ] **Polissage d'intégration.** Ce que le runbook a révélé et qui mérite un correctif : A1 en
      priorité, puis A2, A3, A4.
- [ ] **`README.md`** : 24 lignes, renvoie à `PLAN.md`. Il devrait au minimum dire comment lancer les
      trois processus — c'est aujourd'hui dans `docs/demo-runbook.md`.
- [ ] **`.github/workflows`** : exécuter `gen --check`, `typecheck`, `test`, `biome check`. Les
      garde-fous existent, personne ne les déclenche.
- [ ] **`backend/.dev.vars.example`** : n'existe pas. Le runbook (§2.1) documente les 6 secrets et
      **le piège** : `wrangler dev` n'expose que les noms déclarés dans `wrangler.jsonc`, donc
      `LLM_API_KEY`, `ORDER_APPLIER`, `AGENT_RUNNER`, `LLM_MODEL` et `LLM_BASE_URL` doivent passer
      en `--var` (vérifié : dans `.dev.vars` ils restent `null`).
- [ ] **`tourist-web/.env.local`** : absent du dépôt (normal, ignoré par git) mais **personne ne le
      crée** : sans lui l'app appelle sa propre origine et échoue. Documenté dans le runbook §2.2.
- [ ] **Rate limiting sur l'API touriste publique** (§11 l'exige). Aucun limiteur n'existe.
- [ ] **Repli SSE sur `/ws`** — ou documenter que le repli est le sondage HTTP (2 s). Le runbook le
      documente désormais.

---

## 4. Tests

| Couche | État mesuré |
|---|---|
| `shared/` | ✅ **201** tests : pricing (chaque type de ligne, arrondis marge/TVA/acompte, `route_not_offered`, dépassement de budget), validation d'itinéraire, IDs, schémas. |
| `seed-data/` | ✅ **93** tests : contrat, intégrité, itinéraires, scénario de démo, fautes du validateur, générateur. |
| `agents/` | ✅ **162** tests : un test par handler, boucles d'agents, transitions de l'orchestrateur, repli sur timeout et sur JSON invalide, pureté, prompts. |
| `tourist-web/` | ✅ **67** tests : composants, client API, formatage, pages. |
| `backend/` | ✅ **186** tests, dont `test/demo-e2e.test.ts` : le parcours complet en workerd, vrais DO, vrais agents, vrais outils, seul le modèle est remplacé au niveau `fetch`. |
| Peg | ❌ impossible à tester sans approbation. `workpeg ui build` passe. |
| Smoke LLM réel | ✅ existe (`demo:smoke`), **non exécuté dans cet audit faute de solde**. Dernière exécution connue : 17 nov., succès, ~240 000 jetons, ~0,07 $. |

- [x] **Parcours live rejoué le 17 nov. à 15 h 50** : 4 runs, `SMOKE`-équivalent fait à la main,
      succès sur demande/acceptation/paiement/incident, échec sur la révision (A1). Coût 0,1078 $.
- [ ] **Rejouer `demo:smoke -- --full`** proprement (le script officiel, pas des `curl`) dès que le
      solde est rechargé : il vérifie en plus que le devis vient bien d'un `compute_quote`.
- [ ] Ajouter un test de repli sur `trip.message` qui **échouerait** sur A1 (durée conservée après
      une révision déterministe). Le trou actuel : aucun test ne couvre la révision en mode déterministe.
- [ ] Les 3 imprévus en automatisé : vol retardé ✅ (mesuré, résolu), panne ✅ (mesurée, 2 runs),
      parc fermé ⏳, refus Kigali → Goma ⏳ (couvert dans `shared/pricing.test.ts`, pas de bout en bout).
- [ ] Double réservation refusée : **aucun test** de concurrence sur les ressources.

---

## 5. Décisions encore ouvertes

### 5.1 Démo

- [ ] **Local ou déployé ?** Toute la vérification de cet audit s'est faite en `wrangler dev` local.
      Un déploiement Cloudflare n'a jamais eu lieu. Décider **maintenant** : un déploiement la veille
      est un risque inutile.
- [ ] **`local-seed` ou `workpeg` sur scène ?** `workpeg` est ce que le §16 demande, et c'est ce qui
      n'a jamais tourné. `local-seed` est répétable aujourd'hui. Recommandation : répéter en
      `local-seed` jusqu'à l'approbation, puis **une** répétition complète en `workpeg` avant de
      trancher.
- [ ] **Auto-application des ordres à faible risque** : tranché le 17 nov. (`true`). À vérifier dans
      la table du Peg, pas seulement dans le seed.
- [ ] **Vidéo de secours** : à enregistrer (§21 l'exige). N'existe pas.

### 5.2 Techniques non vérifiées

- [ ] `shared/VERIFY.md` **V5** — une colonne `sync_state` (réplica) envoyée à une table Workpeg qui
      ne la déclare pas : rejet ou ignorance ? Contournement en place (`workpegColumns()` la filtre).
- [ ] `shared/VERIFY.md` **V7** — taux et assiette de la TVA rwandaise (cf. §1).
- [ ] `shared/VERIFY.md` **V8** — forme du webhook Flutterwave, non consultée.
- [ ] `shared/VERIFY.md` **V9** — Workpeg rejette-t-il un `number` hors bornes / décimal ?
- [ ] `shared/VERIFY.md` **V10** — `datetime` + `metadata` : toutes nos dates sont en `text`.
- [ ] `peg/safarios/VERIFY.md` **V1–V10** — 10 hypothèses de plateforme, dont `add_rows` en liste
      littérale, `Table(toolbar=…)`, et la forme de `clock.now()`.
- [ ] `peg/safarios/VERIFY.md` **section B** — le Peg ne peut pas envoyer `X-Sync-Token`
      (`http.auth=` émet `Authorization: Bearer`). **Réglé côté backend** :
      `backend/src/middleware/auth.ts:69-77` accepte les deux formes et le CORS autorise
      `authorization`. Reste à le vérifier depuis une vraie page Peg.
- [ ] **Flutterwave** : endpoints, noms de champs et forme du webhook non confirmés. Non bloquant
      (simulateur).

### 5.3 Questions aux organisateurs

- [ ] Q1 (Peg obligatoire ?), Q2 (enregistrement anticipé ?), Q3 (frais de 75 $ ?), Q4 (comment la
      démo est jugée si le builder ne tourne pas ?), **Q13 (octroi du scope `inbound` avant le
      11 déc. ?)**, Q14 (`DEV_FUNCTIONS_ENABLED` ?), Q20 (`workpeg project submit` exigé ?).

---

## Hors périmètre hackathon (volontairement exclus — ne pas lister comme manquant)

Roadmap explicite de `prompt.md §19` : tarification niveau 2 (distance × tarif/km), multi-devises /
promotions / saisons, vraies API de vols et de météo, WhatsApp Business et e-mail réels, MTN MoMo /
Airtel Money / cartes en production, connexion aux systèmes hôteliers et aux permis RDB réels,
optimisation automatique et géolocalisation des ressources, comptabilité et exports fiscaux,
segmentation CRM et marketing, graphiques et prévisions avancés, commandes libres de l'assistant
opérateur, annulation d'une action d'agent, multi-agences, voix / multilingue / photos côté touriste,
notifications WhatsApp du Travel Assistant, mode hors ligne.

**Niveau 3 (« sur devis », ex. Kigali → Goma avec tarification manuelle)** : optionnel. Le champ
`sur_devis` existe dans le contrat et le cas `on_quote` est distingué de `missing` dans `pricing.ts` ;
l'interface opérateur correspondante n'est pas prioritaire.

---

## Ordre recommandé des 17 jours qui restent

1. **Cette semaine (avant le 21 nov.)**
   - **Gentil** : déposer la candidature, enregistrer le Peg (**1er déc. au plus tard**), demander
     l'octroi du scope `inbound`, recharger le solde DeepSeek (~8 répétitions restantes).
   - **Cursor** : corriger **A1** (la révision). C'est le seul défaut qui casse visiblement un geste
     du script, et il est reproductible avec le modèle réel. Réécrire la révision pour passer
     l'historique (`mergeRequests`) **et** ajouter le test qui manque : un `trip.message` doit
     conserver la durée et le pax de la demande initiale, en déterministe comme en LLM.
   - Tant qu'A1 n'est pas corrigé : le runbook (§6.4) dit de **ne pas jouer l'étape de révision**.
     Le script tient sans elle — c'est vérifié.
2. **Semaine du 24 nov.** : Peg approuvé → `--fake-cloud` → une répétition complète en `workpeg`,
   avec le Peg ouvert. C'est la répétition qui compte : c'est la première fois que les trois
   applications se verront. Si l'approbation n'arrive pas, répéter en `local-seed` et **assumer** que
   le Peg ne sera montré que comme une page.
3. **Semaine du 1er déc.** : prototype option B (§2.1), ou décision assumée de ne pas le faire et de
   le dire. Enregistrer la vidéo de secours. Trois répétitions d'affilée depuis un reset (§13 Phase 4).
4. **10-11 déc.** : rien de nouveau. `demo-smoke --full`, `demo-reset`, checklist, tag `demo-v1`.

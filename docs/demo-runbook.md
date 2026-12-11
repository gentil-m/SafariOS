# Runbook de démonstration — Safari OS

> **Mise à jour du 9 décembre 2026 — statut actuel :** ce runbook décrit l'ancienne démo
> locale `local-seed`; il ne prouve pas une connexion Workpeg. Le Peg recruteur ne contient
> plus de seed ni de simulateur. Ne lancez jamais `demo-reset` ou les lignes de données
> fictives dans le business Workpeg réel. La permission entrante et le Worker public ne sont
> pas encore activés.
>
> **But de ce document.** Quelqu'un qui n'a jamais lancé ce projet doit pouvoir, en le lisant, mettre
> les trois applications debout et jouer les 5 minutes devant un jury sans improviser.
>
> **Écrit le 17 novembre 2026**, contre `main` à `121aba0`. Les chiffres et les commandes de ce
> document ont été vérifiés en exécutant réellement ce qui est décrit (voir §8 pour ce qui, au
> contraire, n'a **jamais** été exécuté).
>
> Convention : tout ce qui est écrit « **mesuré** » a été exécuté sur cette machine. Tout ce qui est
> écrit « **jamais testé** » ne l'a pas été et doit être considéré comme un risque, pas comme une
> information.

---

## 0. La vérité en une page (à lire avant tout le reste)

Ce qui marche, réellement (mesuré le 17 novembre à 15 h 50, avec un LLM réel — DeepSeek, retiré le
23 nov. au profit d'**Amazon Bedrock / Mistral**) :

- Le backend tourne (Cloudflare Worker + 3 Durable Objects), les six agents tournent, les prix sont
  calculés par le code. Un parcours complet — demande → devis v1 → acceptation → facture → paiement →
  9 réservations → vol retardé → incident résolu — a été exécuté quatre runs d'affilée : devis
  **5 278,73 $**, incident clos avec « Alice Mukamana » nommée, trajet `confirmed`. Coût réel
  0,1078 $, durée ~4 min.
- `scripts/demo-reset.ts` remet le réplica dans l'état du seed : 22 tables, 239 lignes, vérifié.
- 709 tests passent sur 5 paquets ; `pnpm -r typecheck` est propre ; biome sort 0 erreur.

Ce qui n'a **jamais** tourné, et qui décide si la démo du 11-12 décembre tient :

1. **Aucune ligne n'est jamais allée dans les vraies tables Workpeg.** Le chemin d'écriture entrant
   est testé contre un faux serveur, et `DATA_MODE=workpeg` n'a jamais été exécuté contre
   `api.workpeg.com`.
2. **Le Peg n'est pas approuvé**, donc `--fake-cloud`, `WORKPEG_PK`, `cdn submit` et Workpeg AI ne
   sont pas utilisables. Le Peg existe (14 pages, 22 actions, 4 skills) et son build passe, mais il
   n'a jamais été ouvert dans une session Workpeg réelle.
3. **Rien ne pousse le réplica vers le Peg.** Le module de synchronisation Peg → backend existe côté
   backend (`/sync/*`) mais **aucune page du Peg ne l'appelle** : le Peg lit ses propres tables par
   `workpeg.get_rows`, jamais les données du backend. Conséquence mesurée : après une révision, la
   copie du backend a le devis v2, la copie du Peg a le devis v1, et **les deux écrans montrent des
   choses différentes**. C'est le défaut le plus grave de cette démo ; §6.2 explique quoi faire.
4. **Les trois applications n'ont jamais tourné ensemble.** Backend et app touriste, oui. Peg et
   backend, non (le Peg ne peut pas être servi sans approbation).
5. **La révision casse le trajet — même avec le modèle.** Mesuré : « cheaper hotel in Rubavu »
   transforme un trajet de 6 jours à 5 279 $ en un trajet de 3 jours dans l'Akagera à 1 289 $, et le
   run bascule en repli déterministe. **C'est le piège n° 1 ; §6.4 donne la décision à prendre : ne
   pas jouer cette étape.**

**Conséquence pratique pour la répétition :** la seule configuration qui peut être répétée *aujourd'hui*
est `DATA_MODE=local-seed` (backend + app touriste, sans Peg). La configuration `DATA_MODE=workpeg`
(qui est celle que le §16 du prompt demande) ajoute le Peg et les tables Workpeg, et **rien de cet
ensemble n'a été exécuté une seule fois**. Répéter, c'est réduire cet écart — pas répéter la partie
qui marche déjà.

---

## 1. Prérequis — qui fait quoi, avec la commande exacte

Rien de cette section ne peut être fait par un agent : ce sont des comptes, des approbations et des
clés. Chaque ligne indique **qui** et **quoi taper**.

### 1.1 Bloquants absolus (sans eux, pas de démo)

| # | Prérequis | Qui | Commande / URL exacte | État au 17 nov. |
|---|---|---|---|---|
| P1 | Déposer la candidature au hackathon | **Gentil** | formulaire des organisateurs | ☐ **à faire — date dure : 4 déc. 23:59 CAT** |
| P2 | Compte Workpeg **développement** + **production** | **Gentil** | https://developers.workpeg.com/ | ☐ à faire |
| P3 | Enregistrer le Peg `safarios` (« New peg ») depuis l'entreprise de **développement** | **Gentil** | console Workpeg → New peg | ☐ **à faire — date dure : 1 déc.** (approbation ≤ 3 jours ouvrés) |
| P4 | Faire **octroyer le scope `inbound`** à l'entreprise (le déclarer dans `workpeg.json` ne suffit pas) | **Gentil** | demande à Workpeg | ☐ à faire — sans ça, toute écriture entrante renvoie 403 « lacks the inbound scope » |
| P5 | Générer `WORKPEG_PK` | **Gentil** | developers.workpeg.com → Peg → API & SDK | ☐ à faire — **jamais dans un fichier du dépôt** ; `export WORKPEG_PK=…` dans le shell |
| P6 | **Amazon Bedrock** (Mistral uniquement) : compte AWS, accès modèle dans la région, credentials | **Gentil** | console AWS → Bedrock → Model access ; région **`eu-west-3` (Paris)** par défaut | ☐ à faire — voir `backend/.dev.vars.example` ; jamais de secrets dans le dépôt |
| P7 | Compte Cloudflare + `wrangler login` | **Gentil** puis agent | `pnpm --filter @safarios/backend exec wrangler login` | ☐ à faire si le backend doit être **déployé** ; inutile en `wrangler dev` |

### 1.2 Nécessaires pour le mode « tables Workpeg » (celui du §16)

| # | Prérequis | Qui | Commande exacte | Pourquoi |
|---|---|---|---|---|
| P8 | `mkcert` + autorité locale | **Gentil** | `sudo apt install mkcert libnss3-tools && mkcert -install` | `workpeg ui serve --fake-cloud` sert en HTTPS sur `safarios.dev.workpeg.com` |
| P9 | Port 443 ouvrable sans root | **Gentil** | `sudo setcap cap_net_bind_service=+ep "$(pwd)/.venv/bin/python3"` (venv créé avec `--copies`) **ou** `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443` | le serveur dev Workpeg écoute sur 443 |
| P10 | SDK Workpeg épinglé | **Gentil** | `source .venv/bin/activate && pip install "workpeg~=0.167.0" && workpeg -v` | 0.167.0 est la version testée ; la 0.168.0 est sortie le 16 nov. |
| P11 | `SYNC_TOKEN` posé sur le Worker | agent | voir §2.2 | le Peg et `demo-reset.ts` en ont besoin |
| P12 | Clés Flutterwave **sandbox** | **Gentil** | dashboard Flutterwave → Settings → API keys | seulement si la démo paie en vrai ; le simulateur suffit (voir §4, étape 3) |

### 1.3 Vérifications locales, une fois

```bash
cd /home/gentil-lenoir/WEB/SafariOS
node -v          # doit être ≥ 22  (actuellement v24.14.0, .nvmrc dit 22 : les deux marchent)
pnpm -v          # 12.8.1
pnpm install     # si node_modules est absent
pnpm -r typecheck   # doit finir sans erreur  (mesuré : OK)
pnpm test           # 709 tests, 5 paquets  (mesuré : OK)
```

⚠️ **Ne pas lancer `pnpm test` moins de 15 minutes avant la démo** : la suite backend démarre
`workerd` et prend ~45 s ; elle est verte mais elle n'apporte rien sur scène.

---

## 2. Les trois processus, et l'ordre de démarrage

Trois processus. **L'ordre compte** : le backend doit être debout avant que le Peg ne le sonde, et
l'app touriste avant que le présentateur n'ouvre son onglet.

### 2.0 Les ports

| Processus | Port | Origine CORS attendue |
|---|---|---|
| Backend (`wrangler dev`) | **8787** | — |
| App touriste (`vite`) | **5173** | `http://localhost:5173` (déjà dans `ALLOWED_ORIGINS`) |
| Peg (`workpeg ui serve`) | **443** (HTTPS) | `https://safarios.dev.workpeg.com` (motif accepté par `isWorkpegOrigin`) |

Les origines `localhost:*`, `127.0.0.1:*` et `*.workpeg.com` sont autorisées d'office
(`backend/src/middleware/auth.ts:33-38`). Rien à configurer pour la démo locale.

### 2.1 Processus 1 — le backend

**Avant de lancer**, créer `backend/.dev.vars` (fichier ignoré par git). C'est le seul endroit où
`wrangler dev` lit les secrets. Contenu :

Modèle complet : copier `backend/.dev.vars.example` vers `backend/.dev.vars` (ignoré par git) et
remplir les valeurs. Extraits essentiels :

```bash
# backend/.dev.vars  — NE JAMAIS COMMITTER (voir backend/.dev.vars.example)
SYNC_TOKEN=<une chaîne aléatoire longue, la même que celle saisie dans le Peg>

# Amazon Bedrock (Mistral uniquement) — une des deux options :
AWS_BEARER_TOKEN_BEDROCK=<clé API Bedrock>
# ou : AWS_ACCESS_KEY_ID=…  AWS_SECRET_ACCESS_KEY=…  [AWS_SESSION_TOKEN=…]

AWS_REGION=eu-west-3
BEDROCK_MODEL_ID=mistral.mistral-large-2402-v1:0
AGENT_RUNNER=real
ORDER_APPLIER=local

# Optionnel, mode « tables Workpeg » :
# WORKPEG_INBOUND_KEYS={"trips":"wpin_…","quotes":"wpin_…"}
```

En production : `wrangler secret put AWS_BEARER_TOKEN_BEDROCK` (ou les clés IAM), jamais dans git.

Pour générer un jeton sync : `openssl rand -hex 32`.

**Mesuré (mis à jour 1 déc. 2026)** : `wrangler dev` lit `backend/.dev.vars` pour tous les secrets.
`wrangler.jsonc` ne liste en `secrets.required` que **`AWS_BEARER_TOKEN_BEDROCK`** pour Bedrock : les
clés IAM (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`) restent optionnelles
dans `.dev.vars` si vous préférez SigV4, sans avertissement « missing secret » au démarrage. Ne **jamais**
passer un secret en `--var` :
il apparaît dans `ps`. `wrangler.jsonc` déclare les vars non secrètes (`AGENT_RUNNER`, `ORDER_APPLIER`,
`AWS_REGION`, `BEDROCK_MODEL_ID`, …) ; copier `backend/.dev.vars.example` vers `backend/.dev.vars`.
L'API utilisée est **Bedrock Runtime Converse** (`POST …/model/{id}/converse` dans la région choisie,
souvent **Paris `eu-west-3`**).

Deux façons de démarrer, selon le mode :

**Mode A — `local-seed` (répétable aujourd'hui, sans Peg).** Le réplica se remplit tout seul depuis
`seed-data/data/*.json`. C'est le mode à utiliser pour toutes les répétitions tant que le Peg n'est
pas approuvé.

```bash
cd /home/gentil-lenoir/WEB/SafariOS/backend
# Copier backend/.dev.vars.example → backend/.dev.vars (jamais commiter).
pnpm exec wrangler dev \
  --port 8787 --local --ip 127.0.0.1 \
  --persist-to .wrangler/demo
```

Les secrets Bedrock et le jeton sync vivent **uniquement** dans `backend/.dev.vars` ; les vars du
manifeste (`AGENT_RUNNER`, `ORDER_APPLIER`, région, modèle) ont des défauts dans `wrangler.jsonc`.

**Contrôle immédiat** que le modèle est bien branché (à faire, sinon on répète le chemin
déterministe en croyant tester le modèle) : dans le log, chercher
`orchestrator runs the real agent runner` et vérifier `"keyConfigured":true`. Si c'est `false`,
vérifier que `AWS_BEARER_TOKEN_BEDROCK` (ou les clés IAM) est bien dans `backend/.dev.vars` et que
`wrangler dev` a été lancé depuis `backend/`.

- `--persist-to .wrangler/demo` : l'état des Durable Objects, dans un sous-dossier de
  `backend/.wrangler/` (déjà ignoré par git). **Sans ce drapeau**, `wrangler dev` réutilise
  `backend/.wrangler/state` et une répétition précédente laisse des trajets, des ordres et des
  incidents derrière elle — c'est le piège qui a déjà fait croire à un bug produit pendant quatre
  répétitions (`scripts/demo-smoke.ts:143-157`).
- `ORDER_APPLIER:local` : indispensable **en mode A**. Sans lui, un ordre à faible risque reste
  `pending` pour toujours (aucune page Peg n'est ouverte pour l'appliquer) et **l'incident ne se
  résout jamais**. Mesuré : en mode `operator` sans Peg, l'incident reste `open` et 20 ordres
  s'accumulent.

**Mode B — `workpeg` (celui du §16, jamais exécuté).** Le réplica ne se seed plus tout seul : il faut
le remplir par `demo-reset` (§3). Ajouter `--var DATA_MODE:workpeg` et **retirer**
`ORDER_APPLIER:local`, parce que c'est le Peg qui applique (sinon deux applicateurs se disputent les
mêmes ordres).

```bash
cd /home/gentil-lenoir/WEB/SafariOS/backend
pnpm exec wrangler dev --port 8787 --local --ip 127.0.0.1 --persist-to .wrangler/demo \
  --var DATA_MODE:workpeg
```

**Contrôle, dans tous les cas** (attendre que le log affiche `Ready on`) :

```bash
curl -s http://127.0.0.1:8787/health | head -c 200
# attendu : {"ok":true,...,"dataMode":"local-seed"|"workpeg","demoMode":true,...}
```

Si `/health` renvoie 500 : un secret manque ou la migration des Durable Objects a échoué. Lire le
log de `wrangler dev`, il dit lequel.

### 2.2 Processus 2 — l'app touriste

En dev, **ne pas** mettre `VITE_API_BASE_URL=http://localhost:8787` dans `.env.local` : le navigateur
contournerait le proxy Vite. Laisser `VITE_*` vides ; `vite` sur **5173** proxyfie `/api`, `/health` et
`/ws` vers le Worker (**8787**). Démarrer l'API avant l'app (ou `npm run dev` à la racine).

```bash
cd /home/gentil-lenoir/WEB/SafariOS
npm run dev:web
# → http://localhost:5173
```

**Port 5173 déjà pris** (autre Vite, ancien processus) : ne pas utiliser `pnpm … dev -- --port 5174`
(le `--` en trop casse les flags `pnpm`). Lancer Vite directement :

```bash
pnpm --filter @safarios/tourist-web exec vite --port 5174 --strictPort --host 127.0.0.1
```

Si vous changez de port, ajouter `http://localhost:5174` à `ALLOWED_ORIGINS` du Worker (ou
redémarrer avec la valeur déjà présente dans `wrangler.jsonc`).

Valeurs publiques uniquement : tout `VITE_*` est compilé dans le bundle. Référence :
`tourist-web/.env.example`. En local, le proxy Vite suffit ; ne définir `VITE_API_BASE_URL` que pour
`vite preview` ou un hôte statique qui n'a pas de proxy.

### 2.3 Processus 3 — le Peg

Il y a **deux** façons de servir le Peg, et elles ne s'excluent pas par le confort mais par
l'approbation.

**Avant approbation (aujourd'hui) — page seule, sans données :**

```bash
source /home/gentil-lenoir/WEB/SafariOS/.venv/bin/activate
cd /home/gentil-lenoir/WEB/SafariOS/peg
workpeg ui build safarios/ui/          # doit réussir
workpeg ui serve safarios/ui/          # http://localhost
```

Sans session Workpeg, la page n'atteint **aucune** table : le Scaffold n'affiche que l'écran de
connexion. Utile pour montrer le code, **pas** pour la démo.

**Après approbation — dev install avec Workpeg AI :**

```bash
source /home/gentil-lenoir/WEB/SafariOS/.venv/bin/activate
cd /home/gentil-lenoir/WEB/SafariOS/peg
workpeg ui build safarios/ui/
workpeg cdn submit ui/dist/manifest.json --path manifest.json --overwrite
sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443      # ou setcap, cf. §1.2 P9
workpeg ui serve safarios/ui/ --fake-cloud                  # HTTPS sur 443
```

Puis ouvrir **`https://safarios.dev.workpeg.com/b/<business>/`**, se connecter avec le compte de
**développement**, lire l'avertissement, cliquer « I understand ». Chaque sauvegarde d'un `.py`
recompile la page ; les actions Workpeg AI sont **mises en cache 15 minutes par chat** — après un
changement de manifeste, ouvrir un **nouveau chat**.

⚠️ Ne jamais lancer `workpeg` avec `sudo`. Le `setcap` s'applique au binaire Python du venv, pas à
`workpeg`.

### 2.4 Ordre de démarrage, récapitulé

```
1. backend      (wrangler dev, port 8787)   → attendre "Ready on"
2. demo-reset   (§3)                        → attendre "RESET OK"
3. app touriste (vite, port 5173)           → ouvrir http://localhost:5173
4. Peg          (ui serve, port 443)        → ouvrir https://safarios.dev.workpeg.com/…
5. checklist §7, puis démo
```

Le Peg en dernier : il sonde le backend toutes les 2 s (`agent_log.py`), et le démarrer avant que le
backend réponde n'affiche qu'un écran d'erreur — inutile de le mettre sur scène.

---

## 3. Remise à l'état de départ

```bash
cd /home/gentil-lenoir/WEB/SafariOS
pnpm --filter @safarios/scripts demo:reset            # écrit
pnpm --filter @safarios/scripts demo:reset -- --check # compare, n'écrit rien
```

Le jeton est lu dans `$SYNC_TOKEN`, puis `backend/.dev.vars`, puis `.env`. Sa valeur n'est **jamais**
affichée (seule sa provenance l'est). Sortie mesurée, 17 nov. :

```
[demo-reset] backend  http://127.0.0.1:8787
[demo-reset] mode     data=local-seed demo=true pay=simulator
[demo-reset] seed ok  22 table(s), 239 row(s), 60 _-annotation(s) stripped
  locations            sent   10  stored   10  rejected  0  ok
  … (22 lignes) …
  agent_logs           sent    8  stored    8  rejected  0  ok
  settings             sent    8  stored    8  rejected  0  ok
[demo-reset] RESET OK — 22 tables, 239 rows, every count verified against the seed.
```

Ce que le script fait : il remplace les **22 tables** par le contenu de `seed-data/data/*.json`, via
`POST /sync/snapshot` (remplacement complet, validation zod par le contrat). Idempotent : deux
exécutions donnent le même état. Vérifié : après un trajet créé + un incident simulé (9 trajets, 4
incidents, 24 ordres), un reset ramène à 8 / 3 / 5.

Ces anciennes étapes Peg ne sont **pas** à exécuter dans le business Workpeg recruteur :

1. Admin → Setup → **Create the 22 tables** ;
2. Ne chargez aucune donnée de démonstration ;
3. N'enregistrez pas d'URL de service ou de secret dans la table Settings ;
4. L'auto-application reste désactivée ; chaque ordre exige un clic explicite ;
5. La permission `agent_writes` ne devient utilisable qu'après approbation Workpeg et
   enregistrement du callback signé sur un Worker public.

**Ce que le reset ne nettoie pas** (mesuré) : les **runs de l'orchestrateur**. Chaque Durable Object
`OrchestratorDO` garde sa table `runs` (une instance par trajet), et aucune route HTTP ne la vide.
Après un reset, `/api/orchestrator-runs?tripRef=trp_…` montre encore les runs des répétitions
précédentes. Conséquence visible : l'écran « Agent log » du backend garde un historique, et un
`tripRef` réutilisé peut afficher des runs orphelins. **Sans effet sur la démo** (ces runs sont
terminés et ne se ré-exécutent pas), mais ne pas s'étonner de les voir. Pour un état vraiment neuf :
supprimer `backend/.wrangler/demo/` et relancer `wrangler dev`.

---

## 4. Le script des 5 minutes

Le déroulé du §16 du prompt, avec, à chaque étape : ce que le jury voit, ce qu'on dit, et le repli.

Deux écrans : **A** = Peg (Agent log + Trips), **B** = app touriste. Le backend ne s'affiche pas.

| Temps | Geste | Ce que le jury voit | Ce qu'on dit |
|---|---|---|---|
| 0:00–0:30 | Rien | Écran titre / app touriste à l'accueil | Le problème : un opérateur touristique rwandais répond à la main, en WhatsApp, avec un tableur. Safari OS met six agents autour des mêmes données — l'opérateur et le touriste voient la même vérité. |
| 0:30–1:30 | **B** : taper la demande de Sarah et envoyer | Le panneau « ce que font les agents » se remplit (appels d'outils Planner puis Finance). Puis l'itinéraire jour par jour et le devis apparaissent. | « Six agents, pas un chat. Le planificateur lit le catalogue, le financier calcule le prix **en code** — le modèle ne saisit aucun chiffre. » |
| 1:30–2:00 | **B** : **rien — ne pas jouer la révision**, passer à l'acceptation. (La minute gagnée va à l'incident.) | (étape non jouée) | Voir §6.4 : mesurée, la révision transforme un trajet de 6 jours à 5 279 $ en un trajet de 3 jours à 1 289 $, même avec le modèle. |
| 2:00–2:45 | **B** : accepter le devis v1, payer l'acompte | Facture d'acompte créée, statut `confirmed`, la liste des réservations se remplit (chambres, permis, véhicule, chauffeur, guide). | « L'acompte de 30 % déclenche le réservateur : il bloque chambres, permis gorille, véhicule, chauffeur et guide. » |
| 2:45–3:45 | **A** (ou **B**) : bouton « vol retardé 4 h » du Simulator | L'incident s'ouvre, le Trip Monitor décide, l'hôtel et le touriste sont notifiés, l'incident passe `resolved` avec un résumé nommant le chauffeur réassigné. | « Son vol a 4 h de retard. Le moniteur de trajet décale le transfert, constate que son chauffeur a pris une course entre-temps, et réassigne **Alice Mukamana** — la seule libre. » |
| 3:45–4:30 | **A** : Workpeg AI, question « weekly report » (ou « who is free tomorrow? ») | Réponse de l'assistant dans le Peg. ⚠️ **Jamais exécuté** (Peg non approuvé). Si l'assistant ne répond pas, enchaîner sur la conclusion sans commenter. | « Workpeg AI répond en appelant les actions du Peg, sur les tables de l'opérateur. » |
| 4:30–5:00 | Rien | — | Architecture Workpeg-first, ce qui est fait, ce qui reste. |

### Les replis, décidés à l'avance

- **Le modèle est lent (60 s et plus sur une planification).** Ne pas commenter l'attente, ne pas relancer. Le
  panneau d'activité travaille ; enchaîner sur la phrase d'architecture. Une étape de planification
  prend **60-75 s mesurées** ; un parcours complet prend ~4 min.
- **Le run échoue.** Les agents basculent d'eux-mêmes sur le chemin déterministe et le devis sort
  quand même (`usedFallback: true` dans le run). Ne pas le cacher : dire « là, le modèle n'a pas
  répondu, le calcul déterministe a pris le relais — c'est exactement ce qu'on veut le jour J ».
  Vérifier après coup : `curl -s "http://127.0.0.1:8787/api/orchestrator-runs?tripRef=<ref>"`.
- **La clé LLM est morte ou sans solde.** Symptôme mesuré : `agent falling back to its deterministic
  path … responded 401` dans le log, devis à **5 889,38 $** au lieu du chiffre habituel. La démo
  reste jouable ; le dire. **Le dire est plus solide que le cacher** : le prix sort du code dans les
  deux cas.
- **Le socket temps réel meurt.** L'app touriste bascule seule en sondage (`/api/agent-logs` toutes
  les 2 s) ; le Peg sonde aussi. Rien à faire, l'écran continue de se mettre à jour, plus lentement.
- **L'app touriste perd le trajet** (rechargement, `localStorage` vidé). Le jeton est stocké côté
  navigateur : le perdre oblige à refaire une demande, ce qui coûte 60-75 s et un nouvel appel au
  modèle. **Ne pas recharger l'onglet B pendant la démo.**
- **Rien ne marche.** Passer la vidéo de secours (§7 point 11), sans s'excuser.

### Les deux lignes de secours

- **Refus « Kigali → Goma »** : demander à l'app un trajet vers Goma. Réponse attendue : la route
  n'est pas proposée, contacter l'opérateur. Preuve que le système n'invente pas de prix.
- **Incident 2 ou 3** (§5.2, §5.3) si le temps le permet. ⚠️ Ils réutilisent le trajet de Sarah : **il faut
  un reset entre deux incidents**.

---

## 5. Les trois tests d'incident

Tous se déclenchent par `POST /api/sim/*`. En `DEMO_MODE=true` (valeur par défaut du
`wrangler.jsonc`) **aucun jeton n'est nécessaire** — donc on peut les déclencher depuis le panneau
Simulator du Peg, ou par `curl` dans un terminal hors écran.

Réponse attendue dans tous les cas : `{"ok":true,"runId":"run_…","incidentRef":"inc_…"}`.

### 5.1 Incident 1 — vol retardé de 4 h (le seul que la démo montre)

```bash
curl -s -X POST http://127.0.0.1:8787/api/sim/flight-delay \
  -H 'content-type: application/json' \
  -d '{"tripRef":"<ref du trajet>","hours":4}'
```

**Ce que le jury doit voir.** L'incident passe de `open` à `resolved`, avec un résumé du type
(mesuré deux fois : une fois en déterministe, une fois avec le modèle réel — **résumé identique**) :

> Flight arrived 4 h late. The airport pickup moved to 2026-12-05T10:30:00.000Z. The assigned driver
> was busy at the new time, so **Alice Mukamana** took the pickup. The hotel was told about the late
> arrival and the tourist was notified.

Et l'étape 1 du trajet (transfert aéroport) a bien été décalée de 4 h — vérifié dans `trip_steps`
après coup (mesuré : de 06:30 à 10:30 UTC sur un trajet créé pour l'occasion, l'heure de départ
dépendant du trajet).

**Ce qu'il faut savoir.** Le conducteur d'origine (Eric Habimana) est rendu indisponible par un
« walk-in job » que le simulateur crée lui-même : le seed décrit cette indisponibilité dans
`demo-scenario.json` mais ne contient **aucune ligne** pour elle (`backend/src/services/simulator.ts:90-96, 329-381`). C'est voulu et documenté ; ne pas s'étonner de voir une étape sur un trajet synthétique
`trp_01M3TC5ZZZZ000000000000000`.

### 5.2 Incident 2 — panne de véhicule

```bash
curl -s -X POST http://127.0.0.1:8787/api/sim/vehicle-breakdown \
  -H 'content-type: application/json' \
  -d '{"vehicleRef":"veh_01M3TC5HZ80000000000000001","tripRef":"trp_01M3TC5HZ80000000000000001"}'
```

Attendu : le véhicule passe `broken`, un incident `vehicle_breakdown` s'ouvre, le Trip Monitor
réassigne véhicule **et** chauffeur libres (le seed prévoit `veh_…002` et
Jean-Baptiste Nkurunziza). Le `tripRef` est optionnel mais **à passer** : sans lui, le backend
cherche le trajet par les étapes et peut tomber sur le trajet du walk-in.

**Un appel = un run** (vérifié deux fois). Mais attention : **`demo-reset` ne vide pas les runs de
l'orchestrateur** (§3), donc après une répétition l'écran Agent log peut montrer les runs
précédents. Ce n'est pas un doublon.

### 5.3 Incident 3 — parc fermé

```bash
curl -s -X POST http://127.0.0.1:8787/api/sim/park-closed \
  -H 'content-type: application/json' \
  -d '{"parkRef":"prk_01M3TC5KXR0000000000000003","date":"2026-11-03","reason":"Heavy rain overnight"}'
```

Attendu : le parc passe `closed`, l'incident s'ouvre, le moniteur propose une alternative le même
jour dans la même zone ; la baisse de prix (−35 $/pers. selon `demo-scenario.json`) est un
changement de **montant**, donc un ordre **à risque élevé** → il attend une approbation.

### 5.4 Le test hors incidents — le refus

```bash
curl -s -X POST http://127.0.0.1:8787/api/trips/request \
  -H 'content-type: application/json' \
  -d '{"customer":{"name":"Test Goma","email":"goma@example.com"},"text":"Kigali to Goma, 2 people, next week."}'
```

Attendu côté touriste : « cette route n'est pas proposée, contactez l'opérateur ». Aucun devis.

---

## 6. Les modes de panne connus, et quoi faire sur scène

Classés par probabilité d'apparaître **le jour J**.

### 6.1 Deux devis s'affichent tous les deux `sent` après une révision — **certain**

C'est **le comportement normal** aujourd'hui, pas un bug à corriger sur scène. Tout ordre sur une
ligne `quotes` est classé à risque élevé (`shared/src/orders.ts:294-313`), donc la supercession de
l'ancien devis attend une approbation humaine ; sans Peg ouvert, personne ne l'approuve.

Ce qui protège le touriste : `trips.current_quote_ref` (ordre à faible risque, auto-appliqué) pointe
sur v2, et la projection du trajet suit ce pointeur. Mesuré : après révision, l'app touriste montre
**v2 `sent`** à 1 289,15 $ et l'ancienne v1 n'apparaît plus dans la vue. Rien à faire côté touriste.

**Côté Peg, en revanche, les deux versions sont visibles** et l'écran Finance montre deux devis
`sent`. **À faire :** ouvrir **Agent orders**, cliquer **Approve** sur l'ordre qui porte sur
`quotes` — 2 secondes, et c'est scripté. **À dire :** « voilà la validation humaine : le système a
préparé le changement, l'opérateur l'approuve ». C'est un argument, pas une excuse.

### 6.2 Le Peg et l'app touriste ne montrent pas les mêmes données — **certain en mode `workpeg`**

Aucune page du Peg n'appelle `/sync/snapshot` ni `/sync/delta` (vérifié : les seuls appels sortants du
Peg sont `claim`, `order-result`, `/sync/status`, `/api/agent-logs`, `/api/sim/*`). Le Peg lit
**ses** tables Workpeg ; le backend écrit dans **son** réplica. Les deux ne convergent jamais.

Conséquence le jour J : un trajet créé par l'app touriste **n'apparaît pas** dans le Peg. Le jury voit
la moitié du parcours sur chaque écran.

**Ce qui a été fait pour limiter la casse :** le script de démo ne repose pas sur cette
synchronisation. Chaque étape est montrée sur **un seul** écran à la fois. **Ce qu'il faut dire :** ne
pas prétendre que les deux écrans sont la même base — ils ne le sont pas encore. Si Gentil est
questionné là-dessus, la réponse honnête est « le canal Peg → backend est implémenté côté backend,
le branchement côté Peg est la prochaine tâche ».

### 6.3 Après une révision, l'itinéraire et les étapes se contredisent — **certain**

Sur un trajet **créé en direct** (pas sur les trajets du seed, qui sont cohérents : 6 jours et
13 étapes), une révision remplace l'itinéraire projeté mais **pas** les étapes. Mesuré après
« cheaper hotel in Rubavu » : itinéraire **3 jours** (1er→3 décembre) contre **13 étapes sur 6
jours**. Cause : une révision réécrit `trips.itinerary_json` et le prix, pas `trip_steps` (ADR 007,
décision 4 — délibéré : réécrire des étapes exigerait des ordres approuvés).

**Sur scène :** après l'étape 1:30, ne pas ouvrir l'onglet « itinéraire » du trajet pour le comparer
aux étapes. Montrer **le devis v2 et son total**, puis passer à l'acceptation. **Si on vous
demande :** les étapes ne sont pas réécrites tant que l'opérateur n'a pas approuvé le changement —
c'est la règle R4, pas un oubli.

### 6.4 ⚠️ La révision casse le trajet — **le piège n° 1, et il se déclenche même avec le modèle**

C'est le seul point de ce document qui peut faire échouer la démo **visiblement**, et il n'est pas
dans le brief.

**Mesuré deux fois, les deux fois avec le même résultat :**

*Sans clé de modèle* (chemin déterministe pur) :

- demande initiale « 6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000 » → devis v1
  **5 889,38 $**, 13 étapes, 6 jours ;
- révision « cheaper hotel in Rubavu » → devis v2 **1 289,15 $**, itinéraire **3 jours**.

*Avec le modèle réel* (Bedrock Mistral, credentials valides, `keyConfigured:true`) :

- demande initiale → devis v1 **5 278,73 $**, 12 étapes, 6 jours, **`fallback=false`** (le modèle a
  réellement planifié) ;
- révision « Can we have a cheaper hotel in Rubavu? » → **`fallback=true`**, devis v2 **1 289,15 $**,
  itinéraire **3 jours**, et le planificateur a choisi un **autre modèle d'itinéraire** (« Akagera
  Safari » au lieu de « Gorillas + Lake Kivu »).

Le trajet de 6 jours dans la région des gorilles devient donc un trajet de 3 jours dans l'Akagera, et
le prix s'effondre de ~5 279 $ à 1 289 $. **C'est ce que le jury verrait à 1:30.**

Deux causes, toutes deux dans le code :

1. **Le planificateur déterministe ne reçoit pas l'historique.** `mergeRequests`
   (`agents/src/domain/request.ts:305`) est exporté mais **n'est appelé nulle part**. « cheaper
   hotel in Rubavu » ne contient ni durée ni nombre de personnes, donc le planificateur choisit un
   autre modèle.
2. **Sur une révision, le modèle est presque toujours abandonné.** Mesuré sur ce run : 20 appels
   d'outils et 12 tours de modèle (dont six `check_permit_availability` sur des dates différentes,
   deux `validate_itinerary`), et le harness a fini par écrire
   `deterministic_fallback` avec `reason: "the model did not return a validated itinerary"`
   (`agents/src/agents/planner/index.ts:537-561`). Le modèle a cherché longtemps, n'a pas conclu,
   et le repli a décidé — avec le défaut n° 1. Le budget n'a pas été dépassé (aucun
   `budgetWarning`), donc ce n'est pas un problème de solde : c'est le planificateur qui ne
   converge pas sur une révision.

Autrement dit : **la révision n'est pas un chemin dégradé, c'est un chemin cassé**, avec ou sans clé.

**Sur scène — la décision à prendre maintenant, pas le jour J.** Deux options honnêtes :

- **Option recommandée : sauter l'étape 1:30.** Faire la demande, montrer le devis v1 complet
  (itinéraire, notes touristiques, total), puis passer directement à l'acceptation. Le récit tient
  parfaitement : « elle accepte ». On perd 30 secondes de script et on garde un trajet cohérent à
  5 279 $.
- **Si on tient à montrer la révision** : la jouer et **assumer à voix haute** — « le système a
  recalculé un devis moins cher ; la révision est le point que je suis en train de consolider ». Ne
  pas laisser le jury découvrir seul un trajet de 3 jours dans l'Akagera.

**Dans tous les cas :** vérifier **avant** de monter sur scène, pendant la répétition, avec

```bash
curl -s "http://127.0.0.1:8787/api/orchestrator-runs?tripRef=<ref>" | grep -o '"usedFallback":[a-z]*'
```

Si le run `trip.message` porte `"usedFallback":true`, la révision a été décidée par le code et non
par le modèle : le trajet va changer de nature.

### 6.5 Le modèle donne un total différent du chiffre du runbook

Attendu. Trois exécutions live ont donné **5 183,74 $**, **5 278,73 $** et **5 889,38 $** (les trois
calculés par `compute_quote`). Le modèle choisit une autre combinaison (souvent une gamme moins
chère pour approcher les 4 000 $ annoncés). **L'invariant n'est pas le total, c'est « un outil l'a
calculé ».** Le script de smoke échoue si un prix n'a pas été produit par `compute_quote`
(`scripts/demo-smoke.ts:450-460`) ; la démo n'a pas à commenter l'écart.

### 6.6 Aucune ligne n'atteint Workpeg — **certain, et c'est le vrai trou**

`DATA_MODE=workpeg` ne fait qu'une chose de plus que `local-seed` : passer `mirrorToWorkpeg: true` au
writer des agents (`backend/src/agents/wiring.ts:148`). Or :

- les lignes créées par le **parcours touriste** (`POST /api/trips/request`, acceptation, paiement)
  passent par `TripService.appendRow`, qui **n'écrit que dans le réplica**
  (`backend/src/services/trips/service.ts:509-516`) — la documentation de cette méthode dit le
  contraire ;
- les lignes créées par les **agents** passent bien par le writer, mais sans clé entrante il renvoie
  `no_key` et se contente d'un `warn` (mesuré : 15 `workpeg inbound write failed` sur une seule
  demande de trajet).

**Sur scène :** ne pas ouvrir le Peg en prétendant qu'il montre les données du backend. Si le jury
demande « et ça écrit où ? », la réponse est « dans la base de l'application, et le canal d'écriture
vers Workpeg est le prochain chantier » — c'est vrai, et c'est vérifiable.

### 6.7 `wrangler dev` a été relancé sans `--persist-to` — **probable**

L'état se retrouve dans `backend/.wrangler/state`, qui contient les répétitions précédentes. Symptôme
mesuré : tous les chauffeurs occupés, `find_free_driver` ne trouve personne, l'incident s'escalade.
**À faire :** `demo-reset`, puis vérifier que le trajet de Sarah est bien à 13 étapes. **Prévention :**
toujours le même `--persist-to .wrangler/demo`, et supprimer ce dossier avant une démo importante.

### 6.8 Le Peg n'affiche aucun touriste

L'ancienne version Workpeg est rejetée et le Worker public/callback n'est pas provisionné.
**À faire :** ne chargez pas de seed; faire approuver la nouvelle version, provisionner le
Worker et la permission entrante, puis créer de vrais comptes touristes. Aucun secret ne doit
être saisi dans Admin → Settings.

### 6.9 Le Peg refuse avec « lacks the inbound scope »

L'octroi du scope `inbound` à l'entreprise manque (P4). Ce n'est pas un bug de code : c'est une
approbation Workpeg. **À faire :** rien sur scène — passer en `local-seed` et le dire.

### 6.10 L'app touriste ne répond pas du tout (erreur réseau)

La cause la plus fréquente : **wrangler n'est pas lancé** (`npm run dev:api` depuis la racine), ou
`tourist-web/.env.local` force `VITE_API_BASE_URL=http://localhost:8787` et contourne le proxy Vite.
**À faire :** lancer l'API, laisser `VITE_*` vides en local (le proxy `:5173` → `:8787`), ou
`npm run dev` pour les deux. Cf. §2.2.
**Prévention :** ne pas copier les URLs `:8787` dans `.env.local` pour le dev quotidien.

---

## 7. Checklist des 30 minutes avant

À faire dans l'ordre. Cocher. Ne pas sauter la 3.

- [ ] **1. Bedrock (Paris).** Console AWS : accès au modèle Mistral activé dans **`eu-west-3`**.
      Credentials présents dans `backend/.dev.vars` (`AWS_BEARER_TOKEN_BEDROCK` ou clés IAM). Pas de
      test `curl` manuel vers DeepSeek — la preuve passe par le smoke (étape 3) et le log
      `"keyConfigured":true`.
- [ ] **2. Budget AWS.** Bedrock Mistral Large coûte nettement plus que l'ancien DeepSeek (ordre de
      grandeur **1–3 $** par smoke `demo:smoke`, plus pour un parcours complet — voir
      `scripts/demo-smoke.ts` et `docs/adr/007-integration.md`). Vérifier les alertes de facturation
      AWS avant les répétitions.
- [ ] **3. Un run complet à blanc.** C'est la seule étape qui prouve quelque chose.
      `pnpm --filter @safarios/scripts demo:smoke -- --full` → doit finir sur `SMOKE OK` (~3 min,
      ~0,07 $ — le smoke ne fait que 3 runs, contre 4 pour un parcours joué à la main). Si ça échoue ici, ça échouera sur scène.
- [ ] **4. Reset.** `pnpm --filter @safarios/scripts demo:reset` → `RESET OK`, 239 lignes.
- [ ] **5. Les trois processus**, dans l'ordre du §2.4, et `/health` répond.
- [ ] **6. Workpeg réel** : version approuvée/installée, tables créées, callback inbound actif,
      backend public configuré, et uniquement des dossiers touristes réels.
- [ ] **7. Un trajet de test** depuis l'app touriste, jusqu'au devis. Il doit apparaître en 60-75 s.
      Puis **reset** (le trajet de test ne doit pas rester).
- [ ] **8. Un incident de test** (`flight-delay`) puis **reset**. Vérifier que l'incident se résout.
- [ ] **9. Les onglets, dans l'ordre d'apparition** : B = app touriste à l'accueil, A = Peg sur Agent
      log. Fermer tout le reste (pas de Slack, pas de terminal visible).
- [ ] **10. Le son et la projection** : résolution, zoom navigateur à 100 %, mode sombre **désactivé**
      (le Peg suit le réglage du système ; un passage clair→sombre en pleine démo se remarque).
- [ ] **11. La vidéo de secours est sur le bureau**, et on sait la lancer en moins de 5 secondes.
- [ ] **12. Le portable est sur secteur** et la mise en veille est désactivée.

Si 3 échoue et qu'il reste moins de 15 minutes : **ne pas réparer sur scène**. Passer en mode
dégradé assumé (§8.2) et prévenir le jury que la démo montre le chemin déterministe.

---

## 8. Les chiffres connus, et ce qui n'a jamais été vérifié

### 8.1 Chiffres de référence

> Les deux premières lignes viennent de runs réellement exécutés le 17 novembre à 15 h 50, avec la
> LLM réel (`keyConfigured:true`), sur un backend `local-seed` neuf (mesure du 17 nov., DeepSeek).

| Grand | Valeur | D'où ça vient |
|---|---|---|
| Total du devis, modèle live, demande initiale | **5 278,73 $** (un autre run : 5 183,74 $) | mesuré ; 12 étapes, 6 jours, `fallback=false` — le modèle a réellement planifié |
| Total du devis, chemin déterministe | **5 889,38 $** | `quotes.json` du seed ; c'est aussi ce que produit un run sans clé |
| Total du devis après révision | **1 289,15 $**, 3 jours | mesuré, **et c'est le défaut §6.4** — ne pas s'en servir comme référence |
| Acompte | **30 %** → 1 766,81 $ sur 5 889,38 $, 1 583,62 $ sur 5 278,73 $ | `settings.deposit_pct = "30"` ; `round(total × 30 %)` |
| Étapes du trajet de Sarah (seed) | **13** | `trip_steps` du seed ; un trajet **créé** en a 12 ou 13 selon le modèle choisi par le planificateur |
| Durée du seed | 6 jours (5→10 décembre) | `trips` du seed |
| Coût d'un parcours complet (4 runs) | **0,1078 $** (DeepSeek, 17 nov.) ; Bedrock : ordre **2–4 $** | mesure historique ; recalibrer après premier smoke Bedrock |
| Coût d'une répétition | **~0,10 $** (DeepSeek) ; Bedrock smoke **~1–3 $** | budget AWS, pas solde DeepSeek |
| Budget par run | 150 000 jetons (avertissement, jamais bloquant) | `backend/src/env.ts:125` ; **aucun run de ce test ne l'a dépassé** |
| Latence d'une planification | **60-75 s** | mesuré : le premier devis a pris ~66 s, la révision ~76 s |
| Durée d'un parcours complet | **~4 min** | mesuré (66 + 76 + 70 + 78 s) |
| Tables / lignes | 22 tables, **239 lignes** | `demo-reset` |
| Tests | **709** verts (shared 201, seed-data 93, agents 162, tourist-web 67, backend 186) | `pnpm test`, 17 nov. |
| Budget modèle | Compte AWS / Bedrock | plus de solde DeepSeek |

### 8.1b Ce qu'un parcours **live** complet a prouvé et cassé (17 nov., 15 h 50)

Exécuté avec la clé DeepSeek réelle (fournisseur retiré le 23 nov.), sur un backend `local-seed` neuf,
quatre runs d'affilée.

**Prouvé :**

- la demande initiale a été planifiée par le modèle, pas par le code (`fallback=false`),
  **33 appels d'outils**, devis v1 à **5 278,73 $**, 12 étapes, 6 jours ;
- acceptation → facture d'acompte de **1 583,62 $** (30 % du total de v2, la version alors courante) ;
- paiement simulateur → **9 réservations** créées, trajet `confirmed` ;
- vol retardé 4 h → incident **`resolved`**, résumé nommant **Alice Mukamana**, hôtel et touriste
  notifiés, exactement comme sur le chemin déterministe ;
- aucun run n'a dépassé le budget de 150 000 jetons (`budgetWarning:false` partout).

**Cassé :**

- **la révision** (§6.4) : `fallback=true` sur `trip.message`, trajet transformé en 3 jours
  « Safari OS Travel » à 1 289,15 $ ;
- **le réservateur est aussi passé en repli** (`fallback=true` sur `payment.succeeded`), avec
  32 itérations et 9 réservations au lieu des 4 attendues au premier passage. Le résultat est
  acceptable, mais ce n'est pas le modèle qui a décidé ;
- **la durée** : ~4 min pour quatre runs, contre « ~3 min » annoncé dans `backend/VERIFY.md` ;
- **le coût** : 0,1078 $, soit **~40 % de plus** que les 0,07 $ annoncés — 4 runs, pas 3.

**Conclusion opérationnelle :** le parcours *sans* l'étape de révision est solide et a été vu de
bout en bout. L'étape de révision est le seul élément du script qui échoue de façon reproductible.

### 8.2 Ce qui n'a jamais été exécuté — à traiter comme un risque

| # | Jamais testé | Conséquence si ça casse | Repli |
|---|---|---|---|
| 1 | Une écriture vers `api.workpeg.com` | Aucune donnée n'arrive dans les tables Workpeg | mode `local-seed`, ne pas montrer le Peg comme source de vérité |
| 2 | Le Peg approuvé, ouvert, dans une vraie session | Pas de `--fake-cloud`, pas de Workpeg AI | montrer le Peg en `ui serve` (page seule) et le dire |
| 3 | La permission `agent_writes` et le callback Workpeg approuvés | La clé du grant n'arrive pas au Worker | Aucun envoi vers Workpeg; ne pas créer/copier de clé manuellement |
| 4 | Les trois applications ensemble, une seule fois | Interférences inconnues (CORS, ports, sessions) | les répéter **au moins une fois** avant le 11 déc. |
| 5 | `DATA_MODE=workpeg` de bout en bout | Réplica vide → aucun devis (mesuré : `quote: null`, `reason: pending`) | **le reset remplit le réplica par snapshot**, ce qui rend ce mode utilisable sans Peg ; mesuré : devis v1 à 5 889,38 $ après seed par snapshot |
| 6 | Flutterwave sandbox | Paiement réel indisponible | simulateur (`PAYMENT_PROVIDER=simulator`, valeur par défaut) |
| 7 | Workpeg AI répondant aux 3 commandes opérateur | Pas d'assistant dans le Peg | le backend a le même repli : `POST /api/operator/commands` |
| 8 | Un déploiement `wrangler deploy` | Rien à déployer le jour J | `wrangler dev` en local, sur le portable |

### 8.3 Les risques qui feraient échouer la démo, classés

1. **La candidature ou l'approbation du Peg n'arrivent pas à temps** (échéances 4 déc. et 1 déc.,
   propriétaire : Gentil). Mitigation : la démo est jouable **sans** Peg en `local-seed` ; le Peg est
   alors montré comme une page, pas comme un outil vivant. Rien de ce que le code peut faire ne
   remplace ces deux dates.
2. **La révision casse le trajet (§6.4)** : transforme un trajet de 6 jours à 5 279 $ en un trajet de
   3 jours à 1 289 $ — **mesuré avec le modèle réel, pas seulement en repli**. Mitigation : ne pas
   jouer l'étape 1:30 ; le script du §4 est écrit sans elle.
3. **Rien ne pousse le réplica vers le Peg (§6.2)** : les deux écrans divergent. Mitigation : ne
   montrer qu'un écran à la fois ; le script du §4 est écrit pour ça.
4. **Le réplica n'est pas dans l'état du seed** (relance sans `--persist-to`, répétition précédente
   non nettoyée). Mitigation : `demo-reset` + `--check`, et la checklist §7 étapes 4 et 7.
5. **Aucune ligne n'a jamais atteint une vraie table Workpeg (§6.6)** : si le jury demande où vont
   les données, la réponse honnête est « dans le réplica aujourd'hui, le canal Workpeg est la
   prochaine tâche ». Mitigation : ne pas vendre le Peg comme la base de vérité.

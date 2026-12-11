# PLAN.md : plan vivant de Safari OS

> Document unique de référence. Il change au fil des décisions de Gentil.
> Dernière mise à jour : 9 déc. 2026.

## Journal des décisions
| Date | Décision | Statut |
|---|---|---|
| 14 nov. 2026 | Projet Safari OS choisi pour le Workpeg Kigali Tourism Hackathon (11-12 déc. 2026) | Validé |
| 14 nov. 2026 | Deux piliers : plateforme de voyage pilotée par agents IA + système de gestion pour opérateurs | Validé |
| 14 nov. 2026 | Système opérateur = Peg Workpeg (UI Python) ; agents + interface touriste en dehors | Validé (ratifié le 17 nov. ; reste à confirmer avec les organisateurs que le code externe est accepté) |
| 14 nov. 2026 | Question des frais de compte développeur (75 $) | Reportée |
| 14 nov. 2026 | Deux frontends : interface touriste (React, choisi ensuite à la place de Nuxt) + interface opérateur (Peg Workpeg, UI Python) | Validé |
| 14 nov. 2026 | Un seul vrai backend (Hono.js/TypeScript) : orchestrateur, agents, calculs, API touriste ; les fonctions Python du Peg ne sont qu'un pont. ~~Données dans PostgreSQL~~ → remplacé : données dans les Tables Workpeg (voir option B) | Validé (modifié) |
| 14 nov. 2026 | Hébergement : Workpeg héberge le Peg (UI + fonctions) ; Cloudflare héberge le backend Hono, les Durable Objects (temps réel, copie de lecture pour les agents) et l'interface touriste React | Validé |
| 14 nov. 2026 | IA : agents du voyage et assistant touriste via OpenRouter dans notre backend ; assistant opérateur via Workpeg AI (actions du Peg), avec repli sur notre propre agent si besoin | Validé (ratifié le 17 nov.) |
| 14 nov. 2026 | **Workpeg en priorité** : interface opérateur, données opérateur (Tables Workpeg), règles métier simples (fonctions/hooks du Peg), assistant opérateur (Workpeg AI), temps réel opérateur et connexion opérateurs sur Workpeg ; hors Workpeg seulement l'interface touriste et les agents OpenRouter. ~~À vérifier : un service externe peut-il lire/modifier les Tables Workpeg ?~~ **Répondu (17 nov.) : non, seulement ajouter des lignes via inbound key** | Validé |
| 14 nov. 2026 | Backend en **Hono.js** (TypeScript), hébergé sur Cloudflare Workers ; temps réel via Durable Objects (WebSockets), pas de base principale chez nous (données dans les Tables Workpeg) ; copie de lecture des agents dans les Durable Objects (SQLite) ; agents longs : attention aux limites de durée des Workers | Validé |
| 14 nov. 2026 | **Données dans les Tables Workpeg (option B)** : lecture par les agents via une copie poussée par le Peg vers notre backend ; écriture par les agents uniquement en AJOUTANT des lignes « ordres » (inbound key) que le Peg applique. Limite : un hook déclenché par une inbound key n'a pas de jeton, donc l'application des ordres doit se faire dans la page opérateur ouverte (session de l'opérateur) ; à prototyper en premier | Validé (risque à tester tôt) |
| 14 nov. 2026 | Interface touriste externe en **React** (le coéquipier le maîtrise), hébergée sur Cloudflare ; pas d'interface touriste dans Workpeg (un Peg est réservé aux membres de l'entreprise) | Validé |
| 14 nov. 2026 | Aucune fonctionnalité supprimée : toutes sont présentes dans le projet, chacune en version MVP (simple mais fonctionnelle) ; on évite seulement les versions trop complexes | Validé |
| 14 nov. 2026 | **Prix des trajets : niveau 1 uniquement** (prix fixé par l'opérateur pour chaque trajet connu). Niveau 3 (trajet spécial « sur devis », ex. Kigali → Goma) seulement s'il reste du temps pendant le hackathon. Niveau 2 (distance × tarif/km) non prévu pour le hackathon. Chaque trajet porte des **notes pour le touriste** saisies par l'opérateur (fatigue d'un long trajet, documents, visa…), affichées avec le devis | Validé |
| 15 nov. 2026 | **Un seul opérateur : Safari OS lui-même** (Safari OS est l'agence de voyage ; une seule entreprise Workpeg, qui peut avoir plusieurs employés membres). Multi-agences : feuille de route | Validé |
| 15 nov. 2026 | Règle générale : l'IA pré-remplit en **brouillon**, l'humain (opérateur ou touriste) corrige et valide. Workpeg AI agit sur demande de l'opérateur ; le pré-remplissage automatique à l'arrivée d'une demande se fait par nos agents OpenRouter (vérifié le 17 nov. : ce sont nos propres appels, rien à vérifier côté SDK) | Validé |
| 17 nov. 2026 | prompt.md créé : prompt maître pour Cursor ([prompt.md](prompt.md), en anglais : architecture, outils, modèle de données, agents, plan par phases, 1 agent principal + 4 sous-agents en parallèle, + 1 sous-agent QA en fin de projet) | Validé |
| 17 nov. 2026 | Construction lancée dès maintenant (avant le 11 déc.) : Gentil autorise la Phase 0 (squelette, contrats, données de démo). La confirmation des organisateurs sur le travail préalable reste une question ouverte | Validé |
| 17 nov. 2026 | Dépôt git initialisé à la racine (`git init -b main`), premier commit = docs + squelette + `.gitignore` ; aucun dépôt distant pour l'instant | Validé |
| 17 nov. 2026 | Démo : les ordres à faible risque sont **auto-appliqués** par la page opérateur ouverte (`auto_apply_low_risk_orders = true`) ; l'opérateur voit la décision en direct et peut annuler. Les ordres à risque élevé attendent toujours son approbation | Validé |
| 17 nov. 2026 | Interface opérateur (Peg) en **anglais** ; noms d'hôtels de démo **fictifs mais plausibles** (suffixe « (demo) ») pour ne pas publier de faux tarifs sur de vraies entreprises | Validé |
| 17 nov. 2026 | **Montants en cents entiers** : toute colonne `*_usd` (trajets, devis, factures, paiements, nuitées, permis…) stocke un nombre entier de cents US. Les noms de colonnes ne changent pas. Rendu `/100` dans le Peg et dans l'app touriste. Arithmétique exacte, aucune conversion aux frontières | Validé |
| 17 nov. 2026 | **Prix des trajets : niveau 1** confirmé (table `trajets`, prix fixe par l'opérateur, `notes_touriste` affichées ; trajet absent → refusé, jamais inventé) | Validé (ratifié) |
| 17 nov. 2026 | **Templates d'itinéraire obligatoires** : 4 modèles préparés (Gorilles + Kivu, Akagera, Nyungwe, Rwanda complet) ; le planificateur adapte, le code valide ; jamais de génération de zéro non validée | Validé |
| 17 nov. 2026 | **Coéquipier = application touriste React** (comme dans prompt.md §17) ; le Peg opérateur est fait par Cursor. La répartition de docs/01 est obsolète | Validé |
| 17 nov. 2026 | **Génération du schéma/seed vers le Peg** : `pnpm gen` n'émet pas de structures Python de niveau module (interdit par le compilateur Workpeg). Il génère `ui/generated/seed.py` avec des méthodes `seed_rows()` retournant des littéraux, et les tables sont créées depuis des littéraux inline. Vérifié par de vrais `workpeg ui build` | Validé |
| 17 nov. 2026 | **Scope `inbound`** : `workpeg.json` déclare `"scopes": ["inbound"]` **et** Workpeg doit l'accorder à l'entreprise ; sinon `create_inbound_key` renvoie 403 et tout le chemin d'écriture des agents est mort. Action propriétaire avant l'événement | Validé |
| 17 nov. 2026 | **Paiement Flutterwave sandbox** (Mobile Money + carte) derrière une interface de fournisseur, avec **simulateur** par défaut et repli. Les clés sandbox sont une tâche de Gentil | Validé (ratifié) |
| 17 nov. 2026 | **Revue du 17 nov.** : 5 blocages trouvés et corrigés dans `prompt.md` (§3 R3/R4/R5, §7, §10.3, §11, §13, §17) et `tasks.md` restructuré en double case automatisé/direct | Validé |
| 23 nov. 2026 | **LLM : AWS Bedrock**, modèles **Mistral uniquement**, DeepSeek retiré. Client Converse dans `agents/src/llm/bedrock.ts` ; modèle par défaut `mistral.mistral-large-2402-v1:0` ; région par défaut `eu-west-3` (Paris). Auth : clé API Bedrock (`AWS_BEARER_TOKEN_BEDROCK`) ou clés IAM (`bedrock:InvokeModel`). Secrets dans `backend/.dev.vars` / `wrangler secret put`, jamais dans le dépôt. Voir `backend/.dev.vars.example` | Validé |
| 1 déc. 2026 | **Bedrock Converse + Mistral Large** : `toolChoice: { any: {} }` obligatoire pour obtenir de vrais `toolUse` (sinon prose / faux JSON). Fin de phase outils dès qu'un outil terminal réussit ; tour final sans outils. Parsing de secours des appels JSON intégrés dans le texte. ADR 007 décision 7 | Validé |
| 1 déc. 2026 | **Bedrock prose+tool split, Booker inventory, planner prose** : tours assistant Converse sans texte+toolUse ; fact `booking_inventory` + outil `get_booking_plan` ; message touriste = itinéraire validé (noms catalogue) ; smoke WARN sur repli booker/monitor | Validé |
| 1 déc. 2026 | **Révision itinéraire (démo 1b)** : fact `revision_baseline` + outil `revise_itinerary` ; `validate_itinerary` complète les champs manquants ; garde-fou `revision_price_increase` si « moins cher » augmente le total ; `drop_activity_refs` portés (ex. gorilles retirés en v1). Secrets wrangler : Bearer Bedrock requis, clés IAM optionnelles dans `.dev.vars` seulement | Validé |
| 17 nov. 2026 | Backend vert : 177 tests passent dans le runtime Workers. Bugs corrigés au passage : le seed ne chargeait rien, `ensureSeed` effaçait toutes les tables à chaque lecture, le rechargement du seed supprimait les écritures des agents, et le webhook Flutterwave vérifiait sa signature avec le mauvais fournisseur | Validé |
| 9 déc. 2026 | **Cadrage paiements** : les touristes paient par carte via un prestataire d'encaissement ; SaaS Pay est envisagé uniquement pour les payouts aux partenaires africains. Valider le prestataire exact, les pays, devises, frais et autorisations avant intégration. | Intention produit confirmée ; vérifications fournisseur à faire |
| 9 déc. 2026 | **Cadrage SIM Rwanda** : proposer une eSIM de voyage avant l'arrivée et guider vers une SIM locale officielle sur place ; Safari OS ne collecte ni passeport ni données biométriques. | Proposition à valider avec les opérateurs et le partenaire eSIM |

## Principe de construction : toutes les fonctionnalités, chacune en version MVP
Le projet est complet : **aucune fonctionnalité n'est supprimée**. Chaque fonctionnalité est construite dans une version MVP, simple mais qui fonctionne vraiment, pour gagner du temps. Les versions avancées (trop complexes pour 48 h) sont notées pour plus tard.

| Fonctionnalité | Version MVP (hackathon) | Version avancée (plus tard) |
|---|---|---|
| Demande en langage naturel | Chat texte, une demande → un itinéraire | Voix, multilingue, photos |
| Planificateur | Itinéraire jour par jour avec données de démo (parcs, hôtels, distances fixes) | Vraies distances (cartes), disponibilités réelles |
| Devis | Calcul coûts + marge, une devise (USD) | Multi-devises, promotions, saisons |
| Ajustement | Nouvelle version du devis via le chat | Comparaison de plusieurs options |
| Paiement | Simulateur pour la démo, acompte | Encaissement touriste par carte via checkout hébergé ; payouts partenaires via SaaS Pay après validation |
| Réservateur | Blocage dans nos tables, anti-double réservation | Connexion aux systèmes des hôtels, permis RDB réels |
| Assistant de voyage | Programme du jour + alertes + questions | Notifications WhatsApp/SMS, hors ligne |
| Suivi de voyage | Événements simulés (vol retardé, météo, panne) et réorganisation | Vraies API de vols et de météo |
| Réservations multicanales | Site réel ; WhatsApp et e-mail simulés (bouton « message reçu ») | Vraie connexion WhatsApp Business et e-mail |
| Ressources | Véhicules, chauffeurs, guides, planning par jour | Optimisation automatique, géolocalisation |
| Partenaires | Hôtels et permis avec tarifs et disponibilités saisis | Synchronisation automatique |
| Finances | Devis, factures, paiements, impayés, commissions simples | Comptabilité, export, taxes détaillées |
| Clients | Fiche + historique + préférences | Segmentation, marketing |
| Tableau de bord | 3-4 chiffres clés + alertes | Graphiques avancés, prévisions |
| Assistant opérateur | 3 ordres : « qui est libre ? », « relance les impayés », « rapport » | Ordres libres sur tout le système |
| Journal des agents | Liste en direct des actions | Annulation d'une action, validation humaine |

## Itinéraires : conception proposée (14 nov., à valider)
**Structure :** voyage → jours → étapes. Une étape = `transfert` (de, vers, durée, véhicule, chauffeur), `activité` (parc, heure, guide, permis) ou `nuit` (hébergement, chambres).

**Données nécessaires (Tables Workpeg, données de démo) :** lieux (Kigali, Volcans/Musanze, lac Kivu/Rubavu, Nyungwe, Akagera), trajets entre lieux (durée), activités (horaires, durée, prix, permis requis, lieu de départ), hébergements (lieu, gamme, prix/nuit, chambres), véhicules, chauffeurs, guides. Tous les chiffres (durées de route, prix des permis, tarifs) seront à vérifier sur des sources officielles (RDB, sites des parcs) avant la démo.

**Comment l'itinéraire est construit :**
1. Le planificateur (LLM) extrait la demande : durée, nombre de personnes, budget, envies, dates.
2. Il part d'un **modèle d'itinéraire** proche (3-4 modèles préparés : Gorilles + Kivu, Safari Akagera, Nyungwe, Rwanda complet), puis l'adapte.
3. Le **code valide** (pas l'IA) : temps de route max par jour, nuit proche du parc la veille d'un trek (ex. gorilles = départ tôt le matin), pas d'activité pendant un trajet, permis disponibles, budget respecté.
4. Le financier calcule le prix exact ; si le budget est dépassé, le planificateur propose une gamme d'hôtel plus basse ou retire une option, et on revalide.
5. Résultat affiché au touriste : programme jour par jour + total + ce qui est inclus.

**Pourquoi des modèles :** un LLM qui invente un itinéraire de zéro fait des erreurs (trajets impossibles, horaires faux). Partir de modèles fiables + validation par le code rend la démo sûre, tout en restant flexible.

## Prix des trajets (décidé le 14 nov.)
- **Niveau 1 (hackathon) :** l'opérateur enregistre dans la Table Workpeg `trajets` chaque trajet qu'il propose : départ, arrivée, durée, type de véhicule, **prix fixe**. Le code reprend ce prix tel quel ; l'IA ne calcule jamais un prix.
- **Notes pour le touriste :** chaque trajet a un champ `notes_touriste` rempli par l'opérateur (ex. « trajet de 4 h : prévoir de l'eau et des pauses », « passeport obligatoire », « visa RDC requis »). Ces notes s'affichent dans le devis et le programme, à côté du trajet concerné.
- **Trajet absent de la table :** l'agent ne l'invente pas ; il indique au touriste que ce trajet n'est pas proposé pour l'instant et invite à contacter l'opérateur.
- **Niveau 3 (si temps libre) :** trajet spécial « sur devis » (ex. Kigali → Goma, passage de frontière) : la demande arrive chez l'opérateur, qui fixe le prix et les notes dans le Peg.
- **Niveau 2 (plus tard) :** prix calculé (distance × tarif au km + frais fixes).

## Questions ouvertes
- ~~Un service externe peut-il lire et modifier les Tables Workpeg ?~~ **Réponse (14 nov., doc + code du SDK) : non.** Il peut seulement AJOUTER des lignes (inbound key, une clé par table). Lire, modifier, supprimer depuis l'extérieur : impossible. Il n'existe aucune clé serveur longue durée pour l'API Tables (`WORKPEG_PK` et jeton « Sign in with Workpeg » refusés ; le jeton des fonctions dure 15 min et ne doit pas être transmis). Contournement documenté : c'est le Peg (UI ou hook `post_save_hook`) qui lit les Tables et pousse les données vers notre backend.
- **Décidé le 14 nov. : Option B (Tables Workpeg + synchronisation).** Pour mémoire : Option A (recommandée) : dans notre backend (D1), le Peg les affiche via notre API. Option B : dans les Tables Workpeg, avec une copie poussée par le Peg vers notre backend (synchronisation à double sens, risquée en 48 h).
- Comment le hackathon impose l'usage de Workpeg, et si le code externe est accepté.
- Travail préalable autorisé ? Frais de compte développeur offerts ?
- Coéquipier : nom et répartition finale.


Pour chaque étape : **ce qui se passe**, **pourquoi**, **comment**, **technologies**.

## Vue d'ensemble : 3 blocs qui partagent les mêmes données
| Bloc | Rôle | Technologies |
|---|---|---|
| Interface touriste | Le touriste demande, paie, suit son voyage | React, hébergé sur Cloudflare |
| Backend Safari OS | Cerveau : orchestrateur, agents IA, API touriste, temps réel | Hono.js (TypeScript) sur Cloudflare Workers, Durable Objects, OpenRouter |
| Données | Toutes les données métier | **Tables Workpeg** |
| Peg opérateur | L'opérateur gère toute son activité | SDK Workpeg (UI en Python), Workpeg AI |

Règle : **les Tables Workpeg sont la source de vérité**. Le Peg pousse chaque changement vers le backend (copie de lecture pour les agents). Les agents n'écrivent qu'en ajoutant des lignes (« ordres » ou nouvelles demandes) via inbound key ; la page opérateur applique les ordres.

---

## Pilier 1 : le voyage géré par les agents

### Étape 1 : la demande du touriste
- **Ce qui se passe :** le touriste écrit « 6 jours, gorilles et lac Kivu, 2 personnes, 4 000 $ » dans un chat.
- **Pourquoi :** un touriste ne connaît ni les parcs, ni les distances, ni les prix. Il décrit son envie, pas un formulaire.
- **Comment :** l'interface envoie le texte à l'API `POST /trips/request`. L'orchestrateur crée un dossier « voyage » (statut `brouillon`) et appelle le planificateur.
- **Technos :** React (page chat), API Hono, table Workpeg `trips` (ajout via inbound key).

### Étape 2 : le planificateur construit l'itinéraire
- **Pourquoi :** c'est le travail le plus long d'un opérateur aujourd'hui (plusieurs heures par devis).
- **Comment :** le LLM reçoit la demande et utilise des outils (fonctions du backend) :
  `chercher_parcs`, `chercher_hebergements(lieu, budget)`, `temps_de_route(A, B)`, `prix_permis(parc)`.
  Il produit un itinéraire jour par jour, qui respecte les temps de route et le budget. Le backend vérifie le résultat (dates cohérentes, budget non dépassé).
- **Technos :** OpenRouter (LLM avec tool calling), données de démo (parcs, hôtels, distances) dans les Tables Workpeg, lues par l'agent via la copie du backend.

### Étape 3 : le financier fait le devis
- **Pourquoi :** le touriste doit voir le prix exact avant de payer ; l'opérateur doit connaître sa marge.
- **Comment :** outils `calculer_devis(itinéraire)` (prix fixes des trajets de la table `trajets` + coûts partenaires + marge + taxes) et `creer_devis`. Le devis inclut les `notes_touriste` de chaque trajet. Le devis s'affiche côté touriste, et apparaît aussi côté opérateur.
- **Technos :** calcul en TypeScript (pas par le LLM : les montants doivent être exacts), table Workpeg `quotes`.

### Étape 4 : l'ajustement
- **Pourquoi :** le premier itinéraire n'est jamais parfait (« un hôtel moins cher », « un jour de plus à Kivu »).
- **Comment :** le touriste répond dans le chat ; l'orchestrateur renvoie la demande au planificateur puis au financier, qui produisent une nouvelle version du devis.
- **Technos :** même chat, historique de conversation stocké avec le voyage.

### Étape 5 : le paiement
- **Pourquoi :** sans acompte, rien n'est confirmé.
- **Comment :** le touriste paie l'acompte par carte via le checkout hébergé du prestataire. Pour la démo, un **simulateur de paiement** confirme après quelques secondes. Le financier enregistre l'acompte, crée la facture, et passe le voyage en `confirmé`. Le paiement des partenaires est un flux séparé, décrit ci-dessous.
- **Technos :** simulateur dans le backend ; Flutterwave Checkout est le premier candidat pour l'encaissement carte, sous réserve d'approbation du compte ; SaaS Pay est envisagé séparément pour les payouts. Tables `payments`, `invoices` et future entité de payout.

## Plan d'implémentation : encaisser par carte, payer les partenaires, connecter les touristes

### État vérifié dans le dépôt
- Le backend a déjà un adaptateur Flutterwave pour créer un lien de paiement hébergé et vérifier le webhook ; en configuration locale, le simulateur reste le défaut (`backend/src/payments/`, `backend/src/routes/tourist.ts`).
- Le contrat de paiement et les factures sont en USD uniquement. L'adaptateur envoie `USD` et n'envoie pas de `payment_options` pour imposer le choix carte. L'interface propose carte et Mobile Money, mais le choix n'est pas transmis au checkout Flutterwave.
- Le formulaire carte maison demande PAN/CVC, mais ces données ne sont pas envoyées au backend : seul un résumé non sensible est conservé. Ne pas mettre ce formulaire en production comme un vrai paiement. L'onboarding « paiement » enregistre lui aussi des métadonnées, pas une carte débitable.
- Il n'existait pas de service, de table ni de webhook de payout ; c'est désormais le cas côté code : `PayoutService`/`SasPayPayoutProvider` (`backend/src/payments/payout-*.ts`, `saspay-payout.ts`), tables D1 `partner_payouts` + `partner_payout_events` (migration `0018`) et routes `/api/payouts*`. Le contrat `payments` reste les encaissements ; les paiements sortants sont un vertical séparé. Aucun payout n'a été vérifié en réel : SasPay exige une IP de sortie fixe whitelistée, absente ici, et `PAYOUTS_ENABLED` est `false` par défaut.
- Le dépôt ne contient pas de parcours SIM/eSIM. Les prix de devis sont actuellement en USD ; le payout vers d'autres devises nécessitera un montant et une devise de destination explicites.

### Architecture cible

**A. Encaissement du touriste — carte bancaire**
1. Après acceptation du devis, créer l'acompte/facture comme aujourd'hui, puis créer une tentative avec une référence interne unique.
2. Afficher « Payer par carte » et rediriger vers le checkout hébergé du prestataire, configuré pour n'accepter que la carte sur ce parcours. Garder PAN/CVC hors de Safari OS ; ne proposer une carte enregistrée que via un token conforme fourni par le prestataire.
3. Le backend crée le checkout, puis ne confirme l'encaissement qu'après vérification serveur du webhook/statut, de la référence, du montant exact dû et de la devise. Le traitement doit être idempotent : une requête répétée ou un webhook rejoué ne crée pas de double débit et ne confirme ni facture ni voyage deux fois.
4. Afficher les états « en attente / payé / refusé / expiré », permettre une nouvelle tentative sans double débit et garder une confirmation consultable par le touriste et l'opérateur.
5. Utiliser Flutterwave Checkout comme premier candidat, car l'adaptateur et le webhook existent déjà ([documentation des moyens de paiement](https://developer.flutterwave.com/docs/collections-inflow/payment-methods)). Avant production, vérifier sur le compte Safari OS l'acceptation de cartes internationales, les devises de présentation et de règlement, les frais, remboursements et délais. Si le compte ou le corridor ne convient pas, choisir un PSP de collecte approuvé sans coupler cette décision à SaaS Pay.

**B. Payouts — SaaS Pay vers les partenaires**
1. Construire un flux distinct (`PayoutProvider`/`PayoutService`) : un encaissement client réussi ne déclenche jamais automatiquement un transfert à un partenaire. **Fait dans le code** : `/pay` est la page des payouts, `/deposit` celle de l'acompte touriste ; l'approbation par un second opérateur, la clé d'idempotence persistée et l'audit par transition sont implémentés et testés avec un adaptateur simulé.
2. L'opérateur sélectionne un payable partenaire approuvé (à créer, distinct de la facture du touriste), vérifie le bénéficiaire et valide explicitement le pays, le moyen de réception (banque ou Mobile Money), le montant, la devise, les frais et le taux de change.
3. Créer une entité/table `partner_payouts` distincte de `payments`, liée à un nouveau payable partenaire (ou à une réservation approuvée) — pas à la facture du touriste — avec référence idempotente, partenaire, montants source/destination, devises ISO, unités mineures correctes par devise, frais/FX affichés, identifiant du prestataire, état, dates et historique d'audit. Garder les coordonnées bancaires et justificatifs sensibles chez le prestataire si possible ; ne pas les recopier dans Workpeg ou les journaux.
4. Envoyer le payout après validation humaine et confirmation que le solde de règlement est disponible. Mettre à jour son état uniquement à partir d'une réponse/webhook vérifié du prestataire ; réconcilier les payouts avec le relevé et permettre le rapprochement manuel.
5. Gérer les retries sans doublon, les délais asynchrones, refus, annulations, retours/réversals et les écarts de change. Prévoir un transfert manuel documenté comme solution de secours au lancement.

**Vérifications bloquantes avant d'intégrer « SaaS Pay »**
- Obtenir le nom légal exact du prestataire et le lien de sa documentation/API : « SaaS Pay » ne suffit pas à identifier un produit ou ses capacités. Comparer les routes demandées à la [documentation Flutterwave Payouts](https://developer.flutterwave.com/docs/payout-outflow/introduction) comme solution de repli technique, sans présumer que le compte Safari OS y est habilité.
- Obtenir par écrit les corridors autorisés depuis le Rwanda vers les pays des partenaires réellement visés, les devises de départ et d'arrivée, et les rails disponibles (banque/MTN MoMo/Airtel Money).
- Confirmer l'ouverture du compte entreprise Safari OS, le préfinancement ou la source de fonds, les plafonds, frais fixes/variables, taux FX, délai de règlement et minimum de transfert.
- Valider sandbox, idempotency keys, signature des webhooks, consultation de statut, annulation/remboursement, relevés, support, exigences KYB/KYC et conservation des données.
- Faire confirmer par le prestataire et un conseiller comptable/juridique les obligations de change, de paiement, de lutte anti-fraude et de facturation dans les pays source/destination. Ne lancer aucun payout automatique avant cette validation.

### Solution SIM recommandée pour un voyage au Rwanda
- **Avant le départ (MVP)** : proposer une eSIM internationale de données via un lien/QR d'un revendeur de confiance, avec vérification de compatibilité, prix/durée/volume clairement indiqués et consignes d'installation avant le vol. Une API partenaire eSIM (par exemple [Airalo Partners](https://partners.airalo.com/solutions/resellers)) pourra remplacer le lien après validation commerciale. Préciser qu'une eSIM de voyage peut être data-only et ne garantit pas un numéro rwandais pour les appels/SMS.
- **À l'arrivée** : offrir une option « je veux un numéro local » et diriger le voyageur vers un point de vente agréé MTN/Airtel, avec passeport ou document d'entrée. D'après la [réglementation RURA sur l'enregistrement SIM](https://www.rura.rw/fileadmin/user_upload/RURA/Documents/Sectors/ICT/Regulatory_Instruments/ICT_Regulations_and_Guidelines/Regulation_Governing_SIM_Card_Registration_in_Rwanda.pdf), l'enregistrement d'un visiteur implique vérification d'identité/biométrie et présence ; l'eSIM MTN est également activée en centre de service selon [MTN Rwanda](https://www.mtn.co.rw/helppersonal/what-are-the-benefits-of-the-e-sim/). Confirmer avec l'opérateur si l'aéroport est un point agréé avant de promettre une remise sur place.
- **Téléphone non compatible eSIM** : même parcours, mais SIM physique achetée et activée directement par l'opérateur. Safari OS peut afficher les adresses et heures des points agréés, sans enregistrer le passeport ni effectuer le KYC.
- **Continuité du voyage** : rendre disponibles avant le départ un itinéraire, l'adresse du premier hébergement et les contacts d'urgence consultables hors ligne, afin que le voyageur ne dépende pas d'une connexion à l'atterrissage.

### Ordre de livraison et critères d'acceptation
1. **Décisions fournisseur** : recevoir les docs SaaS Pay et les corridors réels ; obtenir l'approbation du PSP carte ; relever les tarifs/FX ; choisir le partenaire eSIM et confirmer les points SIM locaux. Tant que les réponses manquent, garder le payout manuel et l'eSIM en lien externe.
2. **Encaissement carte (MVP)** : simplifier le choix à la carte pour le touriste international ; rediriger vers un checkout hébergé configuré pour la carte ; supprimer les champs PAN/CVC maison et ne pas enregistrer de carte à l'onboarding. Réussite : paiement de test approuvé, refusé et annulé bien reflétés ; montant/devise/référence validés ; webhook rejoué sans double confirmation ; aucun PAN/CVC dans Safari OS, ses requêtes API, Workpeg ou les logs.
3. **Payout sandbox** : ajouter le modèle, l'adaptateur SaaS Pay et l'écran opérateur d'approbation. Réussite : un paiement test vers un bénéficiaire d'un corridor confirmé, puis un échec et un retry idempotent ; états et frais réconciliables ; aucun transfert déclenché par un agent seul.
4. **Pilote réel contrôlé** : commencer par un seul pays/corridor et des plafonds bas, validation humaine à deux personnes au-delà d'un seuil défini par Safari OS, comparaison avec le relevé et procédure de secours avant élargissement.
5. **SIM/eSIM** : publier d'abord le lien eSIM et le guide local ; intégrer l'API/vente dans Safari OS seulement après accord partenaire. Réussite : le voyageur vérifie la compatibilité, reçoit des instructions compréhensibles avant l'arrivée, sait comment acheter une SIM physique locale et retrouve hors ligne ses contacts essentiels.

### Décisions et informations encore attendues
- Quel est le lien exact du SaaS Pay envisagé, et quels pays africains seront les premiers bénéficiaires ?
- Les touristes doivent-ils payer en USD (comme les devis actuels) ou voir/payer un montant en devise locale ? Quelle devise Safari OS recevra-t-il réellement après règlement ?
- Qui sont les bénéficiaires des payouts (hôtels, guides, chauffeurs, agences) et quelles devises/méthodes utilisent-ils ?
- Safari OS veut-il vendre l'eSIM dans le panier (marge/support/remboursement) ou seulement recommander un fournisseur au lancement ?

### Étape 6 : le réservateur bloque tout
- **Pourquoi :** un voyage payé doit avoir ses hôtels, véhicule, chauffeur, guide et permis réservés, sans double réservation.
- **Comment :** outils `verifier_disponibilite`, `bloquer_chambre`, `assigner_vehicule`, `assigner_chauffeur`, `assigner_guide`, `reserver_permis`. Chaque action crée une ligne dans les tables et est écrite dans le **journal des actions**. Le backend refuse un conflit (chauffeur déjà pris ce jour-là).
- **Technos :** Tables Workpeg (`bookings`, `trip_steps`) via ordres appliqués par le Peg, Durable Object + WebSocket qui pousse chaque action vers l'écran opérateur → les réservations apparaissent en direct.

### Étape 7 : l'assistant de voyage (pendant le séjour)
- **Pourquoi :** le touriste veut savoir à quelle heure on vient le chercher, et être prévenu d'un changement.
- **Comment :** page « Mon voyage » : programme du jour, contacts du chauffeur et du guide, chat pour poser des questions (le LLM lit le dossier du voyage).
- **Technos :** React, WebSocket pour les alertes, LLM avec accès en lecture au voyage.

### Étape 8 : le suivi gère un imprévu (coup de théâtre de la démo)
- **Pourquoi :** c'est là que l'opérateur perd le plus de temps et que le client est le plus stressé.
- **Comment :** un **simulateur d'événements** envoie « vol retardé de 4 h ». Le suivi de voyage utilise ses outils : `decaler_transfert`, `reassigner_chauffeur` (si le premier n'est plus libre), `prevenir_hotel` (arrivée tardive), `notifier_touriste`. Tout se met à jour des deux côtés, et le journal explique chaque décision.
- **Technos :** simulateur (vraie API de vols et de météo = feuille de route), LLM + outils, WebSocket.

---

## Le travail de l'opérateur Safari OS (15 nov.)
Safari OS est le seul opérateur : l'agence qui vend, organise et suit les voyages. Ses fonctions, et ce que le système fait pour lui :

| # | Fonction de l'opérateur | Ce qu'il fait | Aide de Safari OS |
|---|---|---|---|
| 1 | Trouver et répondre aux clients | Demandes par site, WhatsApp, e-mail, agences étrangères ; questions, itinéraire, devis | Planificateur prépare l'itinéraire en brouillon |
| 2 | Construire et vendre le voyage | Étapes, hôtels, activités, prix avec marge, devis, acompte | Financier calcule (code) ; opérateur valide |
| 3 | Réserver chez les partenaires | Hôtels, permis gorilles/parcs (RDB, places limitées), vols intérieurs, guides externes | Réservateur prépare les réservations |
| 4 | Gérer ses ressources | Véhicules, chauffeurs, guides : qui part où et quand, sans double réservation, entretien | Planning + détection des conflits |
| 5 | Suivre le voyage en direct | Accueil aéroport, contact chauffeur, imprévus (vol retardé, panne, météo, client malade) | Agent de suivi propose la réorganisation |
| 6 | Argent et relation client | Factures, relances d'impayés, paiement des partenaires, commissions des agences, avis, fidélisation | Financier + assistant opérateur (Workpeg AI) |

Rôle de l'opérateur dans Safari OS : **décideur**. Il valide, gère les cas spéciaux, fixe ses tarifs et ses notes pour le touriste, et pilote tout depuis le Peg Workpeg.
À faire avant le hackathon : parler 15 min avec un vrai opérateur de Kigali pour vérifier ces difficultés.

## Pilier 2 : le système de gestion de l'opérateur (Peg Workpeg)

Il doit être utile **même sans agents** (client qui réserve par téléphone).

| Module | Ce qu'il fait | Pourquoi |
|---|---|---|
| Réservations | Liste des voyages, statut, source (site, WhatsApp, e-mail), détail jour par jour | Tout voir au même endroit, quelle que soit l'origine |
| Ressources | Véhicules, chauffeurs, guides, planning par jour | Savoir qui est libre, éviter les doubles réservations |
| Partenaires | Hôtels, permis (gorilles, parcs), tarifs, disponibilités | Base de l'itinéraire et du devis |
| Finances | Devis, factures, paiements, impayés, commissions | Savoir qui doit quoi, et ce qu'on gagne |
| Clients | Historique, préférences | Mieux servir, fidéliser |
| Tableau de bord | Chiffre d'affaires, remplissage, alertes | Piloter l'activité d'un coup d'œil |
| Journal des agents | Chaque action des agents, en direct | Confiance : l'opérateur voit et peut corriger |

- **Comment :** les écrans sont écrits en Python avec le SDK Workpeg ; ils lisent et modifient les données via l'API du backend (`http.*`) et reçoivent les mises à jour en direct par WebSocket (`socket`).
- **Assistant opérateur :** le Peg déclare des **actions** dans `workpeg.json` (ex. `qui_est_libre(date)`, `relancer_impayes`, `rapport(periode)`). Quand l'opérateur écrit « qui est libre demain ? » à l'IA de Workpeg, elle appelle l'action, qui appelle notre backend. Alternative si Workpeg AI ne suffit pas : notre propre agent via OpenRouter.
- **Canaux WhatsApp / e-mail :** pour la démo, simulés (un bouton « message WhatsApp reçu » crée une réservation).

---

## L'orchestrateur et les agents (détail technique)
- Chaque agent = **un prompt système + une liste d'outils** (fonctions TypeScript du backend).
- L'orchestrateur reçoit un événement (nouvelle demande, paiement reçu, vol retardé, ordre de l'opérateur) et décide quel agent appeler, dans quel ordre.
- Le LLM **propose** des actions ; le **backend les valide et les exécute** (pas de prix ni de réservation inventés par l'IA).
- Chaque appel d'outil est enregistré dans `agent_logs` (agent, action, données, résultat, heure) et diffusé par WebSocket.

## Technologies, récapitulatif
- **Workpeg SDK (Python)** : Peg opérateur, actions pour Workpeg AI.
- **React** : interface touriste.
- **Hono.js (TypeScript) sur Cloudflare Workers** : API, orchestrateur, agents ; **Durable Objects** : temps réel et copie de lecture.
- **Tables Workpeg** : toutes les données (voyages, ressources, partenaires, finances, clients, journal). Noms de tables en anglais snake_case (`trips`, `quotes`, `bookings`…) ; les noms français de ce document sont historiques. Exception : la table `trajets` et ses champs (`depart`, `arrivee`, `prix_usd`, `notes_touriste`…) gardent leur nom, fixé par le journal des décisions.
- **OpenRouter** : LLM avec tool calling.
- **WebSocket** natif des Durable Objects (API Hibernation) : temps réel ; le Peg utilise WebSocket ou SSE (une seule connexion par page), sinon sondage HTTP.
- **Hébergement** : Workpeg héberge le Peg ; Cloudflare héberge le backend Hono, les Durable Objects et l'app touriste React (voir décision du 14 nov.).
- **Simulateurs** : paiement, vols, météo, WhatsApp/e-mail.
- **Hébergement** : à choisir (VPS, Railway/Render, Cloudflare pour le front).

## Ordre de construction conseillé
1. Modèle de données + données de démo.
2. API du backend (CRUD + outils des agents).
3. Peg opérateur : réservations, ressources, journal.
4. Planificateur + financier → interface touriste (chat + devis).
5. Paiement simulé + réservateur + temps réel.
6. Suivi de voyage + simulateur de vol retardé.
7. Assistant opérateur + tableau de bord.

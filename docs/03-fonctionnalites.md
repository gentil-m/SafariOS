# Safari OS : fonctionnalités proposées et faisabilité avec Workpeg (14 nov. 2026)

## Principe
Construire pour de vrai ce que la démo montre ; simuler le reste. Trois blocs :

### 1. Peg opérateur (sur Workpeg, UI en Python)
- Réservations : liste, détail, statut, source (site / WhatsApp / e-mail, ces deux derniers simulés).
- Ressources : véhicules, chauffeurs, guides, avec un planning simple par jour.
- Partenaires : hôtels et permis (gorilles, parcs) avec disponibilités.
- Finances : devis, facture, paiement (simulé), commission partenaire.
- Journal des agents : chaque action affichée en direct (WebSocket vers notre backend).
- Tableau de bord : chiffre d'affaires, taux de remplissage, alertes.
- Assistant opérateur via **Workpeg AI** : actions déclarées dans le Peg (« qui est libre demain ? », « relance les impayés », « rapport de la semaine »).

### 2. Backend SafariOS (service externe, TypeScript sur Cloudflare Workers)
- Orchestrateur + agents via OpenRouter (tool calling) : planificateur, réservateur, financier, suivi de voyage.
- API REST appelée par le Peg (`http.*`) et par l'interface touriste ; WebSocket pour le temps réel (Durable Objects).
- ~~Base de données à nous (PostgreSQL) comme source de vérité~~ → **Tables Workpeg** comme source de vérité ; le backend garde une copie de lecture pour les agents (Durable Object SQLite).
- Simulateurs : vol retardé, météo, panne, Mobile Money.

### 3. Interface touriste (externe, React)
- Chat : demande en langage naturel, itinéraire jour par jour + devis.
- Ajustement par la conversation, paiement simulé (Mobile Money / carte).
- Assistant de voyage : programme du jour, alertes (ex. vol retardé, transfert décalé).

## Hors démo (feuille de route)
Vrais canaux WhatsApp/e-mail, vrai Mobile Money, vraies API hôtels/RDB, CRM avancé, multi-opérateurs.

## Faisabilité avec Workpeg
> Mise à jour du 17 nov. 2026 : les points ouverts ci-dessous sont tranchés. Voir `PLAN.md` (journal des décisions) et le guide `04-guide-workpeg.md`.
- Oui pour : Peg opérateur en Python, appels à notre API, WebSockets depuis le Peg (une seule connexion par page), Workpeg AI avec actions (22 actions au maximum).
- Externe autorisé par la doc : backend, LLM OpenRouter, front React. **Reste non confirmé : le règlement du hackathon accepte-t-il du code externe.**
- ~~Point ouvert : la doc montre qu'un service externe peut **ajouter** des lignes dans les Tables Workpeg (inbound key), mais pas clairement les lire ou les modifier.~~ **Tranché : un service externe peut seulement ajouter des lignes (inbound key) ; les Tables Workpeg sont la source de vérité, les agents lisent une copie poussée par le Peg.**
- Risques : UI Peg en Python (compilateur vérifié, sous-ensemble limité), approbation du premier Peg jusqu'à 3 jours ouvrés, octroi du scope `inbound` à demander au propriétaire, publication PegStore pas encore en service (démo probablement en `workpeg ui serve --fake-cloud`).
- À faire tôt : créer le compte développeur, faire un Peg « hello world » pour tester le circuit, poser les questions aux organisateurs.

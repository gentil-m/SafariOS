# Safari OS — Vision et plan

**Nom de travail :** Safari OS, la plateforme qui gère un voyage au Rwanda de A à Z, pour le touriste comme pour l'opérateur.

**Hackathon :** Workpeg Kigali Tourism Hackathon 2026 (11-12 décembre 2026, Kigali, 48 h).

**La vision en une phrase :** le touriste décrit son voyage, des agents IA le construisent, le réservent et le suivent en direct, pendant que l'opérateur pilote toute son activité depuis un seul système.

**Pitch (anglais) :** An end-to-end trip management platform powered by multiple AI agents, combined with a complete management system for tourism operators.

## Côté touriste
- Il décrit son voyage en langage naturel et reçoit un itinéraire avec un devis.
- Il ajuste, puis paie (Mobile Money ou carte).
- Pendant le voyage, il a un assistant en direct : programme du jour, alertes et changements.

## Côté opérateur (système de gestion)
- Réservations venant de toutes les sources (site, WhatsApp, e-mail).
- Ressources : véhicules, chauffeurs, guides, avec leur planning.
- Partenaires : hôtels et permis (gorilles, parcs), avec leurs disponibilités.
- Finances : devis, factures, paiements, commissions des partenaires.
- Clients : historique et préférences.
- Tableau de bord : chiffre d'affaires, taux de remplissage, alertes.

## Les agents IA
1. **Planificateur** : transforme la demande en itinéraire réaliste (temps de route, ouverture des parcs, budget).
2. **Réservateur** : vérifie les disponibilités, bloque hôtels, véhicules et guides, prépare les permis.
3. **Financier** : génère le devis, encaisse l'acompte, facture, calcule les commissions.
4. **Suivi de voyage** : surveille les imprévus (vol retardé, météo, panne) et réorganise tout de lui-même.
5. **Assistant opérateur** : exécute des ordres comme « relance les impayés », « qui est libre demain ? », « rapport du mois ».

Un orchestrateur central coordonne les agents. Ils partagent la même base de données, et chaque action est journalisée (historique visible pendant la démo).

## Architecture technique
> ⚠️ Section historique (14 nov.). Les choix ci-dessous ont été remplacés : voir le journal des décisions de `PLAN.md` et `prompt.md` (document de référence). Résumé du choix retenu : Peg Workpeg en Python pour l'opérateur, Hono/TypeScript sur Cloudflare Workers pour le backend et les agents, React pour l'interface touriste, **Tables Workpeg** comme source de vérité (pas de base de données à nous).

- ~~Frontend : Nuxt ou React, deux interfaces (touriste et opérateur).~~ → React pour le touriste ; l'interface opérateur est un Peg Workpeg.
- ~~Backend : Node.js/TypeScript ou Laravel.~~ → Hono/TypeScript sur Cloudflare Workers.
- ~~Base de données : PostgreSQL ou MySQL.~~ → Tables Workpeg.
- IA : LLM avec tool calling via OpenRouter ; chaque agent = un prompt + son jeu d'outils (fonctions backend). Toujours valable.
- Temps réel : WebSockets via Durable Objects. Toujours valable.
- Données : jeu de données réaliste préparé à l'avance (hôtels, parcs, tarifs, véhicules) ; API externes simulées. Toujours valable.

> ⚠️ Point à clarifier en premier : la page de l'événement ne dit pas comment Workpeg doit être utilisé. ~~Lire le SDK : chaque module devient-il un Peg, ou l'IA de Workpeg peut-elle piloter nos fonctions ?~~ **Répondu le 14-17 nov. (docs + SDK) : voir `docs/04-guide-workpeg.md`. Reste ouvert : le règlement accepte-t-il du code externe.**

## Scénario de démo (5 minutes)
1. Une touriste écrit : « 6 jours au Rwanda, gorilles et lac Kivu, 2 personnes, 4 000 $. »
2. Les agents construisent l'itinéraire ; l'écran opérateur montre les réservations qui se créent en direct.
3. Elle paie ; la facture et le planning des chauffeurs se mettent à jour.
4. Coup de théâtre : son vol a 4 h de retard. Le suivi décale le transfert, prévient l'hôtel et réassigne le chauffeur, sans action humaine.
5. L'opérateur demande « rapport de la semaine » ; l'assistant le génère.

## Planning sur 48 heures
- **H0-H6** : modèle de données, données de démo, squelette des deux interfaces.
- **H6-H24** : module opérateur (réservations, ressources, finances) et outils des agents.
- **H24-H36** : agents IA, orchestrateur, temps réel.
- **H36-H44** : scénario de démo de bout en bout, correction des bugs.
- **H44-H48** : finitions, pitch, répétition.

## Qui fait quoi
> Mis à jour le 17 nov. 2026 (voir `PLAN.md`).
- **Gentil** : produit, décisions, comptes et approbations Workpeg, démo et pitch.
- **Coéquipier** : application touriste (React) ; il est seul propriétaire de ce dossier.
- **Cursor (agents)** : contracts partagés, Peg opérateur, backend Hono/Cloudflare, agents IA, données de démo.
- **Ensemble** : démo et pitch.

## Avant le hackathon
- [ ] Clarifier l'usage imposé de Workpeg (lire le SDK, demander aux organisateurs).
- [ ] Demander ce que le règlement autorise comme travail préalable.
- [ ] Modèle de données.
- [ ] Jeu de données de démo.
- [ ] Prototype d'un premier agent (si autorisé).

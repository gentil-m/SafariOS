# Workpeg : hackathon et SDK (recherche du 14 nov. 2026)

Sources : [page événement](https://workpeg.com/events/tourism/), [candidature](https://workpeg.com/events/tourism/apply/), `https://workpeg.com/js/events/events.js` (id `kigali-tourism-2026`), [doc SDK](https://developers.workpeg.com/docs/latest/), [PyPI workpeg](https://pypi.org/project/workpeg/), [repo SDK](https://gitlab.com/workpeg/workpeg-sdk), [conditions développeur](https://workpeg.com/legal/workpeg-developer-terms-%26-conditions.pdf).

## Hackathon : confirmé
- 48 h, 11-12 déc. 2026, Kigali. Début 11 déc. 07:00 CAT. Lieu pas encore annoncé.
- Construire « on the Workpeg platform and ecosystem ». Candidatures sélectionnées ; participation gratuite.
- **Clôture des candidatures : vendredi 4 déc. 2026, 23:59 CAT.**
- Équipe : solo ou 2 à 4 personnes, avec un nom d'équipe.
- Programme provisoire : formation d'équipes et choix du défi J1 10:00, début du hack J1 12:00, **soumission J2 18:00**, présentations J2 20:00, prix J2 22:00.
- Prix : 1 000 $ grand prix + 5 000 $ de crédits boutique Workpeg pour tous (mais la FAQ dit « annoncés plus tard »).
- Contact : contact@workpeg.com.

## Hackathon : inconnu
- Aucun règlement détaillé ni critère de jugement publié pour Kigali.
- Niveau d'obligation Workpeg non précisé (Peg obligatoire ? front externe accepté ?).
- Travail préalable ni autorisé ni interdit explicitement.
- Défis possiblement révélés le jour J.

## SDK Workpeg : ce qu'il faut savoir
> ⚠️ Page du 14 nov. 2026, partiellement obsolète. Le guide à jour est `04-guide-workpeg.md` (SDK 0.167.0, vérifié le 17 nov.). Les corrections importantes sont signalées ~~ainsi~~.
- Package Python : `pip install workpeg` (~~0.165.0~~ **0.167.0 installé, épinglé pour le hackathon ; 0.168.0 existe sur PyPI** ; Python ≥ 3.10, **3.14.4 vérifié pour le compilateur d'UI**). Pas de SDK npm/JS.
- Un Peg = `ui/` + `function/` + `workpeg.json`. Création : `workpeg project create my-peg`.
- **L'UI d'un Peg est en Python** (compilé en JS)~~ ou en « schema » Python~~. Pas de React/Nuxt/HTML/CSS dans `ui/`. Le sous-ensemble Python est limité : pas de constante de module de type liste/dict, pas d'import de constantes.
- Functions : Python `def main(context, payload) -> dict`, en Docker, build sans réseau (dépendances dans `wheels/`). Pour le travail réseau long ou l'état persistant, la doc recommande **son propre service externe**. Les fonctions ne tournent pas encore sur l'infrastructure Workpeg : en local seulement (`project serve --fake-cloud`), et le listener peut être fermé côté plateforme (`DEV_FUNCTIONS_ENABLED`).
- Données : **Tables Workpeg** (pas de Postgres/MySQL). Un service externe peut ajouter des lignes via une inbound key (`POST /v1/inbound/rows/`), et **seulement** ajouter : ni lecture, ni modification, ni suppression. Il faut déclarer `"scopes": ["inbound"]` dans `workpeg.json` **et** que Workpeg accorde ce scope à l'entreprise.
- L'UI Peg peut appeler une API externe (`http.*`), ouvrir **une** WebSocket ou **un** flux SSE par page (jamais vers un hôte Workpeg), et écouter `on_table_change`.
- **Workpeg AI** : le Peg déclare jusqu'à 24 `actions` (outils du modèle) et des `skills` (instructions). Pas d'intégration OpenRouter native.
- Compte développeur : approbation du premier Peg jusqu'à 3 jours ouvrés. Le pipeline de publication PegStore est documenté comme « not running yet ». Frais d'onboarding développeur de 75 $ dans les conditions (applicabilité au hackathon inconnue).
- Dev local : `workpeg ui serve --fake-cloud`.

## Conséquences pour SafariOS
| Prévu | Réalité Workpeg |
|---|---|
| UI Nuxt/React | Impossible dans un Peg ; seulement en appli externe |
| Backend Node/Laravel | OK en service externe appelé par le Peg |
| Postgres/MySQL | Tables Workpeg dans le Peg ; SQL seulement côté externe |
| Agents via OpenRouter | Depuis notre service externe, ou via Workpeg AI (actions/skills) |
| WebSockets | OK depuis l'UI Peg vers notre backend |

Architecture probable : **interface opérateur = Peg (UI Python + Tables Workpeg + actions pour Workpeg AI)**, orchestrateur et agents dans un service externe, à confirmer avec les organisateurs.

## Questions aux organisateurs (contact@workpeg.com)
1. Faut-il livrer un Peg comme artefact principal ? Front/backend externes (Nuxt, Node/Laravel, OpenRouter, Postgres) autorisés, et quelle part doit tourner dans Workpeg ?
2. Peut-on préparer compte développeur, Peg, code et services avant le 11 déc. ? Les défis sont-ils révélés sur place ?
3. Comment démontrer le projet le 12 déc. vu que la publication PegStore n'est pas encore en service et que la review peut prendre 3 jours ? Faut-il un Peg approuvé avant ?
4. Quels critères de jugement et règles (propriété intellectuelle, code préexistant) ? Prix confirmés ?
5. Compte développeur requis avant l'événement ? Frais de 75 $ applicables ?
6. Lieu, ce qui est fourni, canal de contact une fois admis ?

## Accès externe aux Tables (vérifié le 14 nov. 2026, doc + SDK 0.165.0)
- Ajouter une ligne depuis l'extérieur : **oui**, via inbound key (`POST https://api.workpeg.com/v1/inbound/rows/`), une clé par table, 120 req/min, réponse sans les données.
- Lire, modifier, supprimer depuis l'extérieur : **non**. « It cannot read a row, list a table or see another table; it cannot edit or delete a row, even one it added » ([Tables](https://developers.workpeg.com/docs/latest/tables/#what-a-key-can-and-cannot-do)).
- « There is no long-lived server key for the Tables API » ; le jeton Sign in with Workpeg ne sert qu'à `/v1/sso/userinfo`.
- `context["token"]` d'une fonction : CRUD complet, 15 min, seulement pendant l'appel ; interdit de le transmettre ; absent quand le hook est déclenché par une inbound key.
- Les fonctions ne sont pas appelables depuis l'extérieur (seulement hooks, actions de Workpeg AI, dev local).
- Contournements : l'UI du Peg lit les Tables et pousse vers notre API (`http.post`), `on_table_change` côté page, `post_save_hook` qui envoie la ligne à notre backend.

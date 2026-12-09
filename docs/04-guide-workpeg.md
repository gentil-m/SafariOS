# Guide pratique Workpeg pour SafariOS (vérifié le 15 nov. 2026)

Ce guide va de la création du compte développeur à la première action exécutée par Workpeg AI. Tout a été relu dans la doc officielle du SDK, et les commandes ont été lancées avec le SDK **0.167.0** (version installée, `workpeg doctor` et `workpeg project create` exécutés, `workpeg.json` avec actions et skills validé par `workpeg ui build`).

Sources principales :
- Doc SDK : https://developers.workpeg.com/docs/latest/ (pages citées à chaque étape)
- PyPI : https://pypi.org/project/workpeg/ (0.167.0, `requires_python >=3.10`)
- Hackathon : https://workpeg.com/events/tourism/ et https://workpeg.com/events/tourism/apply/ (données dans https://workpeg.com/js/events/events.js, id `kigali-tourism-2026`)
- Conditions développeur : https://workpeg.com/legal/workpeg-developer-terms-%26-conditions.pdf

> **À retenir avant tout.** Trois blocages sont documentés aujourd'hui :
> 1. Le mode test complet (`--fake-cloud`, avec Workpeg AI) et la clé `WORKPEG_PK` ne marchent **qu'après l'approbation du premier Peg** (jusqu'à 3 jours ouvrés).
> 2. Le **builder** de Workpeg et la **publication** « ne tournent pas encore » : une version `main` soumise reste en file d'attente.
> 3. Les **fonctions** ne tournent pas encore chez Workpeg : en dev, elles tournent sur ton ordinateur.
> Il faut donc **s'inscrire et enregistrer le Peg bien avant le 11 déc.**

---

## Installation du SDK

Le SDK est un **package Python via pip** (pas npm, pas de dépôt privé). Il n'y a **pas de commande `workpeg login`** : l'authentification du CLI passe par la variable `WORKPEG_PK` (étape 3). Source : https://developers.workpeg.com/docs/latest/#install et https://pypi.org/project/workpeg/

```bash
# 1. Vérifier Python (3.10 minimum)
python3 --version

# 2. Créer et activer un venv (--copies : conseillé par la doc sous Linux pour le port 443)
python3 -m venv --copies .venv
source .venv/bin/activate

# 3. Installer le SDK, en bloquant la version mineure (le SDK est pré-1.0)
pip install "workpeg~=0.167.0"

# 4. Vérifier
workpeg -v          # affiche : workpeg 0.167.0
workpeg --help
workpeg doctor      # diagnostic : Python, SDK, Docker, réseau

# 5. Pour le mode test --fake-cloud (Linux Debian/Ubuntu)
sudo apt install mkcert libnss3-tools
```

Remarques :
- Sur Debian/Ubuntu, si `python3 -m venv` échoue, il manque le paquet `python3-venv` de la distribution.
- La doc indique simplement `pip install workpeg` ; elle recommande `pip install "workpeg~=0.167.0"` pour tout ce qu'on déploie. Avant de changer de version mineure, lire le [changelog](https://gitlab.com/workpeg/workpeg-sdk/-/blob/main/CHANGELOG.md) (« BREAKING »).
- Docker n'est nécessaire que pour `workpeg function build` et `run --with docker` (message de `workpeg doctor`). Il est déjà installé sur ta machine.
- Ta machine a Python 3.14.4 : c'est compatible avec `>=3.10`, et **3.14.4 est vérifié pour le compilateur d'UI** (25+ builds réels, `workpeg doctor` tout vert). En revanche le chemin **fonction / Docker n'est pas testé** sur 3.14. Si le compilateur se comporte mal, revenir à 3.13 — attention, `python3.12` n'est **pas installé** et `python3.13` n'existe que dans `~/.local/bin/python3.13` (hors PATH) : `~/.local/bin/python3.13 -m venv --copies .venv`.
- La version sur PyPI est **0.168.0** (publiée le 16 nov., une release par jour) : on **reste épinglé à 0.167.0** pour le hackathon.

---

## Étape 1 : créer les comptes

1. **Compte développeur** : ouvrir https://developers.workpeg.com/ ; le formulaire d'inscription apparaît à la première visite. ([Functions › Getting a token](https://developers.workpeg.com/docs/latest/functions/#getting-a-token-workpeg_pk))
2. **Deux comptes / deux entreprises** : un compte de **production** (le Peg des clients) et un compte de **développement** (la copie sur laquelle on construit). En dev, la page agit avec ta vraie session : avec un seul compte, une erreur toucherait les vraies lignes. ([Getting started](https://developers.workpeg.com/docs/latest/getting-started/#before-you-start-use-a-development-business-account), [Test a peg before release](https://developers.workpeg.com/docs/latest/dev-install/#use-a-separate-account-for-development))
3. **Frais** : les conditions développeur prévoient des « onboarding fee » de **75 $** une fois par compte développeur, et **15 %** de frais de plateforme sur les ventes de Pegs (§6.3 des [conditions](https://workpeg.com/legal/workpeg-developer-terms-%26-conditions.pdf)). Leur application au hackathon n'est pas précisée.

## Étape 2 : créer le Peg en local

```bash
workpeg project create safarios
```

Cela crée ([Projects](https://developers.workpeg.com/docs/latest/projects/#what-you-get)) :

```
safarios/
├── AGENTS.md / CLAUDE.md   ← consignes pour un agent de code
├── workpeg.json            ← le manifest (namespace, sdk, entrypoint, runtime)
├── README.md
├── ui/                     ← l'interface, en Python compilé en JavaScript (Scaffold)
│   ├── main.py, app_shell.py, components.py
│   └── pages/ (home, customers, customer, not_found)
└── function/               ← le backend Python, en image Docker
    ├── app/main.py
    ├── requirements.txt
    ├── wheels/             ← les dépendances (le build n'a pas de réseau)
    └── Dockerfile
```

`workpeg.json` généré (testé) :

```json
{
  "namespace": "safarios",
  "sdk": "0.167.0",
  "function": { "entrypoint": "app.main:main" },
  "runtime": { "default": "docker", "docker": { "host": "127.0.0.1", "port": 8000 } }
}
```

Règle importante : **un Peg est uniquement en Python**. Un fichier `.js`, `.html`, `.css`, `.svg` ou `.wasm` dans `ui/` est refusé à la soumission. ([Home](https://developers.workpeg.com/docs/latest/#a-peg-is-python-only), [Projects › submit](https://developers.workpeg.com/docs/latest/projects/#workpeg-project-submit))

## Étape 3 : enregistrer le Peg et obtenir la clé `WORKPEG_PK`

1. Sur https://developers.workpeg.com/, **depuis l'entreprise de développement**, choisir **New peg** et remplir le formulaire. Le Peg passe en revue, qui peut prendre **jusqu'à 3 jours ouvrés**.
2. Quand **le premier Peg est approuvé**, Workpeg marque l'entreprise comme « developer ». Avant ça, l'API refuse les pages de dev avec « This business is not a developer yet. » ([Test a peg before release › Your business must be a developer](https://developers.workpeg.com/docs/latest/dev-install/#your-business-must-be-a-developer))
3. Ouvrir le Peg dans la liste → **API & SDK** → **Generate token**, puis copier le JWT :

```bash
export WORKPEG_PK=<ton-token>
```

La clé est liée à **un seul Peg**. Elle sert à `workpeg project submit`, `workpeg function submit`, `workpeg cdn submit` et au lancement de la fonction en dev. Elle est **refusée par l'API des Tables**. Il faut la traiter comme un mot de passe, sans jamais la mettre dans le code ni dans git. ([Functions › Getting a token](https://developers.workpeg.com/docs/latest/functions/#getting-a-token-workpeg_pk))

## Étape 4 : construire l'interface (`ui/`)

- **Avant l'approbation** : `workpeg ui serve safarios/ui/` sert la page sur `localhost`. Elle n'a pas de session Workpeg, donc elle n'atteint aucune donnée, et le Scaffold n'affiche que l'écran de connexion. ([Test a peg before release](https://developers.workpeg.com/docs/latest/dev-install/#your-business-must-be-a-developer), [Getting started](https://developers.workpeg.com/docs/latest/getting-started/#quick-start))
- **Compiler / valider** : `workpeg ui build safarios/ui/` (testé : produit `ui/dist/` et `ui/dist/manifest.json`).
- L'UI lit et écrit les Tables avec les helpers `workpeg.*`. Elle peut aussi appeler notre backend Hono avec `http.*`, et ouvrir des WebSockets ou un flux SSE. ([Data & realtime](https://developers.workpeg.com/docs/latest/data-realtime/))

## Étape 5 : créer les Tables

Les Tables sont la base de données de Workpeg : des colonnes typées, des lignes validées à chaque écriture, des permissions Unix (`"760"`) et des hooks. **Elles sont créées par le code de l'UI** ([Tables & rows](https://developers.workpeg.com/docs/latest/tables/#workpeg-helpers-peg-ui)). Pour qu'une **action** de Workpeg AI vise une table, il faut lui donner un **`alias`** ([Table aliases](https://developers.workpeg.com/docs/latest/tables/#table-aliases), [Manifest](https://developers.workpeg.com/docs/latest/manifest/#namespace)) :

```python
from workpeg.ui import workpeg

tables = await workpeg.get_tables("trajets")
if len(tables) == 0:
    made = await workpeg.create_table({
        "name": "Trajets",
        "alias": "trajets",          # nom stable, utilisé par les actions
        "namespace": "trajets",
        "permission": "760",
        "columns": [
            {"id": "depart", "name": "Départ", "type": "text", "position": 1000, "required": True},
            {"id": "arrivee", "name": "Arrivée", "type": "text", "position": 2000, "required": True},
            {"id": "prix_usd", "name": "Prix USD", "type": "number", "position": 3000,
             "options": {"decimal_places": 0}},   # cents entiers : 12000 = 120,00 $
            {"id": "notes_touriste", "name": "Notes touriste", "type": "text", "position": 4000},
        ],
    })
```

Types de colonnes disponibles ([Column types](https://developers.workpeg.com/docs/latest/tables/#column-types)) : `text`, `number`, `boolean`, `datetime`, `currency` (code ISO, ex. `"USD"`), `country`, `teammate`, `uuid`, `file`, `mutable_select`, `many_to_many`, `recurrence` (`select` est déprécié).

⚠️ **Les montants sont en cents entiers.** Toutes les colonnes `*_usd`, `*_usd_per_person`, `*_usd_per_night`, `*_usd_foreign` stockent un **nombre entier de cents US** (type `number` avec `options: {"decimal_places": 0}`). `currency` n'est **pas** un montant : c'est une chaîne qui contient un **code ISO-4217** (`"USD"`). L'UI affiche `montant / 100` (donc `12000` dans la table s'affiche `120,00 $`).

Autres helpers : `get_rows(uuid, limit=, offset=)`, `add_row`, `add_rows` (insertion en masse), `update_row`, `delete_row`, et `request_permission`. `create_inbound_key` est fermé : le Peg déclare une permission `inbound` dans `workpeg.json`, puis appelle `workpeg.request_permission("agent_writes")` après un clic. La permission et le callback doivent être approuvés/enregistrés par Workpeg avant que le service puisse recevoir sa clé. `update_row(uuid, row_id, payload)` **remplace toute la charge `data`** : il faut relire la ligne, recopier toutes ses colonnes, puis modifier celles voulues. En dev, les tables sont **à part**, dans un namespace de test `dv-<uuid>` créé à la première utilisation. ([Test a peg before release](https://developers.workpeg.com/docs/latest/dev-install/))

Accès externe (rappel, revérifié) : un service externe peut seulement **ajouter** des lignes, avec une inbound key (`POST https://api.workpeg.com/v1/inbound/rows/`, `Authorization: Bearer wpin_<clé>`, corps exactement `{"data": {<id de colonne>: <valeur>}}`, en-tête `Idempotency-Key` facultatif, 256 Kio maximum, 120 req/min par clé, 240 par table, 20 clés maximum par table). Il ne peut pas lire. « There is no long-lived server key for the Tables API ». ([Tables › Let an outside service add rows](https://developers.workpeg.com/docs/latest/tables/#let-an-outside-service-add-rows), [Backend access from a function](https://developers.workpeg.com/docs/latest/tables/#backend-access-from-a-function))

## Étape 6 : écrire la fonction (`function/`) et les hooks

Contrat ([Functions](https://developers.workpeg.com/docs/latest/functions/), [Projects](https://developers.workpeg.com/docs/latest/projects/#what-you-get)) :

```python
# function/app/main.py
def main(context, payload):
    # context : business, staff, table, actor ("agent" si Workpeg AI), token (15 min)
    # payload : les données de la ligne, ou les arguments d'une action
    return {"ok": True, "peg": "safarios", "payload": payload}
```

Tester hors ligne (testé : renvoie `{"status": "success", ...}`) :

```bash
echo '{"depart":"Kigali"}' > row.json
workpeg function test safarios/ --payload row.json
workpeg function test safarios/ --envelope agent                          # ligne écrite par Workpeg AI
workpeg function test safarios/ --envelope action --action NOM_ACTION     # action du manifest
workpeg function test safarios/ --phase post_save --payload row.json
```

Les **save hooks** ([Save hooks](https://developers.workpeg.com/docs/latest/hooks/), [Tables › Safe hooks](https://developers.workpeg.com/docs/latest/tables/#safe-hooks)) :
- `pre_save_hook` : s'exécute avant l'écriture, peut **refuser** ou **réécrire** la ligne. C'est la place de la validation.
- `post_save_hook` : s'exécute après l'écriture, n'est pas attendu, et son échec n'est pas signalé. C'est la place des effets de bord (prévenir notre backend, par exemple).
- Il y a un hook par phase et par table. Sur la table, on l'écrit `"post_save_hook": "custom.safarios:1"` ; pour un hook intégré, `"default.log_data"`.

⚠️ **En dev, la fonction tourne sur ton ordinateur**, seulement pour tes propres écritures, avec `WORKPEG_PK=<clé> workpeg project serve safarios/ --fake-cloud`. « Workpeg's engine, which will run functions apart from the API, is not available yet. » ([Functions › Running it for a dev install](https://developers.workpeg.com/docs/latest/functions/#running-it-for-a-dev-install), [Test a peg before release › Your function](https://developers.workpeg.com/docs/latest/dev-install/#your-function)) Les dépendances vont dans `wheels/`, parce que le build n'a pas de réseau. ([Function base image](https://developers.workpeg.com/docs/latest/function-base/))

`on_table_change` (côté UI) permet à une page d'être prévenue quand une table change. ([Hearing table changes](https://developers.workpeg.com/docs/latest/table-changes/))

## Étape 7 : déclarer les actions et les skills pour Workpeg AI

Dans `workpeg.json` ([Manifest › Actions](https://developers.workpeg.com/docs/latest/manifest/#actions), [Skills](https://developers.workpeg.com/docs/latest/skills/)). Cet exemple a été **validé par `workpeg ui build`** :

```json
{
  "namespace": "safarios",
  "sdk": "0.167.0",
  "summary": "Gestion des voyages au Rwanda : trajets, devis et réservations de l'opérateur Safari OS.",
  "actions": [
    {
      "name": "list_trajets",
      "title": "Lister les trajets",
      "description": "Liste les trajets enregistrés par l'opérateur, avec leur prix fixe et les notes pour le touriste.",
      "risk": "read",
      "via": { "table": "trajets", "operation": "list",
               "fields": { "depart": "Départ", "arrivee": "Arrivée", "prix_usd": "Prix USD", "notes_touriste": "Notes touriste" } },
      "parameters": { "type": "object", "properties": {} }
    },
    {
      "name": "create_trajet",
      "title": "Ajouter un trajet",
      "description": "Ajoute un trajet avec son prix fixe et ses notes pour le touriste.",
      "risk": "write",
      "via": { "table": "trajets", "operation": "create",
               "fields": { "depart": "Départ", "arrivee": "Arrivée", "prix_usd": "Prix USD", "notes_touriste": "Notes touriste" } },
      "parameters": { "type": "object", "properties": {} },
      "confirm": "Ajouter le trajet {depart} → {arrivee} ?"
    }
  ],
  "skills": [
    { "name": "devis-trajet", "version": "1.0.0", "title": "Préparer un devis de trajet",
      "instructions": "Utilise seulement les trajets de la table trajets. Si un trajet n'existe pas, dis-le et propose de contacter l'opérateur. N'invente jamais un prix.",
      "tools": ["list_trajets"] }
  ],
  "function": { "entrypoint": "app.main:main" },
  "runtime": { "default": "docker", "docker": { "host": "127.0.0.1", "port": 8000 } }
}
```

Comment Workpeg AI exécute une action :
- Chaque action devient un **outil** du modèle, nommé `peg_<namespace>.<name>`, proposé à chaque tour qui concerne le Peg. Limites : **24 actions par Peg**, 64 par espace de travail, et des noms complets de moins de 64 caractères au total.
- **Forme `operation` (préférée)** : `list`, `get`, `create`, `update`, `delete`, `compose`, `add_choice`, `share`. La plateforme l'exécute elle-même, **au nom de la personne**, sans conteneur. `create` et `update` déclenchent le `post_save_hook`.
- **Forme `phase`** (`"via": {"table": "...", "phase": "post_save_hook"}`) : appelle directement notre fonction, et `parameters` est le payload. Comme les fonctions ne tournent pas encore chez Workpeg, il vaut mieux viser la forme `operation` pour la démo.
- **`risk`** (`read`, `write`, `exec`, `external`) décide de la vérification des permissions. Une action `create`, `update`, `delete` ou `compose` doit avoir `write` ou `exec`.
- **Confirmation** : la carte d'approbation affichée à la personne est construite à partir du **`title`**. Le champ `confirm` est validé mais « **pas encore affiché** ». Sur un espace en « full access », une action `write` s'exécute **sans carte d'approbation**. ([Manifest › confirm](https://developers.workpeg.com/docs/latest/manifest/#confirm), [Skills › Skills and actions](https://developers.workpeg.com/docs/latest/skills/#skills-and-actions))
- **Skills** : des instructions en texte, ajoutées seulement aux conversations où une personne les a choisies. Elles **n'accordent aucun droit**, et `tools` n'est lu par rien.
- `summary` : 200 octets maximum. Il ne doit pas contenir « you », « always », « never », « must » ni « do not », sinon le build échoue.
- **La plateforme ne refuse jamais un manifest : elle supprime silencieusement ce qu'elle n'aime pas.** Il faut donc toujours valider avec `workpeg ui build safarios/ui/`. ([Manifest › When your action does not appear](https://developers.workpeg.com/docs/latest/manifest/#when-your-action-does-not-appear))

## Étape 8 : publier le manifest sur le CDN

Workpeg AI lit le manifest à `https://cdn.workpeg.com/pegs/<namespace>/manifest.json`. Le build n'envoie rien : c'est un upload séparé, que seul le propriétaire d'un Peg approuvé peut faire. ([Skills › Publish it](https://developers.workpeg.com/docs/latest/skills/#publish-it), [Manifest › dev](https://developers.workpeg.com/docs/latest/manifest/#dev))

```bash
cd safarios
workpeg ui build ui/
workpeg cdn submit ui/dist/manifest.json --path manifest.json --overwrite
```

La liste des actions est **mise en cache 15 minutes par chat**. Après une correction, il faut donc ouvrir un **nouveau chat**.

## Étape 9 : tester sans publier (dev install, `--fake-cloud`)

Prérequis : Peg approuvé, mkcert installé, et le port 443 ouvert. ([Test a peg before release](https://developers.workpeg.com/docs/latest/dev-install/))

```bash
# Sous Linux, le port 443 est réservé à root. Choisir l'une des deux solutions données par la doc
# (ne jamais lancer workpeg avec sudo) :
sudo setcap cap_net_bind_service=+ep "$(pwd)/.venv/bin/python3"     # venv créé avec --copies
# ou, jusqu'au prochain redémarrage :
sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443

# Page seule :
workpeg ui serve safarios/ui/ --fake-cloud
# Page + fonction qui tourne sur ton ordinateur :
WORKPEG_PK=<clé> workpeg project serve safarios/ --fake-cloud
```

Ensuite :
1. Ouvrir `https://safarios.dev.workpeg.com/b/<business>/` et se connecter avec le **compte de développement**. Si Accounts ne te renvoie pas sur la page, rouvre l'adresse `.dev`.
2. Lire l'avertissement et cliquer sur « I understand ».
3. Chaque sauvegarde d'un `.py` recompile la page. Search, Apps, Sign in with Workpeg et **Workpeg AI fonctionnent comme sur un Peg publié**, avec un badge DEVELOPMENT.
4. **Install for testing** (optionnel, par un owner/admin) : `https://developers.workpeg.com/dev-install/<namespace>`. Il est nécessaire pour que la fonction et ses hooks soient appelés.
5. Nettoyage : `workpeg ui dev-clean safarios/ui/`.

## Étape 10 : la première action exécutée par Workpeg AI

1. Sur la page dev, ouvrir la page du Peg qui crée la table `trajets` (code de l'étape 5, dans `on_mount`), puis ajouter une ligne depuis l'UI, par exemple Kigali → Rubavu.
2. Ouvrir Workpeg AI (les routes `/b/<business>/chats/...`) et démarrer un **nouveau chat**.
3. Demander : « Liste les trajets de Safari OS ». Le modèle appelle `peg_safarios.list_trajets`, une action `read` qui s'exécute directement.
4. Demander : « Ajoute le trajet Kigali → Musanze à 120 $ ». Le modèle appelle `create_trajet` (`write`) et enregistre **`12000`** cents dans `prix_usd` (l'UI affiche `120,00 $`), et une carte d'approbation titrée « Ajouter un trajet » s'affiche, sauf en full access. Le `post_save_hook` de la table est ensuite déclenché.
5. Si rien n'apparaît : vérifier `workpeg ui build`, l'upload CDN, le cache de 15 minutes, et que les noms de colonnes dans `fields` existent bien dans la table.

## Étape 11 : soumettre une version

```bash
cd safarios
workpeg project submit 1.0.0 --dry-run    # vérifie et liste ce qui serait envoyé (testé, sans clé)
workpeg project submit 1.0.0              # branche dev : stockée, non revue, non installée
workpeg project submit main:1.0.0         # release : mise en file pour le build puis la revue
workpeg project status                    # queued, building, in review, published…
workpeg project versions
```

Un numéro de version envoyé est **définitivement utilisé**. Seuls `workpeg.json`, `ui/`, `function/` et `assets/` sont envoyés. ([Projects › Submitting a peg](https://developers.workpeg.com/docs/latest/projects/#submitting-a-peg))

⚠️ « The builder that takes it from that queue is **not running yet** », et la publication non plus : aucune version ne peut être `published` aujourd'hui.

## Étape 12 : distribution sur le PegStore

Les Pegs sont distribués par le **PegStore**, où on peut les découvrir, les installer et les intégrer. ([Architecture](https://developers.workpeg.com/docs/latest/architecture/)) Comme le builder et la publication ne tournent pas encore, **on ne peut pas publier sur le PegStore actuellement**. Pour la démo, il faut s'appuyer sur la **dev install**.

## Le hackathon (rappel revérifié)

- Candidature : https://workpeg.com/events/tourism/apply/. **Clôture le 4 déc. 2026 à 23:59 CAT.** Équipe solo ou de 2 à 4 personnes ; participation gratuite, sur sélection. C'est Gentil qui remplit le formulaire.
- Dates : 11–12 déc. 2026, à partir de 07:00 CAT. Lieu « Venue pending ». Le programme est marqué « Provisional » dans le code source de la page. Soumission le J2 à 18:00, présentations à 20:00.
- Prix : la page affiche 1 000 $ et 5 000 $ de crédits Workpeg store, mais la FAQ dit que les prix seront annoncés plus tard. Il n'y a ni règlement ni critères publiés.

---

## Glossaire Workpeg

| Terme | Sens |
|---|---|
| **Peg** | Une application Workpeg : `ui/`, `function/` et `workpeg.json`, installée dans une entreprise (business). |
| **SDK** | Le package Python `workpeg` : CLI, compilateur d'UI et runtime des fonctions. |
| **Business** | L'entreprise ou l'espace de travail. Les données et les Pegs y appartiennent ; « developer business » = autorisée à lancer des pages de dev. |
| **namespace** | L'identité du Peg (`safarios`). Elle préfixe les outils de l'IA et les alias, et désigne le manifest sur le CDN. |
| **Manifest (`workpeg.json`)** | Tout ce qui n'est pas du code : namespace, sdk, actions, skills, summary, search, permissions, scopes, dev, function, runtime. |
| **Scaffold** | Le cadre d'UI standard : barre latérale, sélecteur d'entreprise et connexion. |
| **Function** | Le backend Python `main(context, payload)`, empaqueté en Docker, sans réseau au build. |
| **Save hook** (`pre_save_hook` / `post_save_hook`) | Le code lancé parce qu'une ligne a été écrite. |
| **Tables / Rows** | La base de données de Workpeg : colonnes typées, lignes, permissions, namespaces et alias. |
| **Alias** | Le nom stable d'une table, utilisé par les actions. |
| **Inbound key** | La clé qui permet à un service externe d'**ajouter** des lignes, et rien d'autre. |
| **Workpeg AI** | L'assistant de la plateforme, à l'écran `/b/<business>/chats`. |
| **Action** | Un outil déclaré dans le manifest que Workpeg AI peut appeler (forme `operation` ou `phase`). |
| **Skill** | Des instructions en texte qu'une personne active pour une conversation. Elles n'accordent aucun droit. |
| **risk** | La classe de l'action (`read`, `write`, `exec`, `external`), qui décide des vérifications. |
| **Dev install** | Le test d'une version non publiée sur `https://<namespace>.dev.workpeg.com`, via `--fake-cloud`. |
| **`WORKPEG_PK`** | La clé du Peg, générée dans **API & SDK**, pour soumettre et pour lancer la fonction en dev. |
| **Branches `dev` / `main`** | `dev` = version de développement non revue ; `main` = release revue. |
| **CDN** | `cdn.workpeg.com/pegs/<namespace>/` : le manifest et les ressources (`workpeg cdn submit`). |
| **PegStore** | Le catalogue de distribution des Pegs. |
| **Workflows / outils internes** | **Ces termes n'existent pas dans la doc du SDK.** Les équivalents concrets sont les save hooks, les actions et la fonction. |

## Ce qui manque dans la doc

1. **« Workflows » et « outils internes »** : aucune page ne les mentionne. On ne sait pas si la plateforme a un moteur de workflows en dehors des hooks.
2. **Inscription développeur** : on ne sait pas comment ni quand les frais de 75 $ sont payés, ni ce que le formulaire New peg demande exactement.
3. **Délai d'approbation** : « jusqu'à 3 jours ouvrés », sans garantie. Rien ne dit comment l'accélérer pour un hackathon.
4. **Builder et publication « not running yet »** : aucune date. Impossible de livrer un Peg publié ou installable par d'autres entreprises.
5. **Exécution des fonctions** : « Workpeg's engine … is not available yet ». Pas de date ; en attendant, un `post_save_hook` vers notre backend ne marche que si notre ordinateur fait tourner `project serve`.
6. **Actions sur une dev install** : la doc ne dit pas clairement si Workpeg AI voit les actions d'un Peg seulement en dev (sans installation), ni si elles visent les tables de test `dv-<uuid>`.
7. **Carte d'approbation** : `confirm` n'est pas affiché. Les « presets » d'accès (full access, etc.) ne sont pas décrits sur les pages lues.
8. **Workpeg AI** : aucune info sur le modèle utilisé, les quotas, le coût, ni la possibilité de lancer l'IA automatiquement (sans qu'une personne lui parle).
9. **Python 3.14** : le compilateur d'UI est désormais vérifié sur 3.14.4 ; le chemin fonction/Docker reste non testé sur cette version.

## Questions à poser aux organisateurs (contact@workpeg.com)

1. Pour le hackathon, faut-il un **Peg** comme livrable principal ? Un front React et un backend Hono externes, reliés au Peg, sont-ils acceptés ?
2. Peut-on **créer le compte développeur et enregistrer le Peg avant le 11 déc.**, pour que l'approbation (jusqu'à 3 jours ouvrés) soit faite à temps ? Pouvez-vous accélérer l'approbation des participants ?
3. Les **75 $ d'onboarding** s'appliquent-ils aux participants ?
4. Le builder et la publication étant « not running yet », **comment la démo du 12 déc. sera-t-elle jugée** ? Une dev install (`--fake-cloud`) suffit-elle ?
5. Les **fonctions** pourront-elles tourner sur l'infrastructure Workpeg pendant l'événement, ou seulement sur nos ordinateurs avec `project serve` ?
6. Sur une dev install, **Workpeg AI voit-il les actions** du manifest uploadé sur le CDN ? Faut-il cliquer sur « Install for testing » ?
7. Y a-t-il un **moyen officiel de lire les Tables depuis un serveur externe** (clé serveur, webhook fiable), ou faut-il passer par l'UI du Peg et les hooks ?
8. **Workpeg AI peut-il agir sans message d'une personne** (par exemple quand une ligne est créée) ?
9. Quelles **limites ou quotas de Workpeg AI** s'appliquent pendant l'événement, et est-ce gratuit ?
10. Quels sont les **critères de jugement**, le **règlement** (code écrit avant l'événement, propriété intellectuelle) et les **prix confirmés** ?
11. Le « workflows » ou les « outils internes » existent-ils comme fonctionnalités de la plateforme ? Où est leur doc ?
12. Lieu, matériel fourni, et canal de contact pendant l'événement ?

---

## Corrections du 17 nov. et mise à jour du 9 déc.

Cinq faits bloquants, tirés de l'audit technique du 17 nov. 2026 (source SDK 0.167.0 et doc officielle). Ils complètent ce guide : **en cas de désaccord, `prompt.md` fait foi.**

1. **Permission entrante actuelle :** déclarer une seule permission `inbound` (ici la portée `{"table":"*"}`) et utiliser `request_permission`. `create_inbound_key` n'est plus disponible; la permission et le callback signé nécessitent l'approbation Workpeg.
2. **Pas de Python généré avec des structures de données :** les constantes de module ne peuvent être qu'une chaîne, un nombre ou un booléen. `COLUMNS = [...]`, tout `import schema` ou `from schema import ...` échoue (`Unknown name in expression`). Le générateur conserve les exemples locaux dans `seed-data/generated/seed.py`, hors du paquet Peg.
3. **`compose` est inutilisable pour nous :** il crée une table à partir d'un *alias abstrait* frappé par un opérateur, puis sa première ligne. L'action `compose_reminder` est donc supprimée (plan ramené à **22 actions**) ; le brouillon de rappel devient une action de **page** du Peg appelant le backend `draft_reminders`.
4. **`via.key` obligatoire :** les actions `get`/`update`/`delete` prennent un id de ligne que l'IA n'a pas. On ajoute `"via": {"table": "<alias>", "key": "ref"}` à chaque action `get_*`/`update_*` ; un id est essayé avant la clé, et une valeur **ambiguë est refusée** — d'où l'unicité stricte des `ref`.
5. **`currency` n'est pas une somme** (c'est un code ISO-4217) et **`update_row` remplace toute la charge `data`** : montants en cents entiers (`number`, `decimal_places: 0`), et obligation d'un helper *read-modify-write* avant toute page d'édition.

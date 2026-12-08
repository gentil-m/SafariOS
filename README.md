# Safari OS

Plateforme de gestion de voyages au Rwanda de A à Z, pilotée par des agents IA, pour le touriste et l'opérateur. Projet pour le Workpeg Kigali Tourism Hackathon 2026.

## Le plan
**[PLAN.md](PLAN.md)** : le plan vivant (décisions, questions ouvertes, parcours étape par étape). C'est le fichier qu'on modifie.

## Développement local

```bash
npm install
npm run dev          # API (wrangler, :8787) + app touriste (Vite, :5173)
```

Ou deux terminaux : `npm run dev:api` puis `npm run dev:web`. Ne pas fixer `VITE_API_BASE_URL` sur
`:8787` dans `tourist-web/.env.local` — Vite proxyfie `/api` et `/ws` vers le Worker. Voir
`tourist-web/README.md`.

Compte touriste : connexion **Google uniquement** (calendrier inclus), tunnel d’onboarding en 5
étapes, synchronisation du programme vers Google Calendar. Copier `backend/.dev.vars.example` vers
`backend/.dev.vars`, renseigner `GOOGLE_*`, puis appliquer les migrations D1 :
`cd backend && npx wrangler d1 migrations apply AUTH_DB --local`.

## Documents de référence
- [Vision et plan initial](docs/01-vision-et-plan.md)
- [Workpeg et règlement](docs/02-workpeg.md)
- [Fonctionnalités et faisabilité](docs/03-fonctionnalites.md)
- [Guide pratique Workpeg, du compte à la première action IA](docs/04-guide-workpeg.md)

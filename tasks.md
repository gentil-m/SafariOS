# tasks.md : tâches de Safari OS (Workpeg Kigali Tourism Hackathon 2026)

> Convention : chaque test d'imprévu a **deux** cases — le test de scénario automatisé (mode `local-seed`, LLM simulé) **et** le passage en direct. La définition de « fait » exige les deux ; on ne coche pas sur une simple démo.

## À faire par Gentil

### Phase 0 — comptes et candidature (avant l'événement)
- [ ] Créer le **compte Workpeg de développement** et le **compte de production** (deux entreprises)
- [ ] **Enregistrer le Peg** « New peg » depuis l'entreprise de développement (approbation jusqu'à 3 jours ouvrés)
- [ ] Générer la clé **`WORKPEG_PK`** (API & SDK) et la garder hors du dépôt
- [ ] Obtenir l'octroi du **scope `inbound`** sur l'entreprise (déclarer `"scopes": ["inbound"]` dans `workpeg.json` ne suffit pas : sans l'octroi Workpeg, les appels inbound renvoient 403)
- [ ] Créer la clé **OpenRouter**
- [ ] Créer le compte **Cloudflare**
- [ ] **Déposer la candidature au hackathon avant le 4 déc. 2026 à 23:59 CAT** (date limite dure)
- [ ] Récupérer les **clés sandbox Flutterwave** (cartes et mobile money)

## TÂCHES

### À faire par Cursor
- [ ] Faire le **prototype aller-retour option B** (Phase 1) : ajout d'une ligne `agent_orders` par le backend via inbound key → la page Peg ouverte l'applique → la synchro pousse le changement → le réplica est à jour → l'événement s'affiche (conditionné à l'approbation du Peg ; sinon `ui serve` + clé collée à la main, et le risque reste ouvert)

### Tests démo — imprévus (Cursor, puis validation en direct)
- [ ] **Imprévu 1, test automatisé** : vol retardé de 4 heures — scénario `local-seed` avec LLM simulé ; l'agent 4 (suivi) recalcule le transfert, réassigne le chauffeur libre, prévient l'hôtel et le touriste
- [ ] **Imprévu 1, passage en direct** : le même scénario rejoué en direct (Peg ouvert, `DATA_MODE=workpeg`)
- [ ] **Imprévu 2, test automatisé** : panne de véhicule — scénario `local-seed` avec LLM simulé ; réassigner un autre véhicule **et** un chauffeur libres, sans double réservation
- [ ] **Imprévu 2, passage en direct** : le même scénario rejoué en direct
- [ ] **Imprévu 3, test automatisé** : météo qui ferme un parc — scénario `local-seed` avec LLM simulé ; proposer une alternative le même jour dans la même zone, recalculer la différence de prix, prévenir le touriste
- [ ] **Imprévu 3, passage en direct** : le même scénario rejoué en direct

### Avant la soumission
- [ ] La **démo de 5 minutes passe 3 fois de suite** depuis un état réinitialisé
- [ ] **Workpeg AI répond aux 3 commandes opérateur** (« who is free tomorrow? », « remind unpaid invoices », « weekly report ») ou le repli documenté fonctionne
- [ ] La **vidéo de secours** est enregistrée
- [ ] Soumission faite avant le J2 18:00 CAT

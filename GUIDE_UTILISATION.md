# Manuel d'utilisation — PhysioPulse Telemetry

## 1. Rôle de l'application
**PhysioPulse Telemetry** est une PWA mobile-first d'analyse physiologique 1 Hz. Elle récupère vos séances et métriques matinales depuis **Intervals.icu**, exécute un moteur de calcul mathématique local à 1 Hz (intervalles, dérives, seuils ventilatoires, anomalies) et génère une synthèse critique via **Google Gemini**.

## 2. Démarrage rapide
1. Ouvrez le **Coffre-Fort Local** via l'icône `⚙️` en haut à droite (ou cliquez sur les pastilles `Intervals` / `Gemini`).
2. Renseignez `INTERVALS_ATHLETE_ID`, `INTERVALS_API_KEY`, `GEMINI_API_KEY`, ainsi que votre `CP` (Watts) et votre `W'` (Joules).
3. Cliquez sur **Enregistrer** (stockage local navigateur `GLOBAL_ATHLETE_VAULT_V1`).
4. Sur l'écran principal, laissez la date vide pour analyser la dernière séance (ou sélectionnez une date précise), puis cliquez sur **⚡ Analyser ma journée (1-Click)**.

## 3. Fonctionnalités & Protocole d'analyse
- **Pipeline en 3 étapes** :
  1. **Intervals.icu** : téléchargement de l'activité 1 Hz et du Wellness matinal.
  2. **Maths 1 Hz** : calcul local des indicateurs clés, intervalles et dérives.
  3. **Synthèse Gemini** : génération du verdict exécutif.
- **Journée Consolidée & Multi-séances** : si plusieurs séances ont lieu le même jour, des onglets dédiés permettent de basculer entre la vue consolidée et chaque séance.
- **Verdict Exécutif & Wellness** : affiche le statut global (`VERDICT`), les **Points Forts**, les **Points de Rupture**, les **Axes Prioritaires (24–48 h)**, les notes techniques, le **Wellness Matinal** et la grille des **Indicateurs clés (KPI)**.
- **Maths Essentielles de Séance** (accordéon dépliable avec bouton `Tout déplier / Tout replier`) :
  1. **Intervalles de Travail & Dérives (1 → N / Début-Fin)** : triptyque et tableaux larges (puissance, FC, EF, ventilation, DFA α1, température centrale `Tcore`).
  2. **Seuils SV1 / SV2** : comparaison Normothermie vs Hyperthermie.
  3. **Incidents, Auto-Pauses & Tachypnée** : chronologie des anomalies détectées.
- **Chat Gemini intégré & Assistant unifié** :
  - `#chat-section` en bas de rapport avec suggestions calibrées sur les chiffres réels de la séance (et bouton flottant `💬 Question`).
  - Widget unifié **? Aide** (manuel interactif) et **✨ Gemini** (chat d'aide contextuel à dictée vocale).

## 4. Réglages, Hors-ligne & Exports
- **Coffre-fort (`GLOBAL_ATHLETE_VAULT_V1`)** :
  - **Exporter JSON / Importer JSON** pour sauvegarder ou transférer votre configuration.
  - **Sélection `LLM_MODEL`** : priorise `gemini-4-hydrogen` avec bouton d'actualisation `↻` des modèles disponibles.
  - **Analyse auto au démarrage** : cochez `Lancer l'analyse 1-Click automatiquement à l'ouverture`.
- **Exporter la journee** : `Pack complet` reunit dans un seul fichier seances, flux 30 s, wellness, 7 jours precedents, calculs 1 Hz, debriefs et donnees GlycoLab presentes sur le meme appareil. A telecharger, partager (Android) ou copier dans Claude ou Gemini. Ni cle, ni identifiant, ni position GPS.
- **Import CSV 1 Hz local (hors-ligne)** : dans le coffre-fort, sélectionnez un fichier `.csv` et cliquez sur **Analyser CSV** pour travailler sans connexion.
- **Thème** : bascule clair/sombre persistante via l'icône soleil/lune dans la barre supérieure.

## 5. Astuces
- Vérifiez que les deux pastilles `Intervals` et `Gemini` soient vertes avant de lancer l'analyse.
- Sur smartphone, activez **Vue tableau large** au-dessus des tableaux de dérive et d'intervalles pour lire toutes les colonnes confortablement.

# 🤖 AGENTS.md — Directives & Guide Technique pour Agents IA

Ce document contient les informations d'architecture, règles techniques, pièges connus et instructions opérationnelles pour tout agent IA (ou développeur) intervenant sur le dépôt **TeslaPricing**.

---

## 🎯 1. Vision et Périmètre du Projet

- **Objectif** : Observatoire complet des stations Tesla Supercharger en France (plus de 330 stations répertoriées).
- **Fonctionnalités clés** :
  1. Suivi et historisation précise des tarifs en €/kWh (Heures Pleines / Heures Creuses, propriétaires Tesla vs marques tierces).
  2. Cartographie interactive avec Leaflet (statuts Ouvert/Travaux/Projet, V2/V3/V4, compatibilité CCS).
  3. Répertoire de recherche avec filtres avancés et tris instantanés.
  4. Visualisation des tendances macro-économiques (graphiques Recharts depuis 2021).
  5. Simulateur de coût de recharge paramétrable.
  6. Historique persistant des tarifs synchronisé et mis à jour automatiquement via le flux nocturne.

---

## 🏗️ 2. Architecture Technique

Le projet adopte une architecture full-stack unifiée servie par un unique processus Node.js :

```
                        +----------------------------+
                        |       server.ts            |
                        | (Express + TSX runner)     |
                        +--------------+-------------+
                                       |
                +----------------------+----------------------+
                |                                             |
                v                                             v
        [API Routes /api/*]                       [Vite Middleware SPA]
                |                                             |
                v                                             v
        [server/db.ts]                            [React 19 + Tailwind v4]
                |                                             |
        [superchargers_db.json]                     [Leaflet + Recharts]
```

### A. Serveur (`server.ts`)
- Utilise **Express** avec le middleware Vite en mode développement (`createViteServer({ server: { middlewareMode: true }, appType: 'spa' })`).
- En production (`NODE_ENV=production`), sert le dossier statique `dist/` pré-construit.
- Port par défaut : `3000` (écoute sur `0.0.0.0`).

### B. Couche Données (`server/db.ts`)
- **Pas d'ORM lourd** : La persistance repose sur `server/data/superchargers_db.json` (~3.2 Mo).
- Les données sont chargées en mémoire via un singleton `dbInstance` lors du premier appel à `initDatabase()`.
- Chaque écriture (par ex. `importCollectedPrices()`) modifie l'instance en mémoire et déclenche une sérialisation synchrone atomique via `fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2))`.
- Seed d'origine : `server/data/france_sites_raw.json`.

### C. Frontend (`src/`)
- Entrée : `src/main.tsx` montant `src/App.tsx`.
- Gestion des onglets : routage par le fragment d'URL (`src/router.ts`, ex. `#/liste?q=rennes`, `#/carte?station=6507` — identifiant unique, car certains slugs sont partagés par plusieurs stations). Pas de routage par chemin : l'application est servie sous un préfixe inconnu par l'Ingress Home Assistant.
- Référencement (`server/seo.ts`) : seule exception au routage par fragment, les pages station `/superchargeur-<nom>-<id>` (`src/stationPage.ts`) sont rendues côté serveur sur le gabarit `index.html` (titre, tarifs, JSON-LD), puis ouvrent la fiche dans l'application. Chemins à la racine uniquement, pour garder valides les ressources relatives. Liens absolus (canonique, sitemap, `og:image`) construits depuis `PUBLIC_URL` / option `public_url` ; vide = instance privée en `noindex`.
- Style : **Tailwind CSS v4** via `@tailwindcss/vite` (imports dans `src/index.css`).
- Graphiques : **Recharts** (nécessite `react-is`).
- Carte : **Leaflet** avec tuiles libres sans clé API (ESRI Dark Gray Canvas, OpenStreetMap France et Satellite ESRI).
- Application installable (PWA) : `public/manifest.webmanifest` et service worker `public/sw.js` (JavaScript non compilé, chemins relatifs à cause de l'Ingress), enregistré par `src/pwa.ts` en production uniquement. Pages et API en réseau d'abord avec repli hors connexion ; les réponses d'API servies depuis le cache portent l'en-tête `X-SW-Cached-At` (bandeau « Hors connexion » dans `App.tsx`). Changer de stratégie de cache impose d'incrémenter `VERSION` dans `sw.js` (purge des anciens caches). Tuiles de carte non mises en cache.

### D. Déploiement Conteneurisé (`Dockerfile` & `docker-compose.yml`)
- Multi-stage build (`node:24-alpine`) : build du frontend Vite et packaging du serveur en un fichier autonome `dist/server.cjs`.
- Persistance obligatoire : Monter le dossier `./server/data:/app/server/data` en volume pour conserver les relevés et mises à jour de prix.
- Configuration du port via la variable d'environnement `PORT` (par défaut `3000`).

### E. Automatisation Nocturne & Conflits Git (`scripts/update-stations.ts`)
- Un workflow GitHub Actions (`.github/workflows/update-stations.yml`) actualise chaque nuit la liste des stations (supercharge.info), envoie si configuré une alerte Telegram lors des évolutions (ouvertures, travaux, nouvelles stations via `scripts/lib/telegram.ts`), et commite directement sur le dépôt GitHub. `scripts/update-prices.ts` et `npm run update-prices` restent disponibles comme alias.
- **Tarifs Tesla** : l'API FindUs est bloquée par Akamai pour tout client non-navigateur (runners, serveurs, `curl`, Node — même via IP résidentielle ou VPN). Ne pas réintroduire d'appel **direct** à Tesla depuis un serveur. La collecte principale est le relevé hebdomadaire `.github/workflows/collect-prices.yml` (`scripts/collect-prices.ts`) : chaque requête passe par Bright Data Web Unlocker (`scripts/lib/brightdata.ts` ; seul le `locationId` répond, le slug renvoie le plus souvent un JSON vide ; Tesla limite à ≈ 1 requête / 5 s, d'où les nouveaux essais sur 429 / captcha ; Bright Data renvoie aussi des réponses vides ou des 502 au hasard, ≈ 1 station sur 6, retentées comme ratés passagers `503` ; quand le taux de réussite s'effondre, Bright Data bride la zone — « auto-throttled due to low success rate », 10 requêtes / min, vu le 20/12/2026 — : le relevé passe alors toutes files confondues à `THROTTLED_PER_MIN` (8) requêtes / min via `RequestPacer`, et le signale dans le résumé et sur Telegram). GitHub lance les tâches planifiées de ce dépôt avec plusieurs heures de retard (7 à 8 h observées) : le relevé tourne avec 3 requêtes en parallèle (`CONCURRENCY`, chaque requête Bright Data sort d'une IP différente), 60 s maximum par requête, et s'arrête de lui-même à `MAX_MINUTES` (200) en important ce qu'il a relevé ; les workflows planifiés à heure fixe (`backup-occupancy.yml`) contrôlent `github.event.schedule`, jamais l'heure de démarrage, le relevé est importé dans l'add-on via `POST /api/prices/import` (`source: 'brightdata'`, clé `import_key`) et les changements de tarif sont envoyés sur Telegram (`notifyPriceCollection()` dans `scripts/lib/telegram.ts`). Les tarifs actuels et la liste des stations sont lus sur l'add-on, jamais dans la base du dépôt. En secours : l'extension Chrome `extension/` (onglet tesla.com en arrière-plan, même import), ou le favori `scripts/collector.js` (`npm run collector`) puis `npm run import-prices -- <fichier>`. La règle « tarif modifié » est `pricingChanged()` (`scripts/lib/tesla-pricing.ts`), partagée par l'import et le relevé. L'API GraphQL de l'app mobile (`akamai-apigateway-charging-ownership`) a été sondée en 10/2026 : joignable avec un jeton de compte, mais réponses vides — inutile de la retenter sans nouvelle piste. La logique d'analyse des tarifs est partagée dans `scripts/lib/tesla-pricing.ts`.
- **Mes recharges** (`scripts/lib/invoices.ts` : logique pure ; `server/my-charges.ts` : TeslaMate API, cache 1 h, accès ; authentification Basic identifiant + mot de passe comme MyTeslaMate — identifiant par défaut = sous-domaine de `*.api.myteslamate.com`, comme l'appli MyTeslamateApiMobile — ou Bearer si aucun identifiant) : sessions TeslaMate payantes rattachées aux stations par position (< 300 m), comparées au relevé de prix en vigueur à la date (heure de Paris) et au créneau HP / HC du début de session. **Données personnelles** : `/api/my-charges` et le drapeau `myCharges` de `/api/config` n'acceptent que le proxy Ingress du Supervisor (`172.30.32.2`) ou la clé d'import ; ne jamais assouplir ce contrôle (le site est public). Le service worker ne met pas cette route en cache.
- **Occupation des stations** (`scripts/lib/occupancy.ts` : logique pure ; `server/occupancy.ts` : téléchargements, stockage, planification dans `server.ts`) : le serveur lit toutes les `occupancy_interval_min` minutes (15 par défaut sur base persistante, 0 = désactivé) le fichier IRVE dynamique consolidé de transport.data.gouv.fr (`FRTSLE…` = points Tesla ; état publié par Tesla, ≈ 4 700 points, ≈ 4 100 à jour à l'heure). Les points sont rattachés à nos stations par position depuis le fichier IRVE statique (≈ 130 Mo, lu en flux, une fois par semaine ; `id_station_local` ne correspond à aucun de nos identifiants). Un point périmé (> 6 h), inconnu ou hors service n'est pas compté. Taux cumulés par jour × heure de Paris (168 cases), dans `occupancy.json` du dossier de données, **pas** dans `superchargers_db.json`. Sauvegarde hebdomadaire (dimanche 20 h Paris, `.github/workflows/backup-occupancy.yml` : deux crons UTC filtrés sur l'heure de Paris) via `GET /api/occupancy/export` (clé d'import, sans `current` ni `lastError`) vers `server/data/occupancy.json` (une station par ligne, `formatStore()`) ; `loadOccupancyStore()` repart de ce fichier quand le dossier de données n'en a pas. Ne jamais écraser la sauvegarde avec un export vide (`isValidStore()`).
- **Stations sur base persistante séparée** (`DATA_DIR`, add-on HA) : le serveur synchronise lui-même les stations depuis supercharge.info (démarrage + 24 h, `syncStationsFromRegistry()`), avec la même logique que le script nocturne (`scripts/lib/station-sync.ts`), et peut aussi notifier sur Telegram si `telegram_bot_token` et `telegram_chat_id` sont configurés. Les évolutions sont historisées dans `stationEvents`. Ne jamais remplacer la base de l'add-on par celle de GitHub : elle écraserait les tarifs importés.

### F. Appli Android (`android/`)
- Trusted Web Activity (android-browser-helper, `LauncherActivity`) : aucune interface native, tout vient de la PWA. Ne pas y ajouter d'écrans.
- Projet Gradle déclaré à la racine (`settings.gradle.kts` → `android/app`) car Forge-Apk compile depuis la racine ; ces fichiers sont exclus de l'image Docker (`.dockerignore`). Builds : `.github/workflows/android.yml` (debug, chemins `android/**`) et `android-release.yml` (manuel).
- `/.well-known/assetlinks.json` (`server/app.ts`) publie les empreintes de l'option `android_cert_sha256` pour `fr.florian.teslapricing` et `.debug` : garder ces noms de paquets alignés avec `android/app/build.gradle.kts`.

### G. Versions de l'add-on
- **Une PR ne change jamais `version` dans `tesla-pricing/config.yaml`.** Elle ajoute ses nouveautés (rédigées pour l'utilisateur de l'add-on) sous `## À venir`, en tête de `tesla-pricing/CHANGELOG.md` ; créer la section si elle n'existe pas.
- La version est publiée à la main par le workflow **Version de l'add-on** (`.github/workflows/addon-release.yml`, type mineure / correctif / majeure) : tests (`ci.yml`), nouveau numéro, `## À venir` → `## X.Y.Z`, commit `chore(release)` sur `main`, tag `addon-vX.Y.Z`, puis image GHCR (`addon-image.yml`). Il échoue si `## À venir` manque ou est vide.
- Les tags `vX.Y.Z` sont réservés aux APK (Forge-Apk calcule la version suivante à partir d'eux) : ne pas en créer pour l'add-on.

---

## ⚠️ 3. Gotchas & Pièges Fréquents (Important pour Agents)

1. **Installation des Dépendances** :
   - ⚠️ Toujours exécuter `npm install --legacy-peer-deps` (ou `npm i --legacy-peer-deps`).
   - Raison : Conflit de version optionnelle de peer dependency entre `vite@8.3.0`, `esbuild` et `tsx`.
2. **Dépendance Recharts & `react-is`** :
   - `recharts` requiert `react-is` au runtime dans le bundler Vite. Ne jamais supprimer `react-is` du `package.json`.
3. **Vite Config `__dirname`** :
   - Vite 8 recommande `import.meta.dirname` au lieu de `__dirname` dans `vite.config.ts`.
4. **Persistance JSON & Sauvegarde** :
   - Ne pas corrompre `server/data/superchargers_db.json`. Si une migration de schéma est requise, s'assurer d'écrire un script de migration propre dans `server/` ou faire une copie de sauvegarde préalable.
5. **Slug et Clé Unique des Superchargeurs** :
   - La clé unique est `id` (identifiant supercharge.info). Le champ `locationSlug` (ex: `rennessupercharger`) n'est **pas** unique : une vingtaine de slugs sont partagés par plusieurs stations d'une même ville (Rennes, Marseille, Cagnes-sur-Mer…). L'utiliser pour l'affichage et les liens Tesla, jamais pour retrouver une station de façon certaine. `/api/superchargers/:slug` accepte aussi un `id`. Toujours normaliser les slugs en minuscules.
6. **Gestion des dev servers par agents** :
   - La commande `npm run dev` lance `tsx server.ts` qui est un processus daemon bloquant. Toujours utiliser l'option `IsDaemon: true` lors de son lancement via l'outil d'exécution de commandes.

---

## 📋 4. Guide des Typages Principaux (`src/types.ts`)

Pour toute modification ou extension de données, respecter scrupuleusement ces interfaces :

- `Supercharger` :
  - `id`: string
  - `locationSlug`: string (clé d'URL et de recherche)
  - `name`: string
  - `status`: `'OPEN' | 'CONSTRUCTION' | 'PLAN'`
  - `powerKw`: number (150, 250, 300, etc.)
  - `stallCount`: number
  - `otherEVs`: boolean (vrai si accessible aux non-Tesla)
  - `currentPricing`: `SuperchargerPricing`
  - `lastCheckedAt?`: string (`YYYY-MM-DD`, dernier passage du collecteur, prix modifié ou non ; seuils de fraîcheur dans `src/freshness.ts`, partagé avec le serveur)
  - `priceHistory`: `PriceSnapshot[]`

- `pricebooks?: PricebookSlot[]` sur `Supercharger` et `PriceSnapshot` : grille complète de Tesla (`src/pricebooks.ts`, partagé serveur / relevé / interface). `currentPricing` n'en est que le résumé HP (prix le plus haut) / HC (prix le plus bas) : une grille compte souvent un palier intermédiaire et trois types de véhicules (`TSLA`, `NTSLA`, `MSP`). Un changement de grille sans effet sur HP / HC est un changement de tarif (`gridChanged()`). La liste `/api/superchargers` omet les grilles (≈ 2 Ko par station) sauf avec `?pricebooks=1` ; la fiche les lit via `/api/superchargers/:id`.

- `SuperchargerPricing` :
  - `teslaPeak`: number (€/kWh, ex: `0.36`)
  - `teslaOffPeak`: number (€/kWh, ex: `0.30`)
  - `nonTeslaPeak`: number
  - `nonTeslaOffPeak`: number
  - `peakHours`: string (ex: `"16:00 - 20:00"`)
  - `idleFeeStandard`: number (ex: `0.50`)
  - `idleFeeCongested`: number (ex: `1.00`)
  - `lastUpdated`: string (ISO)

- `PriceSnapshot` :
  - `id`: string
  - `superchargerId`: string
  - `date`: string (`YYYY-MM-DD`)
  - `changePercentage`: number

---

## 🛠️ 5. Procédures et Workflows Courants

### Ajouter un nouvel Endpoint API
1. Déclarer la logique métier dans `server/db.ts`.
2. Déclarer la route dans `server/app.ts` (`createApp()`), sous le bloc `// --- API ROUTES ---`. `server.ts` ne fait que démarrer : frontend, écoute réseau, tâches périodiques.
3. Mettre à jour les types partagés dans `src/types.ts` si un nouveau payload est introduit.
4. Mettre à jour le tableau des routes dans `README.md`.
5. Ajouter les cas de test dans `tests/api.test.ts` (base de test `tests/fixtures/superchargers_db.json`).

### Ajouter une nouvelle Vue ou Composant UI
1. Créer le composant dans `src/components/MonNouveauComposant.tsx`.
2. Respecter la charte graphique : fond sombre `bg-slate-950`, bordures `border-slate-800`, accents `red-500` / `red-600`, typographie moderne `font-['Plus_Jakarta_Sans',sans-serif]`.
3. Connecter la vue dans `src/App.tsx` en ajoutant le type d'onglet et le rendu conditionnel.

### Valider les Changements
Avant de conclure toute tâche :
```bash
npm run lint                         # typage TypeScript
npm test                             # Vitest : tarification, synchro des stations, API en mémoire
npm run build && npm run test:e2e    # Playwright : parcours navigateur sur le build de production
```
- Les tests n'utilisent jamais `server/data/` : uniquement `tests/fixtures/superchargers_db.json` (5 stations, dont deux partageant le slug `rennessupercharger`), copiée dans un dossier temporaire.
- Toute correction de bug s'accompagne d'un test qui échoue sans elle.
- La CI (`.github/workflows/ci.yml`) rejoue tout à chaque push, puis construit et démarre l'image Docker en mode add-on.

# Conventions du dépôt

## Les dossiers de plugins portent leur version

`plugins/<prefixe>-<version>` : `plugins/tourdecontrole-1.0.39`,
`plugins/tourdecontrole_agent-1.0.25`.

**À chaque montée de version d'un plugin, renommer son dossier en conséquence**,
dans le même commit que le changement de `version=` dans son `paquet.xml`. Un
`git mv` conserve l'historique des fichiers.

La raison : déposer la nouvelle version à côté de l'ancienne, plutôt que
par-dessus, évite qu'un fichier supprimé entre deux versions survive à une mise
en ligne par FTP et continue d'être chargé. Revenir en arrière se réduit alors à
supprimer le nouveau dossier.

SPIP s'y retrouve seul : il indexe les plugins par préfixe et retient la version
la plus élevée quand deux dossiers déclarent le même (`ecrire/inc/plugin.php`,
`plugin_valide_resume()`).

À ne pas confondre avec le déclenchement des migrations : `maj_plugin()` compare
la version du `paquet.xml` à celle mémorisée en meta, jamais le nom du dossier.

### Une version publiée est figée

Corollaire, et la faute est arrivée : l'authentification HTTP a été livrée dans
un dossier `1.0.27` **déjà publié au dépôt**, sans montée de version. Le dépôt
s'est mis à servir un 1.0.27 dont le contenu différait de celui que les sites
avaient installé — et SVP compare des numéros. Même numéro, aucune mise à jour
proposée : la fonction était inatteignable, et la migration de schéma qui
l'accompagnait ne pouvait pas se jouer.

Rien ne le signale. Le dépôt publie sans broncher, les tests passent, et le parc
affiche une version qui a l'air juste.

**Dès qu'un `outils/generer-depot.php` a tourné sur une version, cette version
est morte** : le moindre changement de code dans son dossier impose un
numéro de plus, fût-ce dans la même session et pour trois lignes. Dans le doute,
regarder les exécutions de `.github/workflows/depot.yml` : ce qui y est passé
est dehors.

**Sur les sites administrés, c'est SVP qui applique la règle** quand il est là :
`inc/dashagent_svp.php` lui délègue la mise à jour, et il range les plugins dans
`plugins/auto/<prefixe>/v<version>`. Un refus de sa part ne se contourne pas —
voir `dashboard_chantier_svp_repli()`.

À défaut de SVP, l'agent déploie l'archive lui-même sans écraser :
`dashagent_dossier_versionne()` et `dashagent_installer_a_cote()`, dans
`inc/dashagent_maj.php`. Comme SPIP tient sa liste de plugins actifs par
dossier, le nouveau lui est déclaré dans la foulée — sans quoi le plugin serait
désactivé par son propre changement de nom.

### Un piège de SPIP 4.4 : autoriser_exception() et les types en `_`

`autoriser_exception('ajouter', '_plugins', '*')` — la formule qu'emploient SVP
comme spip-cli — **n'a aucun effet**. L'exception est rangée sous le type réduit
(`plugins`), mais `autoriser()` la relit en repassant par `autoriser_type()`,
qui le transforme une seconde fois en `plugin` : la clé consultée n'est jamais
celle qui a été écrite. Il faut déclarer les deux orthographes
(`dashagent_svp_autoriser()`). Sans cela, `action/teleporter.php` refuse le
téléchargement avec un laconique « Chargement impossible de la source ».

### Ne pas figer la version dans les références

Tout ce qui doit atteindre un plugin le retrouve **par préfixe**, jamais par un
chemin complet — autrement chaque montée de version casserait une dizaine de
fichiers :

- `tests/bootstrap.php` et `tests/test_structure.php` : fonction
  `chemin_plugin('tourdecontrole')`, qui prend la version la plus élevée ;
- `tests/integration/executer.sh` : `plugins/tourdecontrole-*` au glob ;
- `README.md` et `docs/` : écrire `plugins/tourdecontrole-<version>`.

Le code des plugins, lui, ne doit jamais mentionner son propre nom de dossier.
SPIP fournit `_DIR_PLUGIN_<PREFIXE>` pour cela.

## Un silence n'est pas une réponse

`dashboard_silence()`, dans `inc/dashboard_client.php`, distingue les deux —
c'est elle qui dit ce qu'on a le droit de conclure d'un échec :

- une **réponse** de l'agent (« verrou SVP posé », « opération non autorisée »)
  se respecte, et l'opération s'arrête là ;
- un **silence** — `transport`, ou `reponse_illisible` — ne dit rien de l'issue.
  L'opération a très bien pu aboutir.

Deux causes de silence, toutes deux hors de portée de l'agent : le plugin qui se
remplace lui-même pendant qu'il répond, et le **cache ou répartiteur en frontal**
(Varnish, nginx, Cloudflare) dont la patience est plus courte que la nôtre — son
`first_byte_timeout` vaut soixante secondes par défaut, là où un export SQL en
prend davantage, et il rend un 503 en HTML pendant que PHP travaille encore.
Rencontré en vrai sur l'option CDN d'un hébergement OVH, où ce délai n'est
exposé dans **aucun réglage accessible** : un frontal qu'on administre se règle,
un CDN d'hébergeur se contourne — en pointant `url_agent`, champ distinct de
`url_site`, vers un nom que le CDN ne couvre pas.

Toute opération longue doit donc savoir **aller constater** plutôt que conclure :

- la mise à jour d'un plugin reste sur son étape et redemande des nouvelles
  (`dashboard_chantier_plugin_verifier()`) ;
- la sauvegarde interroge l'inventaire du site et adopte celle qu'elle y trouve
  (`dashboard_sauvegarde_rattraper()`, `dashboard_sauvegarde_retrouvee()`).

La règle d'adoption est stricte, parce qu'annoncer une sauvegarde qu'on n'a pas
serait pire que l'échec : inconnue de nous, non vide, et récente — avec une
tolérance d'horloge, la date venant du site géré et non de nous.

Une sauvegarde adoptée n'a pas d'empreinte : l'inventaire n'en publie pas. Le
rapatriement contrôle alors la taille annoncée, faute de SHA-256.

### Un silence lu comme un refus fait déployer une archive à l'aveugle

La faute la plus coûteuse du dépôt à ce jour, et elle tenait à **une chaîne vide
dans une liste blanche**. Signalée en production : treize sites annoncés en
échec, « Réponse non JSON (HTTP 404) : Fichier dashagent introuvable », et les
agents retrouvés inactifs.

Le chemin, et chaque maillon est anodin :

- un site géré qui se tait pendant qu'un plugin se remplace rend **sa page
  d'erreur**, pas du JSON. L'appel ressort `reponse_illisible`, c'est-à-dire un
  **silence**, et `dashboard_reponse_erreur()` lui donne un `data` **vide** ;
- `dashboard_chantier_etape_plugin()` lisait alors `data['raison']`, donc la
  chaîne vide ;
- `dashboard_chantier_svp_repli('')` rend **vrai** : la chaîne vide y figure
  pour les agents trop anciens pour rendre une raison ;
- la tour concluait donc « SVP n'est pas en mesure de traiter ce plugin » et
  **déployait l'archive elle-même**, sur un site dont elle ne savait rien.

L'étape n'appelait `dashboard_silence()` nulle part. Trois fonctions plus bas,
`dashboard_chantier_plugin_svp_avancer()` la consulte correctement : c'est le
premier passage, et lui seul, qui l'avait oubliée.

Deux dégâts, mesurés sur un SPIP 4.4 réel :

- **l'agent se remplace une seconde fois** dans la foulée, par un chemin
  concurrent de celui que SVP était peut-être en train de jouer ;
- le repli laisse son dossier de sauvegarde **à l'intérieur de
  `auto/<prefixe>/`**, où `svp_actualiser_paquets_locaux()` l'inventorie comme
  un **second paquet local du même préfixe**. Mesuré : deux lignes à
  `001.000.031` pour un seul plugin. `version_compare()` écarte le dossier
  horodaté, donc SPIP retient le bon — mais SVP, lui, raisonne désormais sur un
  inventaire double.

La règle est celle de la première page, appliquée là où elle ne l'était pas :
**le silence se teste avant le repli, jamais après.** Testé après, il n'est
jamais atteint sur une raison vide — qui est précisément ce que rend un appel
illisible.

`dashboard_chantier_prepare_verdict()` porte la décision, et elle est **pure** :
elle tranche sans réseau ni base, donc elle se vérifie. Quatre issues — `file`,
`silence`, `repli`, `reponse` — et la deuxième manquait.

Le silence mène à `prep:<essais>`, et **pas** à `verif:`, qui existait déjà. La
distinction est tout : `verif:` rend la main à `svp:`, c'est-à-dire à une file
déjà constituée. Ici on ne sait pas si elle l'a été, et jouer une file vide
conclurait le chantier **en annonçant un succès sans avoir rien mis à jour**.
`prep:` repart donc de la préparation, ce que le protocole autorise — elle
repart d'une file propre, un reliquat n'étant jamais rejoué.

Ce que cette affaire apprend au-delà du correctif, et c'est le plus cher :
**cinq hypothèses ont été éprouvées et réfutées avant celle-ci** — un dépôt
corrompu, un fichier perdu entre deux versions, un `include` cassé par
l'effacement du dossier, la fenêtre d'opcache, une archive injoignable en cours
de mise à jour. Chacune était plausible à la lecture ; aucune ne tenait à la
mesure. Ce qui a tranché n'est pas une relecture de plus mais **la lecture du
chemin de décision, ligne à ligne, jusqu'à la liste blanche** — et la fenêtre
d'opcache, bien réelle (404 pendant 21 s, mesurée), n'était que le déclencheur,
pas la cause.

Corollaire pour les listes blanches : **une entrée « valeur par défaut » dans
une liste d'autorisation finit par autoriser ce qu'on n'a pas regardé.** La
chaîne vide y était pour un cas précis et légitime ; elle a fini par couvrir
tous les silences. Quand une liste blanche porte une entrée qui signifie
« on ne sait pas », c'est le signe qu'il manque une question en amont.

### Mieux que constater : ne pas s'exposer au silence

Le rattrapage sait dire ce qui s'est passé ; il ne sait pas l'empêcher. Depuis
l'agent 1.0.21, la sauvegarde **se découpe** : l'agent exporte pendant
`_DASHAGENT_SAUVEGARDE_BUDGET` — vingt secondes, choisies sur la patience du
frontal et non sur ce que PHP tient — puis rend la main, et la tour rappelle la
même opération tant que `termine` est faux. Le contrat est celui des chantiers
et des actions de parc.

Ce qui tient le fil d'une tranche à l'autre est un état à côté du `.partiel` :
table en cours, rang atteint, et **taille du fichier au dernier point de
contrôle**. Cette dernière est tout : un processus tué en plein milieu d'une
tranche laisse des octets que l'état ne mentionne pas, et
`dashagent_sauvegarde_recaler()` les tronque avant de reprendre. Sans elle, la
reprise écrirait à la suite d'un membre gzip inachevé, ou rejouerait des lignes
déjà exportées — une archive plausible, que rien ensuite ne signalerait comme
fausse.

Le découpage renverse la règle du silence sur un point, et sur un seul : ici
**un silence se retente**, parce que la reprise est idempotente. Rien de tel
dans l'export d'un seul tenant, où retenter voudrait dire tout refaire.
`dashboard_sauvegarde_suite()` porte cette décision, et se vérifie donc sans
réseau.

Deux compatibilités, dans les deux sens, et c'est là qu'est le piège : un agent
d'avant la 1.0.21 ignore `decoupee` et **ne dit rien de `termine`**. Son silence
sur cette clef vaut « c'est fini » — le prendre pour un « pas fini » ferait
boucler la tour sur un export déjà publié. Réciproquement, une tour ancienne
n'envoie pas `decoupee`, et l'agent lui doit alors l'export d'un seul tenant.

**Présente ne veut pas dire valide.** Empreinte et taille attestent le transfert,
jamais le contenu : un export interrompu sur le site géré voyage parfaitement.
Trois protections, à trois endroits :

- l'agent écrit sous `.partiel` et **renomme au succès** — le renommage étant
  atomique, le nom définitif ne désigne jamais un fichier incomplet ;
- chaque dump se termine par `_DASHAGENT_SAUVEGARDE_FIN`. Le pied de page du gzip
  prouve qu'aucun octet n'a été perdu ; il ne dit rien de ce que le script avait
  encore à écrire quand il a été tué entre deux tables ;
- `dashboard_sauvegarde_verifier()` relit l'archive au rapatriement, membre par
  membre : chacun doit se terminer proprement — zlib vérifie lui-même son CRC32
  et sa taille décompressée —, et le fichier doit s'achever sur une frontière de
  membre. C'est ce que fait `gzip -t`.

**Un gzip n'a pas forcément un seul membre** (RFC 1952), et une sauvegarde
découpée en a un par tranche. Le contrôle d'avant ne lisait que les huit derniers
octets, c'est-à-dire le pied du *dernier* membre, et les comparait au flux tout
entier : il aurait déclaré tronquée toute archive découpée. Le parcours passe par
`inflate_add()`, dont `inflate_get_read_len()` donne la frontière exacte de
chaque membre — la seule façon de savoir où l'un finit sans deviner.

Ses deux verdicts ne se confondent pas : `ok` à faux **prouve** que le fichier
est abîmé, `complet` à faux dit seulement que la marque n'a pas été vue. Les
sauvegardes d'avant l'agent 1.0.16 n'en portent pas, et les refuser reviendrait
à jeter des sauvegardes valides.

Corollaire à ne pas oublier en écrivant un outil de restauration :
**`gzdecode()` ne rend que le premier membre**, sans erreur ni avertissement.
Sur une sauvegarde découpée il rendrait une poignée de tables au lieu de la base
entière, et le script de restauration n'aurait rien à signaler. `gunzip`, `zcat`
et `gzip -t` les lisent tous ; en PHP, il faut la boucle `inflate_add()` /
`inflate_get_read_len()`. `tests/integration/scenario.mjs` en porte une, sur
les deux relectures qu'il fait de l'archive.

## Les versions de SPIP s'annoncent, elles ne se raclent pas

Tout ce que la tour savait des versions de SPIP venait du **listing HTML** de
`files.spip.net/spip/archives/`, relevé à l'expression régulière. Or ce
répertoire est un dépôt d'archives, pas un canal d'annonce : sa réponse n'est ni
garantie ni datée, et le jour où elle est tombée — un 500, en vrai, sur un parc
en production — la tour a répondu « personne en retard » pour tout le monde, sans
une ligne de journal. Deux publications de SPIP ont passé inaperçues ainsi, et
c'est un site géré qui a prévenu son webmestre par courriel avant elle.

Le canal existait depuis toujours, et c'est celui que **le core interroge
lui-même** : `_VERSIONS_SERVEUR` dans `ecrire/genie/mise_a_jour.php`, soit
`https://www.spip.net/spip_loader.api`. La question n'était donc pas « ce
tracker ou la méthode générique de SPIP » : c'est la même adresse.

**Trois formats cohabitent derrière trois adresses, et ils ne disent pas la même
chose.** `/3` donne une fiche par version — adresse absolue de l'archive,
SHA-256, PHP supportés, mémoire et espace attendus, correctifs incrémentaux —,
l'adresse nue rend le format 2, plus pauvre mais qui liste **des branches que le
format 3 ignore** (une 4.2, mesurée le jour où ceci est écrit). Lire le seul
format 3 rendrait la tour aveugle sur les branches anciennes, celles dont on veut
justement surveiller la fin de vie. D'où deux lectures et une fusion où le 3 fait
autorité, entier, sur ce qu'il liste — panacher les champs de deux fiches
donnerait une fiche que personne n'a publiée.

`recuperer_url()` et non `recuperer_url_cache()`, contrairement au core : le cache
du core est un fichier daté, rafraîchi même sur un 304, et c'est exactement le
mécanisme qui a verrouillé les catalogues SVP d'un parc entier. Notre cache est
une meta, et **forcer le relit sans le jeter** : forcer veut dire « ne te contente
pas de ce que tu as », pas « oublie ce que tu sais ». Un contrôle unitaire a
trouvé la faute inverse, où une relecture demandée à la main et tombée sur une
source muette effaçait tout ce que la tour savait.

### L'état du core a quatre valeurs, et deux manquaient

`core_maj` valait « oui » ou « non », et le parc déduisait « à jour » de
« l'effectif moins les retards ». Deux situations étaient donc comptées pour
saines :

- **bloqué** : la version existe, mais le PHP de l'hébergement ne la supporte
  pas. C'est la leçon du catalogue des plugins transposée au core — *« disponible »
  est une propriété par site* —, et dire « à jour » serait faux tandis qu'armer un
  bouton promettrait une archive qui s'installe et casse le site. Le correctif est
  chez l'hébergeur ;
- **inconnu** : l'annuaire n'a rien répondu de lisible. C'est la règle du silence,
  jamais appliquée à cette source, et c'est le défaut d'origine.

Les deux se comptent désormais sur `core_etat`, et sur lui seul : mélanger
`core_maj` et `core_etat` dans le décompte ferait compter deux fois les sites
qu'une migration n'a pas encore reclassés. `core_maj` garde son sens exact — « y
a-t-il quelque chose à lancer » —, ce qui arme les boutons et les files du parc
sans toucher à leur logique.

Le **saut de branche** est signalé, jamais proposé.

Et une **version candidate n'est pas une version**. Le core en tient déjà compte
pour les sauts de branche (`info_maj_versions()`, `is_numeric($rev2)`) ; on reprend
son critère et on l'étend à la branche installée, parce que remplacer le noyau de
tout un parc par une `4.5.0-rc1` n'est pas une décision qui se prend depuis un
tableau de bord. Les instables restent dans l'annuaire — c'est le verdict qui
trie, pas la lecture —, et un webmestre qui en veut une la nomme dans les versions
imposées. Trouvé en sondant le lecteur avec une charge fabriquée, pas en le
relisant : le code était juste sur les deux charges réelles, qui n'en contiennent
aucune.

### L'empreinte était vérifiée, et personne n'en fournissait

`dashagent_core_maj()` refuse depuis le premier jour une archive dont le SHA-256
ne répond pas à celui qu'on lui annonce. Mais `dashboard_operation_core_maj()` le
lisait dans `$options['sha256']`, que **personne ne remplissait jamais** : le
contrôle était écrit et n'avait jamais servi une fois. Le format 3 le publie ; la
tour le transmet ; rien à changer côté agent.

C'est une faute qui ne se voit pas : le code existe, il est juste, ses tests
passent — ils lui passent une empreinte. Ce qui manquait était un appelant.
Quand un contrôle a un paramètre que rien ne renseigne, c'est le paramètre qu'il
faut suivre, pas le contrôle.

### Ce que le site sait de lui-même est gratuit

Le génie `mise_a_jour` du core écrit son verdict dans les metas du site géré
(`info_maj_spip`, `derniere_maj_notifiee`). L'agent les remonte dans son
inventaire : aucun appel réseau de plus, et c'est la seule source qui parle
encore quand la tour n'a pas de sortie. Elle ne prime jamais, parce que **ce génie
ne passe que toutes les 72 heures** (`ecrire/inc/genie.php`).

`info_maj_spip` contient du **HTML** — un lien vers spip.net. L'agent n'en fait
jamais voyager le balisage : il en extrait le numéro, et rien d'autre. Ce qui
vient d'un site géré est inerte, y compris quand c'est le core du site qui l'a
écrit.

## Le préfixe d'un plugin n'est pas le préfixe de ses fonctions

Les deux plugins ont changé de préfixe en 1.0.19 et 1.0.15 — `dashboard` était
déjà pris par un autre plugin SPIP, et SVP indexe par préfixe **tous dépôts
confondus** : il aurait fini par proposer l'un pour l'autre.

Ce que SPIP dérive du préfixe, et qu'il faut donc renommer avec lui :

- les fichiers `<prefixe>_fonctions.php`, `<prefixe>_options.php`,
  `<prefixe>_administrations.php`, que SPIP charge tout seul pour les plugins
  actifs ;
- les fonctions `<prefixe>_upgrade()` et `<prefixe>_vider_tables()` ;
- **les fonctions de pipeline** : `<prefixe>_autoriser()`,
  `<prefixe>_declarer_tables_*()`, `<prefixe>_taches_generales_cron()`. Le
  `inclure=` du `paquet.xml` dit dans quel fichier chercher, jamais comment la
  fonction s'appelle ;
- la meta de version de schéma `<prefixe>_base_version` — d'où
  `dashboard_reprendre_schema()`, sans quoi SPIP croit le plugin neuf et rejoue
  toutes ses migrations sur une base déjà à jour ;
- le module de langue du manifeste `lang/paquet-<prefixe>_XX.php`, et ses clefs
  `<prefixe>_nom`, `<prefixe>_slogan`, `<prefixe>_description` ;
- **la page de configuration `configurer_<prefixe>`**. SPIP n'affiche le bouton
  « Configurer » de sa page *Gestion des plugins* qu'à cette condition :
  `plugin_bouton_config()` compose l'exec depuis `strtolower($infos['prefix'])`,
  et `prive/squelettes/inclure/cfg.html` ne rend le lien que si
  `tester_url_ecrire` le trouve. Nos pages s'appelaient `configurer_dashboard`
  et `configurer_dashagent` : le bouton n'a jamais pu apparaître, et rien ne le
  disait. L'autorisation suit le même nom — `autoriser('configurer',
  '_tourdecontrole')` —, sous les trois orthographes que la chaîne de résolution
  essaie.

Ce que SPIP ne dérive de rien, et qui a donc gardé son nom : **les fonctions
internes et les filtres de squelette** (`dashboard_*`, `dashagent_*`), **les noms
de tables** (`spip_dashboard_sites`), **les chemins de configuration**
(`lire_config('dashboard/…')`) et **les modules de langue ordinaires**
(`<:dashboard:clef:>`, qui tiennent au nom du fichier). Les renommer aurait
touché deux cents fonctions et les tables — donc les données des sites déjà
installés — pour un gain nul.

`tests/test_structure.php` porte cette distinction dans son tableau
`$familles` : préfixe du plugin d'un côté, famille de fonctions de l'autre. Sans
lui, il cherchait `|tourdecontrole_…` dans les squelettes, n'en trouvait aucun,
et **passait au vert en ayant cessé de vérifier trente-six filtres**. Un test qui
perd son sujet ne le dit pas : quand un renommage fait tomber le nombre de
vérifications, c'est là qu'il faut regarder.

Un underscore dans un préfixe ne pose aucun problème — `porte_plume`, livré avec
SPIP, en porte un.

## Une liste de tables écrite à la main ne suit pas

`dashboard_tables_presentes()` portait sa propre liste, arrêtée à **quatre
tables quand le plugin en déclare sept** : `chantiers`, `waf_jours` et `push`
n'y avaient jamais été ajoutées. Une base amputée de l'une des trois passait
donc pour saine.

Le pire est dans l'enchaînement. `dashboard_tables_absentes()`, elle, nommait
correctement la table manquante — mais son message ne s'affiche que dans la
branche rendue quand `dashboard_tables_presentes()` répond faux. Le diagnostic
juste existait, et restait inatteignable. Les pages s'affichaient normalement,
et l'absence ne se manifestait que par une « erreur mysql 1146 » au fond de
`maj.log`, sans rien pour la relier à une installation incomplète.

Mesuré des deux côtés, table escamotée par un `ALTER TABLE … RENAME` :
l'ancien garde-fou rend `true`, le nouveau rend `false` et nomme
`spip_dashboard_push`.

La règle : **la liste est celle que le plugin déclare**, par
`<prefixe>_descriptions_tables()`, jamais une liste écrite dans la fonction qui
la consulte. Une liste à la main ne se met pas à jour quand une table s'ajoute,
et rien ne le signale — c'est la même faute que le test qui perd son sujet.
L'agent portait la sienne, juste par chance puisqu'il n'a que deux tables ;
elle est dérivée elle aussi.

`tests/test_structure.php` refuse désormais tout nom de table écrit en dur dans
un `*_tables_presentes()`, et exige qu'il lise les déclarations.

## Une colonne absente ne doit pas emporter l'inventaire entier

Régression de la tour 1.0.46, celle qui ajoute une colonne et monte le schéma.
Sur une tour dont la migration n'avait pas joué, la synchronisation s'est mise à
échouer **en silence** : `sql_updateq()` rend `false` sur une colonne inconnue,
SPIP range l'erreur au fond de son journal, et la fonction appelante annonçait
un succès — sans avoir écrit **un seul champ**.

Ce que le webmestre a vu, et qui ne désigne rien :

- un site en erreur avec le message de la semaine passée, alors que l'agent
  venait de répondre en 226 ms — et l'a journalisé de son côté ;
- la version de l'agent fausse sur la fiche, juste dans la liste des plugins,
  parce que celle-là s'écrit dans une **autre table**, qui n'avait pas le
  problème ;
- un plugin annoncé en retard alors que tout était à jour, le décompte étant
  resté figé ;
- une date de dernière synchronisation qui ne bougeait plus.

Quatre symptômes incohérents pour une cause unique. Mesuré des deux côtés sur un
SPIP réel, colonne retirée : avant, pas un champ ne bouge et la tour dit « OK » ;
après, tout est écrit sauf la colonne absente.

Trois décisions, et la première est la seule qui tienne :

- **on écrit ce que la base sait recevoir**, et on dit haut ce qu'on a laissé de
  côté. C'est le choix déjà fait pour l'inventaire des caches — *une valeur
  approximative vaut mieux qu'une synchronisation perdue* —, à la condition qui
  va avec : que l'approximation se voie. Le journal nomme les colonnes ignorées,
  et le parc porte un bandeau qui nomme la migration à jouer ;
- **un `false` de `sql_updateq()` n'est plus un succès.** Annoncer une
  synchronisation enregistrée quand elle ne l'est pas, c'est afficher l'état
  d'avant en se croyant à jour ;
- **la liste des colonnes attendues se dérive des déclarations**
  (`tourdecontrole_descriptions_tables()`), jamais écrite dans la fonction qui la
  consulte. C'est mot pour mot la règle déjà payée sur les tables, et la colonne
  suivante la vérifiera.

La comparaison aplanit la casse : les déclarations s'écrivent en minuscules, mais
rien n'oblige un serveur à rendre la casse qu'on lui a donnée, et accuser une
colonne présente ferait pire que se taire.

**Ce que ça apprend sur le harnais**, et c'est le vrai angle mort : le parcours
d'intégration installe la base **à neuf**, donc toutes les colonnes y sont
toujours. Aucune montée de schéma n'y est jouée à partir d'un état antérieur.
Une migration qui ne passe pas, ou qui passe à moitié, ne peut donc pas y être
vue — et c'est le troisième défaut de production que cet écart laisse filer.

### Un site neuf ne joue aucune migration

C'est l'angle mort signalé plus haut — *le parcours installe la base à neuf* —
et voici comment il a été fermé.

SPIP ne joue, à l'installation, que l'étape `create` : « installation : on ne
fait que l'operation create », `ecrire/base/upgrade.php`. Les **dix-sept
branches de migration** des deux plugins — treize pour la tour, quatre pour
l'agent — n'étaient donc jamais exécutées. Or en production aucun site n'est
neuf : chaque mise à jour emprunte exactement le chemin que le harnais ne
prenait jamais.

Le parcours installe désormais d'abord une version antérieure, puis pose celle
du jour et déclenche la montée.

**Le choix de la version de départ ne se fait pas sur le numéro.** Le premier
plan disait « N-1 → N » ; la mesure l'a démenti aussitôt : 1.0.48 et 1.0.49
déclarent le même `schema=`, et la montée n'aurait joué aucune branche. Un
contrôle qui perd son sujet ne le dit jamais. La recherche porte donc sur le
`schema=` du `paquet.xml`, en remontant l'historique git jusqu'à la dernière
version qui en déclare un autre — `tourdecontrole-1.0.45`, schéma 1.0.13, ce
qui fait jouer la branche 1.0.14, celle-là même de l'incident de la 1.0.46.

Quand il n'existe aucune version à schéma plus ancien — le cas de l'agent,
dont le schéma n'a pas bougé depuis le renommage de préfixe —, le contrôle
**le dit** plutôt que de passer au vert sans sujet.

**Ce qui se vérifie n'est pas la réponse, c'est la base.** « La mise à jour a
réussi » est exactement ce que disait la 1.0.46 pendant qu'elle n'écrivait
aucun champ. Cinq affirmations : la base part bien d'un schéma antérieur, elle
arrive au schéma cible, le schéma a **réellement** bougé, toutes les tables
déclarées sont là, aucune colonne déclarée ne manque. Les deux dernières se
dérivent des déclarations, jamais d'une liste écrite dans le test.

Éprouvé par mutation, et le résultat vaut d'être lu en entier : la branche
`1.0.14` vidée, **le schéma avance quand même** — 1.0.13 → 1.0.14 en meta, donc
SPIP croit la migration faite — et c'est le contrôle de la base qui tombe, en
nommant `spip_dashboard_sites.plugins_crash`. Les deux familles de contrôles ne
font donc pas doublon : *vérifier qu'une migration a tourné ne dit rien de ce
qu'elle a fait*.

Trois défauts trouvés en l'écrivant, aucun deviné, et tous par la trace :

- **`git archive` porte déjà le chemin `plugins/<dossier>`**, et le dépouiller
  d'un niveau faisait atterrir l'ancienne version à la racine du site. Le
  schéma de départ ressortait vide, ce que la ligne affichée a montré du
  premier coup ;
- **`plugin_installes_meta()` installe le dossier que la *meta* nomme**, pas ce
  que porte le disque. Tant qu'elle désignait encore l'ancien, c'est l'ancienne
  version qui se réinstallait — schéma inchangé après la montée, sans la
  moindre erreur. La déclaration du nouveau dossier précède donc l'installation,
  et en deux requêtes, les caches de chargement n'étant relus qu'au passage
  suivant. C'est le contrôle écrit à l'envers qui l'a attrapé : « le schéma a
  réellement bougé » est tombé, là où un contrôle « la mise à jour a répondu
  OK » serait passé au vert ;
- **une fonction introuvable n'est pas une table manquante.** La sonde
  n'incluait que `inc/dashboard_client.php`, où vit
  `dashboard_colonnes_absentes()`, alors que `dashboard_tables_presentes()` vit
  dans le fichier de fonctions du plugin. Elle imprimait donc « non » là où il
  fallait lire « je n'ai pas pu poser la question », et il a fallu lister les
  neuf tables à la main pour s'en rendre compte. C'est la règle déjà écrite
  pour le frontal — *ce qu'on ne reconnaît pas ne se nomme pas* —, et elle vaut
  aussi pour nos propres sondes.

Enfin, le ménage retire les anciens dossiers et **déclare les nouveaux dans le
même geste** : les retirer sans déclarer laisserait la meta désigner un dossier
disparu, c'est-à-dire la panne que ce dépôt a déjà payée deux fois.

**Une mutation s'éprouve hors de l'arbre de travail.** Saboter une branche de
migration dans le dépôt lui-même, c'est un instant où un `git push` malheureux
livre au parc la régression qu'on cherchait à prévenir. Le clone sous bac à
sable garde l'historique, donc la découverte de version, et ne risque rien.

**La passe est profonde, et sa profondeur se mesure.** On ne part pas de la
dernière version à schéma différent mais de **la plus ancienne qu'on sache
installer** : une montée depuis le schéma le plus bas joue toutes les branches
intermédiaires, la plus récente comprise. La passe profonde subsume donc la
passe courte, et l'installation de SPIP — le vrai coût du parcours — n'a lieu
qu'une fois. Mesuré : `tourdecontrole-1.0.23`, schéma 1.0.6, **huit branches
traversées** au lieu d'une.

La marche se fait par candidats, du plus ancien au plus récent : une version de
septembre peut très bien ne plus s'installer sur un SPIP 4.4, et on ne le sait
qu'une fois SPIP en place. Le critère de réussite n'est pas « le plugin est
actif » — il peut l'être sans que ses tables aient été créées — mais **la meta
de version de schéma, écrite par l'installation elle-même**.

Un décompte de branches accompagne le tout, lu dans les déclarations et jamais
écrit à la main, avec un contrôle qui exige qu'il y en ait **plus d'une**. Sans
lui, le jour où la marche retomberait sur l'avant-dernier schéma, la passe
redeviendrait courte sans que rien ne le dise.

**Neuf branches restent hors d'atteinte, et aucun travail sur le harnais n'y
changera rien** : le tout premier commit du dépôt déclare déjà `schema="1.0.6"`
pour la tour et `1.0.5` pour l'agent. Le code qui créait les schémas antérieurs
n'a jamais existé ici. On ne prétend pas les couvrir.

**Ce que deux mutations, mises côte à côte, apprennent sur la sensibilité du
harnais** — et c'est plus instructif que l'une ou l'autre prise seule :

| Branche vidée | Détectée ? | Pourquoi |
|---|---|---|
| la dernière (`1.0.14`) | **oui**, colonne nommée | rien après elle pour réparer |
| une du milieu (`1.0.10`) | non, 538 / 538 des deux côtés | la suivante rattrape |

Ce n'est pas une faiblesse du harnais mais **une propriété du plugin** : toutes
ses branches appellent `tourdecontrole_creer_tables()`, donc elles sont
idempotentes et une branche sautée est réparée par la suivante. Le harnais
attrape **un état final faux**, pas une branche intermédiaire manquante — et
c'est exactement ce qui compte, puisque c'est l'état final qui atteint les
sites. La régression de la 1.0.46 était de ce type.

Corollaire à garder en tête en ajoutant une migration : **le jour où une branche
fera autre chose qu'un `creer_tables`** — une correction de données, une
suppression de colonne —, elle cessera d'être rattrapable, et son absence
deviendra détectable. C'est aussi le jour où l'ordre des branches comptera
vraiment.

## La tour a son propre avis, et le confronte

Tout ce que la tour savait des versions **disponibles** venait du catalogue SVP
de chaque site géré : autant de caches distants qu'elle a de sites, et la source
directe du verrou 304 et du parc qui annonce « à jour » ce qui ne l'est pas.

Elle est elle-même un site SPIP muni de SVP. Elle tient donc son catalogue —
lecture locale de `spip_paquets`, aucun client HTTP à écrire, SVP gérant les
branches — et **confronte** les deux avis (`inc/dashboard_catalogue.php`). Le
rafraîchissement distant reste : c'est SVP sur le site géré qui installe.

Ce que ça rapporte n'est pas du réseau, les sites relisant toujours leurs
catalogues, mais de la justesse.

**SVP stocke ses versions normalisées.** `spip_paquets.version` vaut
`001.000.039` pour la version 1.0.39, un remplissage à gauche qui sert au tri
SQL. Lire cette colonne telle quelle affiche `001.000.039` au webmestre, et fait
reposer toute comparaison sur la tolérance numérique de `version_compare()`, qui
traite `001` et `1` comme égaux. Ça marche, **par chance et non par
construction**. Rien dans le code ne dit que cette colonne n'est pas ce qu'elle
paraît, et les contrôles unitaires passaient tous : ils comparaient des versions
écrites à la main, sous la forme qu'on croyait bonne. Seul le rendu l'a montré.
D'où `dashboard_catalogue_denormaliser()`, et le suffixe qui ne doit pas perdre
son zéro.

**« Disponible » est une propriété par site, pas par plugin.** Saisies 6.3.6
peut exister sans qu'un site en SPIP 4.1 puisse l'installer. Prendre le numéro
le plus élevé sans filtrer sur la branche annoncerait une mise à jour que le
site refusera — le travers même qu'on corrige. C'est le contrôle qui compte le
plus, et il s'éprouve par mutation : retirer le filtrage fait tomber deux
vérifications.

**Deux provenances, jamais confondues.** Quand la tour a un avis il l'emporte,
seul choix qui rende le total juste sur un site au catalogue mort. Sinon on
garde celui du site avec un badge qui le dit : répondre « je ne sais pas » quand
le site, lui, sait, serait une perte sèche. Le total du parc mentionne la part
qu'il doit aux sites, un chiffre agrégé sans sa source laissant croire à une
source unique.

**Le catalogue de la tour se force** comme ceux des sites gérés, en effaçant la
copie locale avant d'appeler SVP. Sans cela elle hérite du verrou 304, et un
catalogue de tour périmé fait mentir **tout le parc d'un coup**.

**L'appariement des dépôts se fait sur le répertoire, pas sur l'adresse
déclarée** : SVP en dérive des variantes, et deux sites mémorisent deux
`xml_paquets` différents pour le même dépôt. Comparer les adresses telles
quelles déclarerait inconnus des dépôts parfaitement connus.

Enfin, un rappel que ce chantier a fait payer : **un filtre laissé dans un
`inc/` n'existe pas**. SPIP ne charge que `<prefixe>_fonctions.php`, qui doit
donc inclure le fichier — sans quoi la page tombe sur « Filtre non défini ».

## Une lecture de meta figée sur un ancien préfixe ne casse rien de visible

`dashagent_version_plugin()` cherchait `$infos['DASHAGENT']` dans la liste des
plugins actifs, que SPIP range sous le **préfixe courant**. Après le renommage,
elle rendait sa valeur par défaut — « 0 » — et le parc a affiché « Version de
l'agent : 0 » pendant des semaines sans que rien n'échoue par ailleurs.

C'est le propre de cette faute : elle ne lève aucune erreur, elle rend un
défaut. Les renommages de préfixe doivent donc être relus **aussi** du côté des
lectures de `$GLOBALS['meta']['plugin']`, que la liste des fichiers dérivés du
préfixe ne couvre pas.

`tests/test_structure.php` refuse maintenant toute lecture indexée sur un
préfixe abandonné, et vérifie que l'agent cherche bien le sien.

## Les opérations longues ont un budget, pas seulement un plafond

La mesure des caches parcourait jusqu'à vingt mille fichiers par répertoire, un
`stat()` par fichier. Le plafond en nombre ne protège pas du temps : sur un
disque partagé, ce parcours dépassait à lui seul les trente secondes que la tour
de contrôle accorde à une synchronisation, et l'inventaire entier était perdu
pour un chiffre accessoire.

`_DASHAGENT_CACHES_BUDGET` borne désormais l'inventaire **entier**, pas chaque
répertoire — cinq cibles à trois secondes chacune auraient reproduit le
problème. Ce qui n'a pas été parcouru ressort `partiel`, et l'inventaire est
rendu quand même : une valeur approximative vaut mieux qu'une synchronisation
perdue.

## Le dépôt SVP se fabrique, il ne s'écrit pas à la main

`outils/generer-depot.php` produit le catalogue et les archives que publie
`.github/workflows/depot.yml` sur GitHub Pages. Trois règles que SVP impose et
qu'aucun message d'erreur n'explique — `tests/test_depot.php` les vérifie :

- **Le catalogue n'a pas de racine unique** : `<depot>` et `<archives>` sont deux
  blocs frères. SVP le lit à l'expression régulière (`svp_phraser_depot()`),
  jamais avec un analyseur XML. Passer par `DOMDocument` produirait une racine
  englobante et un dépôt inajoutable.
- **`<type>http</type>` désigne le téléporteur**, et lui seul fait télécharger
  l'archive à `url_archives` + `/` + `<file>` — d'où une `url_archives` **sans**
  barre oblique finale.
- **Le zip a une racine unique, du nom du préfixe** : le téléporteur la retire au
  déballage et range le reste dans `plugins/auto/<prefixe>/v<version>`.

Et un piège qui ne se voit qu'à l'usage : avant de demander le catalogue, SVP
sonde `plugins.thin.spip-<branche>.xml` puis `plugins.thin.xml`
(`svp_depoter_distant_copie_xml_paquets()`). **Un hébergement qui répond 200 à un
fichier absent** — le serveur intégré de PHP sert `index.html` — fait lire cette
page en guise de catalogue, pour un laconique « le fichier XML n'est pas
conforme ». GitHub Pages répond bien 404 ; on publie tout de même
`plugins.thin.xml`.

La règle du dossier versionné se vérifie là où elle compte : le générateur
**refuse de publier** un dossier dont le nom ne s'accorde pas avec la version de
son `paquet.xml`.

La publication suit un geste, jamais un commit : un tag, ou le workflow lancé à
la main. Le nom du tag n'est qu'une étiquette — le dépôt publie tous les plugins
présents, chacun à la version de son dossier.

## L'habillage est celui du privé, pas le nôtre

Le thème de l'espace privé habille déjà tout ce dont ces squelettes ont besoin.
Redéfinir par-dessus produit surtout des accidents : un fond blanc posé sans
redéfinir la couleur du texte, que le thème met en blanc, donnait des libellés
invisibles sur les boutons de pagination.

- **Boutons** : `class="btn"`, `btn btn_secondaire`, `btn btn_danger`. Jamais de
  classe maison.
- **Actions** : `#BOUTON_ACTION{libelle,url,classes[,confirmation]}`, qui rend un
  formulaire POST. Une action qui change l'état d'un site ne se déclenche pas en
  suivant un lien. Les vrais liens de navigation restent des `<a class="btn …">`.
- **Pagination** : `{pagination N}` sur la boucle, puis
  `[<nav class="pagination" role="navigation">(#PAGINATION{page_precedent_suivant})</nav>]`
  — page précédente, les numéros de page, page suivante.
  L'argument de `#PAGINATION{X}` est **d'abord un type**, accessoirement un nom
  de modèle : `filtre_pagination_dist()` pose `type_pagination = X`, puis prend
  `modeles/pagination_X.html` s'il existe et le modèle par défaut sinon. Or
  `pagination.html` teste lui-même `type_pagination == page_precedent_suivant`
  pour ajouter précédent et suivant à ses numéros. SPIP 4.4 ne livre que trois
  modèles — `pagination`, `pagination_precedent_suivant`, `pagination_prive` —
  et `page_precedent_suivant` n'en est pas un : c'est voulu.
- **Listes paginées côté JavaScript** (le contenu des tables d'un site géré ne
  vient d'aucune boucle) : reprendre le balisage à l'identique —
  `nav.pagination` > `ul.pagination-items.pagination_page_precedent_suivant` >
  `li.pagination-item.prev|next[.disabled]`, `li.pagination-item[.on.active]`
  pour les numéros, `li.pagination-item.tbc.disabled` pour les points de
  suspension > `a.pagination-item-label` (ou un `span` quand l'item est figé).
  Sans total connu, s'en tenir à précédent/suivant : on ne peut pas numéroter
  ce qu'on n'a pas compté.
- **Champs de formulaire hors formulaire** : les envelopper dans
  `div.formulaire_spip > div.editer > label + champ`, sinon un `select` reste
  celui du navigateur.
- **Retour à l'encadré** : chaque bloc porte une ancre (`id="plugins"`), et
  l'URL de retour des actions la désigne — sinon la page recharge en haut et le
  compte rendu reste hors de vue.
- **Critère facultatif** : seul `{champ ?}` l'est, et il lit le contexte. Écrire
  `{champ = #GET{x} ?}` ne rend rien facultatif — le `?` est pris pour un
  caractère de la valeur, et la boucle cherche `champ = 'non?'`. Pour filtrer
  depuis une variable, dire ce qu'on **écarte** : `{champ != #GET{x}}`, où un
  `x` vide ne retient rien et laisse donc tout passer. Une liste n'est pas une
  échappatoire : `#SET{x,non,oui}` est coupé sur sa virgule et `x` vaut `non`.
- **Un libellé qui porte un décompte** se calcule avec `#SET` avant l'appel, et
  par `#VAL{clef}|_T{#ARRAY{nb,#BALISE}}` — une chaîne de langue à arguments
  écrite directement dans un `#SET` rend une chaîne vide. Et il y faut une
  balise **simple** : `#ARRAY{nb,#GET{x}}` ajoute un niveau d'accolades que
  l'analyse ne suit plus, pour un « Argument manquant dans la balise SET » qui
  emporte la page entière. Quand le nombre vient d'une fonction et non d'un
  champ de boucle, faire la chaîne de langue en PHP
  (`dashboard_agent_maj_libelle()`).

## `#VAL|filtre` passe une chaîne vide, pas « rien »

SPIP compile `#VAL|mon_filtre` en `mon_filtre('')`. Une valeur par défaut
déclarée dans la signature **ne joue donc pas** — l'argument est bel et bien
passé — et la chaîne vide atterrit dans le premier paramètre.

`dashboard_waf_serie_parc($jours = 90)` en est mort à petit feu : le `''` valait
zéro, la fenêtre se réduisait au jour même, et la tendance du parc traçait deux
courbes vides. L'encadré était là, son JSON aussi, et seules les courbes
manquaient — rien, sur la page, ne le disait. Le parcours d'intégration ne
vérifiait pour ce graphique-là que sa *présence*, là où celui de la fiche d'un
site relisait déjà les pixels du canvas : le défaut a vécu dans cet écart.

La convention, que le reste du code suivait déjà : **un filtre appelé
`#VAL|nom` ne prend pas de paramètre, ou en prend un nommé `$rien`.** Ce nom est
le seul moyen de dire « je sais que SPIP me passe une chaîne vide, et je n'en
fais rien ». `tests/test_structure.php` refuse tout autre premier paramètre.

Et, ceinture et bretelles, une fenêtre de jours se normalise au lieu de se
supposer : `dashboard_waf_fenetre()` ramène zéro, le vide et le négatif à la
fenêtre par défaut.

## Une bascule a trois états, `dashboard_config()` n'en voit que deux

`dashboard_config()` traite la chaîne vide comme une absence et rend le défaut.
C'est juste pour un délai — un délai vide n'est pas un délai de zéro — et faux
pour tout ce qui peut être **vidé exprès** : une case décochée vaut la chaîne
vide, et se relirait donc cochée. Le réglage devient impossible à éteindre.

Deux fois le même piège, à deux endroits :

- l'adresse de SPIP Check, vidable pour n'offrir aucun dépôt
  (`dashboard_url_check_source()`) ;
- la synchronisation de fond (`dashboard_sync_auto()`), où s'ajoutait un défaut
  qui divergeait selon le lecteur : le génie lisait « on », le formulaire lisait
  vide. La case s'affichait décochée sur une install neuve où la tâche tournait
  bel et bien, et **le premier enregistrement l'éteignait** sans que personne
  l'ait demandé.

La règle : pour un réglage qui peut être vidé, passer par `lire_config(…, null)`
et distinguer les trois états — jamais réglé, réglé, vidé. Et n'avoir qu'un seul
lecteur, que le formulaire et le génie appellent tous les deux : deux défauts
écrits à deux endroits finissent toujours par diverger.

## Le fil d'Ariane d'un objet sans rubrique

Sans squelette à nous, SPIP retombe sur
`prive/echafaudage/hierarchie/objet.sans_rubrique.html`, qui fabrique le lien de
remontée **depuis le nom de la table** : `?exec=dashboard_sites`. Cette page
n'existe pas — le parc a la sienne, `?exec=dashboard` — et l'intitulé venait de
`texte_objets`, « Sites gérés », qui ne désigne rien d'atteignable.

Le fond est choisi par `prive/squelettes/hierarchie/<type-page>`, et `type-page`
vaut le nom de l'exec. D'où `prive/squelettes/hierarchie/dashboard_site.html`,
qui rend la remontée vers le parc et le titre du site — `#INFO_TITRE`, qui
échappe, parce que ce titre vient d'un site géré.

## Un critère facultatif qui lit le contexte filtre ce qu'on ne lui a pas demandé

La page du journal du parc a cinq filtres, et **aucun** n'emploie la forme
simple `{statut ?}`. Ce n'est pas de l'uniformité : cette forme lit **le
contexte**, où `statut`, `operation` ou `id_auteur` peuvent déjà valoir
quelque chose qu'aucun lien n'a posé. La page filtrerait alors sur une valeur
venue d'ailleurs, et rien ne le dirait — la liste serait simplement plus
courte.

Tous passent donc par `?IN` et un tableau calculé en PHP, qui ne dépend que de
ce qu'on lui donne. Trois choses à savoir, aucune visible :

- **le `?` d'un critère se place avant l'opérateur**, jamais après : écrit
  après, il est pris pour un caractère de la valeur — le même piège que
  `{champ = #GET{x} ?}`, déjà consigné plus haut ;
- **et ce `?` ne teste pas la valeur qu'on lui passe.** Il teste la variable
  d'environnement portant le nom **du champ**. Le squelette compilé le dit
  sans ambiguïté :

      ($Pile[0]['id_dashboard_site'] ?? null) ? sql_in(…, $in) : ''

  Avec une URL en `sites[]`, la condition cherchait `id_dashboard_site`, ne le
  trouvait pas, et **retirait le filtre** : la page rendait le parc entier.
  Trois filtres sur cinq étaient morts ainsi, et un seul contrôle l'a vu. D'où
  la règle : **le paramètre d'URL porte le nom de la colonne**, ou le critère
  se passe du `?` et pose une valeur toujours vraie — c'est le choix fait pour
  la période, dont la condition testerait `date`, que l'URL ne porte pas ;
- **`?IN` exige un vrai tableau.** `critere_IN_cas()` pousse une valeur non
  tableau telle quelle dans la liste : la chaîne « 3,7 » y devient un seul
  identifiant valant littéralement « 3,7 », et la boucle ne rend rien. Sans
  erreur, sans message, sur une page par ailleurs normale ;
- **un tableau vide retire la condition**, ce qui fait de « aucun filtre » un
  cas particulier du filtre plutôt qu'une branche à part.

Et ce qui vient de l'URL **désigne, il n'autorise pas** — la même règle que
les cases à cocher du parc. `dashboard_journal_sites()` passe chaque
identifiant par `autoriser()`, sans quoi une adresse forgée donnerait à lire
le journal d'un site qu'on n'a pas le droit de voir.

Un filtre qui ne filtre rien ne se voit pas : la page s'affiche, la liste
aussi. Pire, un contrôle « ce filtre rend des lignes » **passe au vert sur un
filtre mort** — il rend toutes les lignes. La seule direction qui discrimine
est l'inverse : **une valeur impossible doit rendre zéro ligne**. Le parcours
d'intégration l'éprouve pour chacun des cinq filtres, et c'est ce contrôle-là
qui a mis au jour les trois filtres morts.

Corollaire, et il vaut au-delà d'ici : quand on écrit un contrôle sur un
filtre, écrire d'abord celui qui échouerait si le filtre n'existait pas.

## `?>` dans un commentaire PHP ferme la balise PHP

Y compris dans un commentaire `//`. Tout ce qui suit sort du code, et
l'accolade de la fonction n'est jamais refermée — pour un « Unclosed '{' »
signalé quatre-vingts lignes plus bas, sur une fonction sans rapport.

Arrivé en voulant *expliquer* la forme conditionnelle d'un critère. C'est le
même travers que le commentaire de squelette qui contenait la syntaxe qu'il
déconseillait : **ici, on nomme les syntaxes, on ne les écrit pas.** `php -l`
l'attrape, mais son message ne désigne pas le coupable.

## Ce qui vient d'un site géré est inerte, toujours

L'échappement de SPIP n'est pas une protection contre l'injection de balisage :
`interdire_scripts()` laisse passer `<svg onload>` et `<details ontoggle>`. Or un
site géré peut être compromis, et son inventaire s'affiche dans l'espace privé de
la tour de contrôle, qui détient les secrets de tout le parc.

- **à l'entrée** : tout ce qu'un agent répond passe par `dashboard_inerte()`
  avant d'atteindre la base — `dashboard_synchroniser()`,
  `dashboard_enregistrer_plugins()`, `dashboard_journaliser()`,
  `dashboard_chantier_ecrire()` et `dashboard_enregistrer_waf_serie()`, qui ne
  laisse passer qu'une date et des entiers. Un nouveau champ venu de l'agent se
  range derrière l'un de ces cinq points, pas à côté ;
- **à l'affichage** : un champ SQL rendu tel quel (`#VERSION_SPIP`, `#PREFIXE`…)
  porte `|entites_html`. `|textebrut` et `|couper{N}` suffisent aussi — ils
  retirent les balises ; `|typo` ne suffit qu'à moitié (il ôte les attributs,
  garde la balise).

Le `phpinfo()` d'un site est la seule exception, parce que c'est du HTML par
nature : il va dans une `<iframe sandbox>`, et nulle part ailleurs. Le reste de
l'onglet *Serveur* se construit par `textContent` — aucun `innerHTML` ne reçoit
autre chose que `''`.

`tests/test_protocole.php` vérifie le filtre, `tests/integration/scenario.mjs`
le rendu, charge utile à l'appui.

## Six pièges du compilateur, tous rencontrés

1. **Une balise à accolades dans un argument composite** (`op/#ID/#GET{x}`)
   désorganise l'analyse : les balises voisines arrivent littéralement dans la
   sortie. Calculer l'argument à part avec `#SET`.

   Variante rencontrée depuis, et qui ne pardonne pas : `#INFO_TITRE{dashboard_site,#ENV{id_dashboard_site}}`
   — un argument **littéral** suivi d'une balise à accolades. SPIP perd le nom
   de la balise en chemin (« Argument manquant dans la balise INFO_ ») et la
   page entière tombe. L'échafaudage du core écrit
   `#INFO_TITRE{#ENV{objet},#ENV{id_objet}}`, dont les deux arguments sont des
   balises, et passe. Le remède est le même : passer par une boucle, ou calculer
   à part. Aucun contrôle statique ne le voit — `#BOUTON_ACTION{libellé,#URL_ACTION_AUTEUR{…},btn}`
   a la même forme et fonctionne —, c'est le parcours d'intégration qui l'a
   attrapé, sur trois pages d'un coup.
2. **Un filtre à accolades dans l'argument d'un autre filtre**
   (`|lien_ou_expose{…,#GET{x}|=={non},…}`) est relu comme la suite de la chaîne
   de filtres : SPIP cherche alors un filtre nommé `non,btn btn_secondaire`.
   Même remède.
3. **SPIP compile les balises jusque dans les commentaires** — les commentaires
   JavaScript compris. Un `#PAGINATION` écrit dans un `/* … */` pour
   l'explication produit une erreur de compilation que rien, sur la page, ne
   rattache au commentaire fautif.
4. **Deux balises dans un même bloc optionnel** : la dernière en est le sujet,
   la première n'est plus interprétée et ses parenthèses ressortent telles
   quelles. `[<a href="(#URL_SITE)">(#URL_SITE|couper{48})</a>]` produisait
   `href="(https://exemple.org/)"` — une adresse relative, du point de vue du
   navigateur, qui ramenait sur l'espace privé du parc. Donner ses crochets à
   chaque balise, ou calculer à part avec `#SET`.

5. **Ce qui suit `</BOUCLE_x>` n'est pas la fin du squelette** : jusqu'au
   `<//B_x>`, c'est la branche que SPIP rend **quand la boucle n'a rien
   trouvé**. Les deux `<script src>` de Chart.js y avaient atterri, en bas de
   fichier, à l'endroit qui semblait naturel — et les graphiques ne se
   traçaient que sur un parc dont les tables sont absentes, c'est-à-dire
   jamais. Rien sur la page ne le dit : le bloc est là, son JSON aussi, seul le
   tracé manque.

6. **Le contenu d'un bloc optionnel ne supporte aucun crochet littéral.** Un
   crochet **ouvrant** casse le bloc : SPIP perd le nom de la balise et rend
   le bloc entier en clair — commentaires de squelette compris, en pleine
   page, sous le titre. Un crochet **fermant** le termine trop tôt, et la
   suite passe hors condition. Seuls comptent comme syntaxe les crochets qui
   ouvrent ou ferment un bloc imbriqué.

   La page du journal enveloppait tout son corps dans un tel bloc, alors que
   son formulaire nomme un champ d'après une colonne à valeurs multiples —
   donc avec des crochets. **Pour envelopper une page entière, c'est une
   boucle CONDITION qu'il faut** (`{si #VAL|dashboard_tables_presentes}`), et
   sa branche « sinon » ; les trois autres pages du parc le faisaient déjà,
   seule celle-ci avait innové.

   Rien ne le signale : aucune erreur, une page qui fonctionne, ses filtres
   qui filtrent — et trente lignes de prose technique au-dessus. Le contrôle
   d'intégration cherchait « Argument manquant » et « erreur_squelette » : il
   cherchait une erreur là où il n'y en a pas.

   **Un bloc de remarque est un bloc optionnel**, et la règle vaut donc pour
   lui. Le nom d'un champ de formulaire à valeurs multiples porte une paire de
   crochets ; l'écrire dans une remarque pour l'expliquer a fait rendre trente
   lignes de prose technique en clair, sous le titre de la page, sans lever la
   moindre erreur. On nomme les crochets, on ne les écrit pas — la même règle
   que pour les syntaxes de balise, dont celle-ci est le pendant.

   Ce cas-là, lui, **se vérifie statiquement** : les bornes d'un
   `[(#REM) … ]` écrit sur ses propres lignes sont sûres, là où celles d'un bloc
   optionnel quelconque ne le sont pas. `tests/test_structure.php` le contrôle,
   un squelette à la fois. À ne pas confondre avec les **balises** dans une
   remarque, qui ne posent aucun problème : neuf en vivent dans les squelettes
   du dépôt, sur des pages qui fonctionnent. La règle « SPIP compile les balises
   jusque dans les commentaires » vaut pour les commentaires HTML et JavaScript,
   pas pour les blocs de remarque.

   **Le cas général, lui, ne se vérifie pas statiquement**, et l'essayer coûte
   des faux positifs : un bloc optionnel s'écrit aussi `[texte(#BALISE)texte]`,
   si bien qu'un crochet suivi d'autre chose qu'une parenthèse peut
   parfaitement en ouvrir un — cinq squelettes sains du dépôt se sont fait
   accuser. Ce qui l'attrape est dans `ouvrir()`, côté parcours : **une
   syntaxe d'ouverture de balise qui atteint le navigateur**, sur chacune des
   pages visitées. Aucun faux positif possible, et le contrôle couvre les
   pages à venir sans qu'on y pense.

7. **Les accolades d'un filtre ne supportent pas celles d'une expression
   régulière.** `|match{^[0-9a-f]{16}$}` se lit « filtre `match`, argument
   `^[0-9a-f]{16` », puis « filtre `$` » — d'où un « Filtre $ non défini » qui ne
   désigne rien de ce qu'on cherche, sur une page dont tout le reste fonctionne.

   La règle qui en découle vaut au-delà du cas : **une expression régulière ne se
   met pas dans un squelette, elle se met dans une fonction.** Celle-ci devient
   alors le seul lecteur de sa propre règle, ce qui est de toute façon ce qu'on
   veut — ici `dashboard_lot_jeton_valide()`, appelée par le filtre du squelette et
   par la lecture du lot.

   Le contrôle statique ne vise que le quantificateur, `{n}` ou `{n,m}`, imbriqué
   dans l'argument d'un filtre. Plus large, il accuse sept écritures saines du
   dépôt — `|_T{#ARRAY{…}}`, `|in_any{#GET{…}}`, `|lien_ou_expose{…,#GET{…}}` —
   où les accolades intérieures sont celles d'une balise.

`tests/test_structure.php` vérifie les cinq premiers — le quatrième en refusant
toute valeur d'attribut qui s'ouvre sur une parenthèse littérale, le cinquième
tout `<script src>` rangé dans une branche « sinon ». Il refuse aussi tout
`#ARRAY{…#GET{…}}`, variante du premier. Le sixième appartient au parcours,
pour la raison dite plus haut.

## Une file reçue ne se reconstitue jamais

`dashboard_chantier_etape_plugins()` sert deux opérations : `plugin_maj_tous`,
qui **calcule** sa file depuis l'inventaire, et `plugin_maj_choix`, qui la
**reçoit** — la liste des préfixes cochés sur la page unifiée est posée dans
`reste` à la création du chantier.

Or la fonction constituait sa file dès qu'elle la trouvait vide. Pour une file
reçue, vide veut dire **épuisée**, et la retomber sur l'inventaire
transformerait deux cases cochées en autant de mises à jour que le site a de
plugins en retard. Sur tout un parc, et sans que rien ne le signale : chacune
réussirait.

La distinction ne peut pas se lire dans l'état de la file. Elle tient à
l'opération, seul endroit qui dise d'où la file devait venir — d'où la garde
explicite, et un contrôle unitaire écrit à l'envers : sans elle, l'étape part
chercher en base, ce qui, dans le bac à sable des contrôles, la fait tomber tout
net.

La liste voyage dans `reste` et non dans une colonne à elle, parce qu'**aucune
des étapes qui précèdent `plugins` ne touche cette colonne** — vérifié fonction
par fonction avant de s'y fier, pas supposé. `cible` n'aurait pas convenu : un
`varchar(255)` ne tient pas la liste des plugins d'un site bien fourni.

### Un vocabulaire d'états ne se recopie pas, il se demande

Les statuts terminaux d'un chantier sont **`ok` et `erreur`**, et
`dashboard_chantier_fini()` est seule à le dire. `dashboard_lot_verdict()` avait
recopié cette liste en y écrivant « fini », mot qui n'existe nulle part dans le
moteur. Conséquence : un chantier terminé n'était jamais vu comme tel, l'écran de
suivi ne basculait jamais en résultat, et le lot avait pourtant abouti — message
« terminé » en base, plugin à jour sur le site.

Le pire est que **les contrôles unitaires passaient**. Ils portaient le même mot
faux dans leurs jeux d'essai : j'avais écrit `'statut' => 'fini'` des deux côtés,
et les deux erreurs s'annulaient. C'est la faute des versions normalisées de SVP
à l'identique — un contrôle bâti sur la forme qu'on croit bonne n'éprouve que sa
propre croyance.

D'où deux règles : **s'appuyer sur la fonction du moteur** plutôt que sur une
copie de sa liste, et, quand un état vient d'ailleurs, écrire un contrôle qui
**interroge la source** au lieu de réaffirmer ce qu'on en a compris.

### Le succès se constate sur l'inventaire, pas sur la réponse

`dashboard_lot_verdict()` ne croit pas ce qu'a répondu l'appel : un plugin est à
jour si l'inventaire relu **après** ne le déclare plus en retard. C'est la règle
du silence poussée jusqu'à l'écran — un site qui se tait pendant qu'il se
remplace lui-même est le cas normal, et l'étape ne retient déjà pas ce silence
comme un échec.

Conséquence contre-intuitive, et voulue : un plugin dont le chantier a retenu une
erreur mais qui est passé à la bonne version compte pour un **succès**. C'est ce
que le site montre, et c'est lui qui a raison.

Ce qui a été demandé se mémorise donc au premier passage de l'étape, dans son
compte rendu. Sans cela il n'y aurait plus rien à confronter : `reste` est vide
au terme, et une liste reconstituée depuis les plugins encore en retard ne
mentionnerait jamais ceux qui ont réussi.

## Une case à cocher ne donne aucun droit

Les actions de parc — relire les dépôts, synchroniser ou vider une sélection,
mettre à jour l'agent — se pilotent depuis le navigateur, un site par requête
(`action/dashboard_parc.php`, `javascript/dashboard_parc.js`). D'où une règle
qui tient tout :

**Aucune adresse d'action n'est fabriquée en JavaScript.** Le squelette écrit
une file par opération, chacune ne contenant que les sites que l'utilisateur a
le droit d'opérer, et chaque adresse est signée pour son couple
`operation/id_site`. La case à cocher, elle, ne porte qu'un identifiant : elle
**désigne**, elle n'autorise pas. Un site coché absent de la file est écarté.

Trois écritures doivent donc s'accorder, et rien ne les relie à l'exécution : le
bouton (`data-parc-action="sync"`), la file (`data-parc-file="sync"`) et le
`case 'sync':` de l'action. Qu'une seule manque et le bouton ne fait rien, sans
erreur ni message — `tests/test_structure.php` les confronte.

Et la même règle vaut pour un couple site-plugin. La page unifiée des mises à
jour coche `<id_site>:<PREFIXE>` ; l'action revalide chaque couple contre
l'inventaire (`maj_disponible`, `distribue`) **et** contre
`autoriser('operer')`, et écarte le reste sans bruit. Une adresse forgée ne
donne donc rien, et un inventaire qui a bougé entre l'affichage et le clic le
dit au lieu d'agir sur du périmé.

Ici l'adresse signée ne peut pas porter la sélection : elle autorise
« lancer un lot », et le nombre de sous-ensembles cochables est combinatoire.
C'est donc **le contenu du formulaire** qui désigne, et il est revalidé comme
une case à cocher l'est. Le jeton du lot qui suit obéit à la même règle : il
retrouve l'écran de suivi, et chaque site y repasse par `autoriser()`.

Le contrat de réponse est le même pour les quatre opérations : tant que
`termine` est faux, le pilote rappelle **la même adresse**. C'est ainsi qu'une
opération en plusieurs temps — six dépôts à relire, un chantier de cinq étapes —
tient dans une boucle qui n'en sait rien.

## Porter un outil tiers, sans le piloter

SPIP Check (`git.spip.net/technova69/spip-check`, GPL 3) est un contrôle
d'intégrité autonome, déposé à la racine d'un site et ouvert dans le navigateur.
Le parc sait le déposer, en lire la version et le retirer
(`inc/dashagent_check.php`, encadré `#check` de la fiche d'un site) — et **rien
de plus**.

La raison est dans l'outil : il s'autorise sur une **session** d'administrateur
du site géré, là où l'agent s'authentifie par signature. Contourner cette
autorisation pour le piloter à distance reviendrait à poser une porte dérobée
sur tout le parc. L'agent se borne donc à ce que le FTP faisait à la main.

Trois différences avec le `spip_loader.php`, dont tout le reste est copié :

- **il se retire** (`check_retirer`), parce qu'un mégaoctet de code capable de
  lire tout le disque n'a rien à faire en permanence à la racine web. Et il se
  **supprime**, seule exception au « jamais d'effacement » qui gouverne le reste
  de l'agent : il se retélécharge d'un clic, et un script dont le nom commence
  par un point est exactement ce que SPIP Check signale comme dissimulation —
  lui laisser sa dépouille sous ce nom lui fabriquerait son constat. Le
  `spip_loader.php` a reçu le même bouton, pour les mêmes raisons ;
- **sa version se lit dans la queue du fichier**, pas dans l'en-tête : les
  bibliothèques embarquées occupent tout le début du livrable. On relit
  `_DASHAGENT_CHECK_QUEUE` octets à la fin, pas le mégaoctet entier ;
- **son adresse de téléchargement désigne une branche d'un dépôt tiers**, pas
  une archive officielle versionnée comme celle du core. Chaque dépôt sert donc
  ce qui a été poussé sur cette branche ; c'est un réglage, et un parc de
  production préférera une release ou un miroir interne. Vidée, l'encadré le dit
  et ne propose rien.

Le dépôt publie les deux orthographes, identiques. On prend celle à **souligné**
des deux côtés : elle passe sur les hébergements qui réécrivent les noms à
tiret, et c'est celle de son voisin de palier, `spip_loader.php`.

L'autorisation `op_check` lui est propre : `op_loader` ne l'ouvre pas, et
réciproquement.

Son adresse désignant une branche, le parc peut **épingler une empreinte**
(`sha256_spip_check`) : l'agent refuse alors tout fichier qui n'y répond pas, et
rend celle qu'il a reçue — sans quoi mettre l'épingle à jour après une
publication amont demanderait d'aller télécharger le mégaoctet à la main pour le
hacher. Vide par défaut, parce qu'une épingle posée d'office sur une branche
bloquerait le dépôt au premier commit venu. Le https atteste du transport,
jamais du contenu.

## Franchir la porte n'est pas s'authentifier

Un site géré derrière un `htpasswd` renvoie un **401 avant que PHP ne
s'exécute** : la signature n'est jamais examinée, puisque le code qui la
vérifie n'est jamais atteint. D'où deux colonnes sur la fiche d'un site —
`auth_user` en clair, `auth_pass` chiffré comme le secret partagé — jointes en
en-tête `Authorization: Basic` par `dashboard_auth_http()`.

Les deux ne se confondent pas, et le code le dit : les identifiants **ouvrent
la porte**, la signature **authentifie l'appel**. Un appelant qui connaîtrait le
htpasswd sans le secret franchirait le 401 pour se faire refuser par
`dashagent_verifier_signature()`.

Deux règles qui tiennent à la fuite d'identifiants :

- **en-tête, jamais dans l'adresse.** `https://user:pass@site/` finit dans les
  journaux du serveur, dans les référents et dans les messages d'erreur ;
- **Basic et rien d'autre** (`CURLAUTH_BASIC`). `CURLAUTH_ANY` ferait un premier
  appel à blanc pour découvrir la méthode, et accepterait qu'un serveur réclame
  une authentification qui laisse fuir davantage.

Tout ce qui part vers un agent passe par `dashboard_http_post()` — l'appel signé
et le rapatriement de sauvegarde. Un nouveau chemin vers un site géré se range
derrière elle, pas à côté, sans quoi il ignorera le htpasswd.

## « Relire les dépôts » ne relisait rien

SVP ne télécharge pas le catalogue d'un dépôt. Il appelle
`copie_locale($url, 'modif')`, qui ne va le chercher **que si le serveur le dit
plus récent que la copie locale** — rangée non pas sous `tmp/`, où on la
cherche, mais sous **`IMG/distant/xml/<nom>-<hachage>.xml`**.

Or cette copie voit sa date rafraîchie à chaque vérification, même quand rien
n'est rapatrié. D'où un verrou qui se referme tout seul :

1. une relecture tombe pendant qu'un cache en frontal sert encore l'ancien
   fichier → 304, copie conservée, **date poussée à maintenant** ;
2. la date de la copie dépasse désormais celle du catalogue réellement publié ;
3. toute relecture ultérieure reçoit donc un 304, **pour toujours**.

Rencontré en vrai sur un site du parc : six heures de relectures, une date de
fraîcheur qui avançait à chaque fois, et un catalogue vieux d'une publication
entière. Rien ne le signalait — ni SVP, qui rend `true`, ni le parc, qui
comptait ses mises à jour sur un inventaire faux. Vider `tmp/`, supprimer et
recréer le dépôt, changer son adresse : aucun de ces gestes n'y touche. Le
changement d'adresse encore moins que les autres, puisque SVP n'utilise pas
celle qu'on déclare — il en dérive des variantes (`…thin.spip-<branche>.xml`,
`…thin.xml`, puis l'originale) et prend la première qui répond en HEAD.

**Forcer veut dire forcer** : depuis l'agent 1.0.22, `age_max = 0` efface la
copie locale de chaque variante et vide `sha_paquets` avant d'appeler SVP. Sans
fichier local, `copie_locale()` n'a plus de date à comparer.

Et comme partout ailleurs ici, on va **constater** plutôt que conclure : la
copie ayant été effacée avant l'appel, une copie revenue prouve le
téléchargement, et rien de revenu prouve le contraire — quoi que SVP ait
répondu. `dashagent_svp_relecture_constat()` porte cette règle, sans réseau ni
base, donc vérifiable. `dashboard_depots_constat()` la relit côté tour, et un
agent d'avant la 1.0.22 qui ne rend aucun constat vaut « on ne sait pas », pas
« c'est cassé ».

## Un fichier de langue rend son tableau — et remplit encore la globale

SPIP 4.4 déprécie `$GLOBALS[$GLOBALS['idx_lang']] = [ … ];` au profit d'un
`return [ … ];`. `lire_fichier_langue()` fait `include $fichier`, prend le
retour s'il est un tableau, et ne retombe sur la globale qu'en signalant la
dépréciation — un avertissement par module et par langue, dans les journaux de
chaque site du parc.

**Mais s'en tenir au retour casserait les SPIP d'avant la 4.4**, dont le
chargeur ne regarde que la globale : le module perdrait toutes ses chaînes, et
l'espace privé afficherait ses clefs brutes. Nos paquets se déclarent
`[4.1.0;4.*]`, donc les deux formes cohabitent, départagées par la fonction qui
a apporté la nouvelle :

```php
$lang = [ … ];

if (!function_exists('lire_fichier_langue') && isset($GLOBALS['idx_lang'])) {
	$GLOBALS[$GLOBALS['idx_lang']] = $lang;
}

return $lang;
```

Sur 4.4, la condition est fausse et rien ne traîne — la clef que le chargeur
pose dans `idx_lang` y est temporaire et n'est jamais relue. Sur 4.1 à 4.3, la
globale est remplie comme avant. Les deux chemins sont éprouvés en dur, chacun
dans son propre processus : PHP hisse les déclarations de fonction, si bien
qu'un `function_exists()` testé après coup dans le même script répond déjà vrai
— le premier essai s'y est laissé prendre.

Le garde-fou `if (!defined('_ECRIRE_INC_VERSION')) { return; }` **n'a plus sa
place ici** : un `return;` nu rend `null`, que SPIP refuse. Il journalise alors
« Fichier de langue incorrect » et rend un tableau vide. Les fichiers de langue
du core n'en portent aucun : ils ne font que rendre un tableau.

`tests/test_structure.php` exige les trois : un `return $lang;`, jamais de
`return;` nu, et toute écriture de globale gardée par le `function_exists()`.

Ce que la conversion ne touche pas : le test lit les clefs **au texte**, par une
expression régulière sur `^\t'clef' =>`, jamais par `include`. Le décompte des
références résolues n'a donc pas bougé — c'est la première chose à regarder
après un tel remaniement, un test qui perd son sujet ne le disant jamais.

## Prévenir quelqu'un qui ne regarde pas la page

Le Web Push est le seul chemin vers un navigateur fermé, et le seul vers un
téléphone. `inc/dashboard_push.php` l'écrit en PHP nu — `ext-openssl` et
`hash_hkdf()` suffisent, aucun Composer —, et ce fichier ne parle à personne :
il fabrique des octets. C'est ce qui le rend vérifiable.

**Le contrôle qui prouve quelque chose est le vecteur d'essai de la RFC 8291
§5**, rejoué dans `tests/test_protocole.php` : en-tête, chiffré et étiquette
GCM identiques à la référence, puis l'aller-retour qui relit le texte. Sans
lui, un chiffrement faux produirait des octets tout aussi plausibles que le
bon, et on ne s'en apercevrait que par un navigateur resté muet — six mois
plus tard, sans rien pour le relier à la cause. D'où les paramètres `$sel` et
`$ephemere` de `dashboard_push_chiffrer()`, et l'existence même de
`dashboard_push_dechiffrer()`, qui n'a aucun usage en service : une charge
qu'on ne sait pas relire est une charge qu'on n'a pas vérifiée.

Trois pièges, tous silencieux :

- **OpenSSL rend X et Y sans remplissage.** Une coordonnée dont le premier
  octet est nul revient sur trente et un octets, et concaténer sans compléter
  décale tout le point. Une fois sur deux cent cinquante-six — donc jamais en
  développement, et un jour en production. D'où `dashboard_push_point()`, et
  jamais de concaténation à la main ;
- **une signature ECDSA sort en DER**, avec deux entiers de longueur variable
  qui gagnent un octet nul de tête quand leur bit de poids fort est armé. JOSE
  en veut deux de trente-deux octets, collés. Passer le DER tel quel produit
  une signature que rien ne rejette ici et que **tous** les services de
  distribution refusent, avec un « invalid JWT » qui ne dit pas lequel des deux
  bouts est en cause. Le test en fait deux cents et **vérifie que plusieurs
  longueurs de DER ont été rencontrées** — sans cela il passerait au vert sans
  avoir rien éprouvé ;
- **l'ordre des deux clefs publiques** dans `'WebPush: info'` : l'abonné
  d'abord, l'émetteur ensuite. Les intervertir donne une clef parfaitement
  valide que le navigateur n'a aucun moyen de retrouver, et le message est
  rejeté sans que rien, côté émetteur, n'ait l'air d'avoir échoué.

La règle du silence s'applique mot pour mot au verdict d'un envoi
(`dashboard_push_verdict()`, pure et donc vérifiable) : **404 et 410 sont des
réponses** — l'abonnement est mort, on le supprime, le navigateur en
refabriquera un ; **500 et l'absence de réponse sont des silences** — on
compte, on ne conclut pas. Supprimer un abonnement sur un silence reviendrait
à débrancher le webmestre parce que le réseau a hoqueté.

### Un service worker s'enregistre par une adresse, pas par un fichier

Le chemin d'un plugin porte son numéro de version. Enregistrer le service
worker par ce chemin fabriquerait **un enregistrement de plus à chaque mise à
jour**, les précédents restant actifs avec leurs abonnements — des
notifications en double, puis en triple. D'où `spip.php?action=dashboard_sw`,
adresse qui ne bouge pas.

Cette action **n'est pas signée**, et ne doit pas l'être : le navigateur
revient chercher ce fichier tout seul pour savoir s'il a changé, longtemps
après la visite qui l'a enregistré, et une adresse signée aurait expiré. Ce
qu'elle sert est du code public, le même pour tous.

Sa portée est **l'espace privé**, pas la racine : un seul service worker peut
tenir une portée donnée, et prendre `/` priverait un autre plugin de la
sienne. Le nôtre n'a de toute façon aucun gestionnaire `fetch` — il ne sert
qu'à recevoir.

La paire VAPID se fabrique au premier besoin et **ne se regénère jamais** :
les abonnements pris par les navigateurs sont liés à la clef publique qui leur
a été présentée. En changer les invaliderait tous d'un coup, sans que personne
ne s'en aperçoive avant la première alerte non reçue.

## Une alerte qui se répète est une alerte qu'on n'ouvre plus

`inc/dashboard_alertes.php` n'écrit **que s'il y a du nouveau**. Un
récapitulatif quotidien identique à celui de la veille cesse d'être lu au bout
d'une semaine, et le jour où il porte enfin quelque chose, personne ne
l'ouvre.

L'empreinte porte sur ce qui est en retard **site par site**, jamais sur des
compteurs globaux : deux sites qui échangent leurs rôles laisseraient un total
inchangé, et le silence serait alors un mensonge. Elle exclut le *détail* des
pannes — « timeout après 30 s » puis « connexion refusée » décrivent la même
panne, et la feraient repartir chaque jour — mais retient leur *genre*.

Deux conséquences qu'on oublie en écrivant ce genre de chose :

- **l'empreinte ne se mémorise qu'après un envoi réussi.** L'enregistrer
  quand rien n'est parti ferait taire l'alerte pour de bon : la nouveauté
  aurait été consommée sans être dite, et il faudrait qu'un *autre* changement
  survienne pour que le canal se réveille ;
- **une levée d'alerte est aussi une nouvelle.** Sans elle, on resterait sur
  la dernière mauvaise nouvelle sans jamais savoir qu'elle est périmée. Un
  parc neuf fait exception : son empreinte connue est vide alors que celle
  d'un parc sain ne l'est pas, et la première alerte serait « tout va bien »,
  ce qui ne se demande pas.

Tout est **éteint par défaut**, liste de destinataires comprise : une tour de
contrôle qui se met à écrire à quelqu'un dès son installation est une tour
qu'on désinstalle. La bascule a les trois états habituels.

Ce qui vient d'un site géré reste inerte **hors du HTML aussi** :
`dashboard_alerte_nom()` neutralise les caractères de contrôle d'un titre de
site. Dans un message en texte brut, ce sont les retours à la ligne qui
mordent — ils fabriqueraient de fausses lignes dans la liste et, dans un sujet
de courriel, un en-tête supplémentaire.

Enfin, les clefs de langue des pannes sont écrites **en toutes lettres** dans
un tableau, jamais composées par concaténation : une clef fabriquée échappe au
contrôle qui vérifie que toute référence de langue existe, et la faute de
frappe se lirait dans l'alerte elle-même.

## Faire travailler SPIP sans visiteurs

SPIP n'a pas d'horloge à lui : sa file de travaux est relancée à la fin de
chaque visite. Une tour de contrôle que personne ne visite ne synchronise
jamais son parc — et c'est précisément le site dont on attend qu'il travaille
tout seul.

`spip.php?action=cron` répond à cela partout où l'on a un vrai cron Unix. Sur
un mutualisé, il n'y en a pas, et le frontal coupe la requête avant qu'une
synchronisation de dix sites ait fini — le même frontal que partout ailleurs
ici. D'où `outils/cron.php`, qui amorce SPIP **en ligne de commande** et
appelle `cron()` directement.

Il vit dans l'espace web, puisque c'est la seule chose qu'une tâche planifiée
d'hébergeur sait exécuter, et **refuse donc tout autre SAPI que la ligne de
commande**.

Trois défauts trouvés en l'éprouvant sur un SPIP 4.4 réel, aucun deviné :

- **la boucle s'emballait** : soixante-huit mille tours en vingt-cinq
  secondes. Quand il reste des travaux qu'un passage n'a pas épuisés, SPIP
  écrit « dès que possible » dans son fichier d'échéance
  (`queue_update_next_job_time(0)`), et la boucle le relisait sans fin. Le
  temps ne borne pas un tour qui coûte une milliseconde : il faut **deux
  bornes**, une de durée et une de nombre de tours ;
- **l'heure de la file était gelée.** Elle compare les dates des travaux à
  `$_SERVER['REQUEST_TIME']`, que rien ne met à jour hors du web. Posée une
  fois à l'amorçage, elle faisait conclure, après trois minutes de
  synchronisation, qu'il restait six secondes à attendre — six secondes
  passées depuis longtemps — et le reste du parc était remis à la fois
  d'après ;
- **un génie tiers qui explose emportait les nôtres.** Celui de SVP lève une
  `ValueError` sur un catalogue injoignable. On l'attrape et on continue, ce
  qui est sans danger : SPIP réinsère un travail au statut « en cours » *avant*
  de l'exécuter et ne le repasse à « planifié » qu'une fois fini, si bien qu'un
  travail mort en route n'est pas repris au tour suivant et que la boucle ne
  peut pas s'y enfermer. Sortie en code 1, pour que l'hébergeur le fasse
  remonter dans son rapport.

`_DIRECT_CRON_FORCE` se pose **sous garde** : SPIP la définit lui-même quand
la file déborde.

### La file de travaux ment dans un processus qui dure

Deux statiques, et la même cause que l'heure figée : SPIP suppose un processus
par requête.

`queue_update_next_job_time()` garde la date du prochain travail dans un
`static $next` qu'elle ne recalcule que s'il est nul, puis la réécrit dans son
fichier d'échéance. Dans une boucle en ligne de commande, elle gèle à sa
première valeur, qui devient une date passée : la file se déclare « en retard »
indéfiniment. Observé en vrai — cinquante tours en sept secondes, sans un seul
travail échu.

Et le remède naïf — lire l'échéance en base pour soi — **ne suffit pas** :
`queue_schedule()` consulte la même statique pour un test d'entrée, et sort
sans rien faire quand elle annonce un travail futur. Il faut donc lire la
vérité en base **et la redire à SPIP** par
`queue_sleep_time_to_next_job($horodatage)`, dont l'argument non booléen écrit
la statique. Sans cette injection, le script tournait en rond pendant que le
génie qu'il croyait lancer n'était jamais appelé.

Comment on l'a su, plutôt que deviné : le génie replanifie son propre travail à
+120 s quand il a tourné. Relire la date en base après le passage dit donc, sans
ambiguïté, s'il a été exécuté.

### Un hébergeur qui ne descend pas sous l'heure

Une seule tâche en souffre, `dashboard_chantiers`, déclarée à deux minutes —
le filet qui reprend une mise à jour abandonnée pendant que le site géré est à
mi-chemin. Les trois autres sont à six ou vingt-quatre heures.

Mais le retard horaire n'était pas le pire : **le script sortait de sa boucle**
dès que la file annonçait n'avoir plus rien d'échu, et la tâche replanifiée à
deux minutes rendait l'attente positive. Le budget `--duree` n'était jamais
consommé — soixante secondes de chantier par heure, puis cinquante-neuf
minutes de sommeil.

La bonne réponse n'est pas de forcer, c'est **d'attendre** : si l'échéance tient
dans le budget restant, le script dort jusqu'à elle au lieu de sortir. Avec
cinq minutes de budget et une tâche à deux minutes, un déclenchement horaire
donne trois passages au lieu d'un — et sans aucun argument, ce qui compte chez
un hébergeur dont la tâche planifiée n'accepte qu'un chemin de fichier. Les
options se posent alors dans un `<script>.conf` voisin.

`--taches` reste, pour marteler une tâche précise : `cron($taches)` la met en
file **dès que possible** (`inc_genie_dist()`).

Deux choses apprises en l'éprouvant :

- **un nom sans `genie/<nom>.php` tue le passage.** La file appelle
  `charger_fonction($nom, 'genie', false)`, dont le troisième argument à faux
  veut dire « meurs si tu ne trouves pas » : SPIP rend sa page d'erreur HTML
  sur la sortie standard, que l'hébergeur poste par courriel, et aucune tâche
  suivante ne passe. Le script vérifie donc d'abord avec le même appel en mode
  tolérant, et ignore un nom inconnu en le disant ;
- **une tâche forcée qui n'a rien à faire rend la main tout de suite**, et
  consommerait les tours prévus dans la seconde. Une pause d'une seconde entre
  deux tours forcés rend au budget de temps son sens — et elle ne s'applique
  qu'aux tours forcés, un tour immédiat sans forçage signifiant qu'il reste du
  travail échu.

La mesure, sur un SPIP réel, est ce qui tranche : vingt tours forcés, vingt
passages du génie ; sans l'option, deux tours et aucun passage.

### Une tâche de fond prend la place d'une page

`?exec=dashboard` a rendu une 500 après une longue attente, sur une tour en
production, un matin — et s'est remise à fonctionner seule avant qu'on ait
touché à quoi que ce soit. Un défaut de code ne guérit pas tout seul : c'est
une contention, pas une faute de calcul.

La sonde `outils/diagnostic-parc.php` a chronométré la page : **tous ses
calculs à 0,00 s, 6 Mo au plus haut sur 512 autorisés**, 767 paquets au
catalogue, douze sites. Rien, dans ce que la page fait, ne prend les 165
secondes que l'hébergeur accorde. Mesure prise après le rétablissement, donc :
elle dit que la page est saine, elle ne dit rien de l'incident. **Un état sain
mesuré après coup n'innocente rien** — c'est la règle du silence appliquée à
une mesure.

Ce qui reste est ce qui tourne *à côté* de la page :

- `queue_affichage_cron()` déclenche `spip.php?action=cron` à la fin de chaque
  page de l'espace privé dès que la file est échue — une fois par socket
  pendant la génération, une fois par XHR dans le navigateur ;
- cet appel pose `_DIRECT_CRON_FORCE` et **exécute donc les génies dans un
  processus web** ;
- SPIP borne le nombre de travaux lancés par passage
  (`_JQ_MAX_JOBS_TIME_TO_EXECUTE`), **jamais la durée d'un travail une fois
  parti**.

Or `genie_dashboard_sync_dist()` interrogeait jusqu'à dix sites en HTTP
d'affilée, chacun avec trente secondes de patience : plusieurs minutes dans un
seul travail. Sur un hébergement qui compte ses processus PHP, ouvrir le
tableau de bord déclenchait la synchronisation qui empêchait de le rouvrir.

D'où un **budget de temps** (`dashboard_sync_budget()`, trente secondes par
défaut) en plus du lot, et un retour **négatif** quand il est épuisé : SPIP
replanifie alors le travail aussitôt, en baissant sa priorité d'un cran. C'est
la leçon déjà écrite pour l'inventaire des caches et pour la sauvegarde
découpée, transposée à la file de travaux — *un plafond en nombre ne protège
pas du temps*.

Trois choses qu'on n'invente pas en relisant :

- **le budget se regarde avant chaque site, jamais avant le premier.** Un
  budget plus court qu'une synchronisation ferait se replanifier la tâche sans
  fin sans que le parc avance d'un pas. Dépasser le budget de la durée d'un
  site est le prix à payer ; entamer un site sans budget ne l'est pas ;
- **l'amont se rafraîchit par cycle, pas par passe.** Les trois
  rafraîchissements forcés du début — annuaire des versions, index d'archives,
  catalogue SVP de la tour — allaient de soi tant qu'une passe couvrait tout le
  parc. Une passe budgétée se replanifie aussitôt : les refaire coûterait trois
  appels réseau par tranche de sites, pour un amont qui n'a pas bougé
  (`dashboard_sync_amont_due()`, pure) ;
- **la durée et le SAPI vont au journal**, pas seulement le décompte. Le jour
  où une page dépassera de nouveau ce que l'hébergeur accorde, c'est cette
  ligne qui dira si une synchronisation occupait un processus web au même
  moment. Un décompte seul ne l'aurait jamais dit — et c'est précisément ce qui
  a manqué le matin de l'incident.

Et un rappel que ce chantier a fait payer une seconde fois : **un contrôle
unitaire affirme ce qu'on croit du code tant qu'on ne l'a pas mesuré.** Le
premier jet attendait le défaut pour un budget réglé à zéro ; `dashboard_config()`
ne traite comme une absence que la **chaîne vide**, jamais un zéro, qui est une
valeur. Les deux formes sont désormais éprouvées séparément.

Le budget borne les dégâts ; il ne supprime pas le déclenchement. Un cron
système en ligne de commande **ne remplace pas** le cron des pages, il s'y
ajoute — et entre deux passages horaires, la file est échue presque tout le
temps. Deux constantes l'éteignent sans toucher à l'exécution de la file :
`_HTML_BG_CRON_FORCE` (pas d'ouverture de socket pendant la génération) et
`_HTML_BG_CRON_INHIB` (pas de XHR dans le navigateur). À poser dans le
`config/mes_options.php` du site, **jamais dans le plugin** : sans cron réel,
elles arrêteraient la tour sans rien dire.

Et **`_DEBUG_BLOCK_QUEUE` n'est pas ce levier**, malgré son nom : elle coupe
`queue_schedule()`, donc `inc_genie_dist()`, donc `cron()` — le cron en ligne de
commande s'arrêterait avec le reste. Trouvé en lisant la fonction plutôt qu'en
se fiant au nom, à une ligne de la recommander.

Mesuré des deux côtés sur un SPIP 4.4 réel : sans les constantes,
`queue_affichage_cron()` rend 272 octets ; avec elles, zéro — et `outils/cron.php`
continue de faire passer ses génies. Reste un chemin qu'elles ne couvrent pas,
et qui ne concerne que le site public : SPIP pose `_DIRECT_CRON_FORCE` pour un
robot, et `ecrire/public.php` appelle `cron()` en fin de requête. C'est le budget
qui protège ce cas-là.

Ce chemin-là, la tour en production se l'ouvrait à toutes les visites : son
`mes_options.php` posait `_DIRECT_CRON_FORCE` — le remède documenté par SPIP pour
un site derrière `htpasswd` **sans** tâche planifiée, où le déclenchement par les
pages se fait refuser par le 401. Une fois `outils/cron.php` en place, ce « faute
de mieux » devient une charge : chaque requête publique exécute la file dans son
propre processus. Mesuré, un travail échu en attente : **3,39 s** de visite et la
date du génie qui bouge, contre **0,19 s** et rien sans la constante. La retirer
ne casse rien — `outils/cron.php` la pose lui-même sous garde.

Et la limite, pour ne pas lui attribuer plus qu'elle ne fait : **l'espace privé
n'appelle jamais `cron()` en fin de requête**. Il n'existe que deux appels de
`cron(` dans une installation complète, plugins compris — `ecrire/public.php` et
`action_cron()`. Une page privée qui traîne ne s'explique donc pas par cette
constante, mais par le processus séparé que `queue_affichage_cron()` lance.

## `strip_tags()` garde ce que les balises contenaient

Un site du parc passé derrière Cloudflare a rendu ceci à la synchronisation :

    Réponse non JSON (HTTP 403) : Just a moment...*{box-sizing:border-box;
    margin:0;padding:0}html{line-height:1.15;-webkit-text-size-adjust:100%…

Deux cents caractères de CSS, et pas un mot de ce qui s'était passé. La cause
n'est pas Cloudflare : `strip_tags()` retire les **balises** et garde leur
contenu, si bien que le texte d'un `<style>` survit entier — et une page de défi
commence justement par sa feuille de style. Le filtre était appliqué, il avait
l'air de faire son travail, et il recopiait une feuille de style dans l'espace
privé.

`dashboard_extrait_html()` retire d'abord `<script>`, `<style>`, `<noscript>` et
`<template>` **avec leur contenu**, en deux passes : la paire complète, puis
l'ouverture restée seule — qu'une réponse tronquée laisse derrière elle, et que
la première règle ne peut pas voir.

Et les entités **ne sont pas décodées**. Remettre un `&lt;` en `<` après avoir
retiré les balises reviendrait à en refabriquer : ce qui vient d'un site géré
reste inerte, y compris dans un message d'erreur.

La coupe se fait sur un caractère et non sur un octet, par `preg` en mode `u`,
qui n'exige pas mbstring — avec repli sur une coupe à l'octet quand la charge
n'est pas de l'UTF-8 valide, puisque `preg` ne rend alors rien.

### Nommer le frontal, plutôt que citer sa page

Une réponse en HTML n'innocente pas seulement l'agent : elle dit souvent **qui**
a parlé, et le remède diffère selon la réponse. Un défi de navigateur se règle
dans la console du frontal ; un délai dépassé se règle en découpant l'opération.
`dashboard_frontal_nomme()` reconnaît trois cas — défi Cloudflare, blocage par
règle de sécurité, frontal impatient sur 502/503/504 — et rend une phrase à la
place de l'extrait.

Deux précautions qui tiennent tout :

- **les marqueurs se cherchent dans la réponse entière**, jamais dans
  l'extrait. Ce qui identifie un défi (`cdn-cgi/challenge-platform`) arrive bien
  après les deux cents premiers caractères : chercher dans l'extrait ne
  reconnaîtrait jamais rien ;
- **ce qu'on ne reconnaît pas ne se nomme pas.** Un diagnostic inventé coûte
  plus cher qu'un extrait brut, et la fonction rend la chaîne vide plutôt que de
  baptiser une page inconnue.

Le verdict de silence, lui, ne bouge pas : `reponse_illisible` reste un silence
quelle que soit la page reçue. Nommer le frontal dit d'où vient la panne, pas ce
qu'il est advenu de l'opération.

Le contournement documenté pour ces sites — pointer `url_agent` vers un nom que
le frontal ne couvre pas — ne dégrade pas la sécurité du parc, et c'est ce qui
le rend acceptable : **le frontal n'authentifie rien de ce protocole**. La
signature le fait, et elle seule.

### Se faire reconnaître d'un frontal n'est pas s'authentifier auprès de lui

Une règle visée sur l'adresse IP de la tour tient mal, et pour une raison qu'on
ne voit pas en l'écrivant : **l'adresse sortante d'un hébergement mutualisé
n'est pas celle de son nom de domaine**, et elle change sans préavis. En
production, une règle posée sur la mauvaise des deux n'a rien changé — et le
message d'erreur, identique, ne pouvait pas le dire.

D'où `dashboard_frontal_entete()` : un en-tête que la tour est seule à envoyer,
que le webmestre reconnaît dans une règle de son frontal. Il ne dépend d'aucune
adresse, et la même valeur sert pour toutes les zones.

**Ce qu'un en-tête ne peut pas contourner, et il a fallu le mesurer pour le
savoir** : chez Cloudflare, le mot « règle » recouvre deux objets qui ne
s'exécutent pas au même moment. Une **règle WAF personnalisée** (*Custom rule*),
même d'action *Skip*, passe **après** le Bot Fight Mode : visée sur un en-tête
comme sur une adresse, elle ne le contourne pas. Une **règle d'accès IP** (*IP
Access Rule*, `mode: whitelist`, rangée ailleurs dans l'interface et posable par
l'API) passe **avant** lui, et elle seule le contourne — c'est elle qui a réglé
le cas en production, le webmestre l'ayant trouvée après que j'aie écrit ici
qu'aucune règle n'y parvenait.

L'en-tête garde donc son emploi — les défis gérés, les règles WAF du webmestre,
un frontal qu'on administre soi-même — et **pas celui-là**. Ce qui s'en déduit
vaut au-delà de Cloudflare : *« une règle le laisse passer »* n'est pas une
propriété du frontal, c'est une propriété de **l'endroit où la règle s'exécute
dans sa chaîne**, et deux objets portant le même nom dans la même interface n'y
sont pas au même rang.

C'est **exactement** le statut des identifiants `htpasswd` : ils **ouvrent la
porte**, la signature **authentifie l'appel**. Le code doit le dire, parce que
rien dans la forme ne l'indique — un en-tête secret ressemble à s'y méprendre à
une authentification, et quelqu'un finirait par s'y fier.

**La clef d'un site l'emporte sur celle de la tour**, et c'est ce qui rend le
réglage tenable. Une valeur unique part vers *tous* les sites gérés : un site
compromis l'apprend, et pourrait s'en servir pour franchir le frontal d'un autre
— où la signature l'arrêtera, mais le frontal aura été franchi. Une clef propre
ne voyage que vers son site. Celle de la tour reste le défaut parce qu'elle vaut
pour le cas courant, une seule règle à écrire pour dix zones.

Le **nom** de l'en-tête reste commun : c'est la valeur qui distingue, et un nom
par site obligerait à autant de règles différentes sans rien protéger de plus.

Elle voyage protégée par le seul https, et se stocke chiffrée comme le mot de
passe `htpasswd` voisin. Un site dont le frontal doit rester la seule barrière
prend de toute façon un `url_agent` non proxifié.

**Le refus qui compte est celui du retour à la ligne.** Une valeur qui en porte
un **injecte des en-têtes** dans toutes les requêtes sortantes de la tour. La
valeur vient d'un webmestre, mais un collage malheureux suffit, et le prix de
l'erreur est que la tour parle à tout le parc avec des en-têtes qu'elle n'a pas
voulus. Le nom suit le jeton de la RFC 7230, pour la même raison : un
deux-points y fabriquerait un second en-tête tout autant.

Et **un seul lecteur de la règle** : le formulaire de configuration refuse en
appelant `dashboard_frontal_entete_ligne()`, celle-là même qui compose l'envoi.
Une seconde expression régulière écrite dans la validation finirait par diverger,
et laisserait enregistrer une valeur qui ne partirait jamais — sans rien dire.

L'en-tête se lit dans `dashboard_http_post()` et non chez l'appelant : tout ce
qui part vers un agent passe par elle, et un nouveau chemin l'oublierait s'il
fallait y penser à chaque fois. Le site y voyage en argument, et un appelant qui
l'omettrait retomberait sur la valeur de la tour — dégradé, jamais muet. C'est
le bon sens de la panne : l'inverse laisserait un appel partir sans rien et se
faire intercepter, pour un diagnostic introuvable.

### `url_de_base()` ment dans une tâche de fond

Trouvé par le webmestre, dans la console d'un Cloudflare qui voyait arriver :

    SPIP Dashboard/1.0 (+http://localhost/)

`url_de_base()` dérive l'adresse de `$_SERVER['HTTP_HOST']`, qui n'existe pas
hors du web. `outils/cron.php` pose donc `localhost` pour amorcer SPIP — et
**tout ce que les tâches de fond fabriquent ensuite en porte la marque**, sans
que rien ne le signale.

L'en-tête n'était que la trace visible. Deux choses autrement coûteuses
sortaient par la même porte, et toutes deux depuis le cron :

- **le lien vers le parc dans les alertes**, qui renvoyait le webmestre sur sa
  propre machine. Une alerte qu'on ne peut pas suivre ne vaut guère mieux
  qu'une alerte qu'on n'envoie pas ;
- **le sujet VAPID** des notifications, fabriqué au premier envoi donc depuis le
  cron, et qu'un service de distribution est en droit de refuser.

La meta `adresse_site` est la bonne source : c'est l'adresse que le site se
connaît, elle ne dépend d'aucune requête, et elle vaut donc autant en ligne de
commande qu'ailleurs. `dashboard_adresse_tour()` la lit, avec `url_de_base()`
en repli, et refuse une adresse sans schéma — la joindre à un chemin
fabriquerait un lien relatif, qui ramène le lecteur sur la page d'où il vient.
Quand rien ne vaut, elle ne rend rien : un `User-Agent` sans adresse vaut mieux
qu'un `User-Agent` qui ment.

`outils/cron.php` rend en plus son adresse à `$_SERVER['HTTP_HOST']` une fois la
base ouverte, pour les génies tiers qui fabriqueraient des URL. **Ceinture
seulement** : notre code ne s'y fie pas, une fonction du core ayant pu mémoriser
son résultat avant cette ligne.

**Et garder la source ne garde pas la valeur.** Le courriel d'alerte est reparti
avec `http://localhost/ecrire/?exec=dashboard` après ce correctif : la meta d'une
tour peut valoir `localhost` comme le repli, et une meta vide fait retomber sur
le repli, donc sur le cron, donc sur `localhost`. Le commentaire de
`dashboard_user_agent()` disait pourtant déjà que « `http://localhost/` ne
désigne personne » — **ce qu'un commentaire affirme, une fonction doit le
refuser**, sinon c'est une intention, pas une règle. D'où
`dashboard_adresse_locale()`, consultée sur chaque candidate.

Ce qu'elle juge, et rien de plus : l'**hôte**. `localhost` et ses sous-domaines,
la boucle locale IPv4 **entière** — `127.0.0.0/8` revient chez soi, pas seulement
`127.0.0.1` —, la boucle IPv6 entre crochets, `0.0.0.0`, et un schéma sans hôte.
Elle ne prétend pas reconnaître un réseau privé : `parc.interne` est une adresse
parfaitement valable pour un webmestre derrière un VPN, et la refuser jetterait
l'adresse qu'il a lui-même écrite. Un nom qui *contient* localhost
(`localhost.exemple.org`) n'est pas localhost — la faute que ferait une recherche
de sous-chaîne, et le contrôle l'éprouve.

Quand plus rien ne vaut, **l'alerte part sans lien** et le journal dit pourquoi.
Une adresse relative dans un courriel n'est pas un lien dégradé, c'est un lien
mort ; et un lien disparu sans trace au journal passerait pour un oubli de
rédaction.

Pourquoi le contrôle unitaire n'avait rien vu, car il existait : il ne donnait
`localhost` qu'au **repli**, dans un cas où une meta valable l'emportait de toute
façon. Il affirmait la précédence, jamais le refus. **Un contrôle qui ne met la
mauvaise valeur que là où elle est ignorée n'éprouve rien** — et c'est la même
faute que le mot d'état recopié des deux côtés.

### Réparer une adresse déjà fabriquée ne marche pas

Et le courriel est revenu une troisième fois avec `http://localhost/`, la 1.0.44
bel et bien installée et la meta `adresse_site` parfaitement juste. Les deux
correctifs calculaient la bonne base ; **aucun des deux ne l'appliquait**.

`outils/diagnostic-alerte.php` l'a montré en trois lignes, là où trois relectures
n'avaient rien vu :

    generer_url_ecrire(dashboard) : https://tour.example/outils/ecrire/?exec=dashboard
    base retenue                  : https://tour.example/
    url_parc                      : https://tour.example/outils/ecrire/?exec=dashboard

Deux faits qui se combinent, chacun anodin :

- **`generer_url_ecrire()` rend une adresse déjà absolue** hors de l'espace
  privé, bâtie sur `url_de_base()` — donc sur la requête, donc sur `localhost`
  dans le cron ;
- **`url_absolue()` ne remplace pas une origine.** Elle en ajoute une à ce qui
  n'en a pas, et rend tel quel ce qui est déjà absolu — `tester_url_absolue()`
  est son premier test. Le second argument était donc ignoré, sans un mot.

D'où `dashboard_lien_parc()`, qui **compose** au lieu de réparer : la base, plus
`_DIR_RESTREINT_ABS`, plus l'exec. Aucune adresse fabriquée ailleurs n'y entre,
et c'est ce qui rend le résultat vérifiable — la fonction ne reçoit rien qui
puisse porter une origine.

La règle, et elle vaut partout : **une adresse se compose à partir de ses
morceaux, elle ne se corrige pas après coup.** Corriger suppose de savoir ce
qu'on reçoit ; ici on recevait une adresse dont l'origine était déjà coulée, et
la fonction de correction la rendait intacte en annonçant un succès.

Deux conséquences qu'il faut avoir en tête :

- `_DIR_RESTREINT_ABS` et non `_DIR_RESTREINT` : la seconde vaut la **chaîne
  vide** dans l'espace privé, et le lien mènerait à la racine publique du site ;
- le lien portait aussi le répertoire d'où le script tournait
  (`/outils/ecrire/…`), travers qu'on n'avait pas vu et qui tombe avec le reste :
  `url_de_base()` dépend du script, pas du site.

Et ce que le contrôle unitaire ne peut pas prouver ici, parce que le bac à sable
n'a ni `generer_url_ecrire()` ni `url_absolue()` : **le comportement du core**. Il
a été mesuré par la sonde sur l'installation réelle. Écrire un faux de ces deux
fonctions aurait produit un contrôle qui n'éprouve que ce qu'on croit d'elles —
la faute déjà commise deux fois dans ce dépôt.

### Trois correctifs devinés valent moins qu'une sonde

Le vrai enseignement n'est pas dans le code. Deux fois de suite j'ai relu le
chemin, trouvé une faute **réelle** — la source, puis la valeur —, corrigé,
publié, et annoncé que c'était réglé. Les deux fautes existaient ; aucune n'était
celle qui produisait le symptôme.

Ce qui a tranché en une exécution : une sonde qui imprime, pour chaque maillon,
**ce que l'installation a réellement sous la main** — version chargée par SPIP
et non version du dossier, valeur de chaque source, résultat de chaque fonction
intermédiaire, et le texte exact que nous composons. Les deux relectures
coûtaient chacune un cycle de publication et la confiance du webmestre.

La règle : **à la deuxième correction du même symptôme, on arrête de relire et
on va mesurer.** Et la sonde se garde — `outils/diagnostic-alerte.php` dit
désormais aussi si `url_absolue()` réécrit l'adresse qu'on lui donne, pour que
le piège se voie au lieu de se déduire.

Ce que ça ne corrige pas, et qu'il ne faut pas lui prêter : **un `User-Agent`
honnête ne passe pas le Bot Fight Mode de Cloudflare**, qui vise par
construction tout ce qui n'est pas un navigateur. Il rend la tour identifiable
dans un journal et joignable par l'administrateur d'en face, ce qui est déjà
tout ce qu'on lui demande.

### Une tranche de taille fixe finit par couper au mauvais endroit

Ajouter cette colonne a fait échouer un contrôle de structure qui n'avait rien à
voir : il lisait le corps d'une fonction de déclaration de tables sur **trois
mille caractères**, et la colonne de plus a repoussé `'maj'` au-delà de la
fenêtre. Le contrôle a donc accusé une table qui la porte.

Il aurait pu faire pire dans l'autre sens — passer au vert sur une tranche qui
ne contient plus rien de ce qu'il cherche. `corps_de_fonction()` lit désormais
la fonction entière par `token_get_all()`, une accolade pouvant vivre dans une
chaîne ou un commentaire, où seul l'analyseur de PHP sait laquelle compte.
Éprouvé par mutation : retirer la colonne `maj` fait bien échouer le contrôle.

## Une action n'amorce pas ce qu'amorce une page

`spip.php?action=dashagent` ne charge ni `inc/texte` ni `inc/filtres`. Tant
qu'on se contente de lire la base, personne ne s'en aperçoit. Demander au core
un travail qu'il n'accomplit d'ordinaire que depuis l'espace privé casse net, et
le message ne désigne jamais le contexte.

En production, après une mise à jour distante du core : **« Erreur interne :
Call to undefined function typo() »** sur la fiche d'un site. Le remplacement
des fichiers avait réussi — l'agent n'atteint le ménage qu'après —, et c'est
`dashagent_apres_maj()` qui est mort, en demandant à `ecrire_plugin_actifs()` de
revalider les plugins depuis leurs `paquet.xml`. Un nom de plugin peut y porter
du balisage multilingue, que le core passe donc aux filtres.

Le symptôme n'apparaît **qu'après une mise à jour du core**, parce que c'est le
seul moment où cette liste est recalculée au lieu d'être lue dans son cache. Un
défaut qui dort tant qu'on ne touche à rien.

`dashagent_filtres_textes()` garde sur **la fonction, pas sur le fichier** :
`typo()` n'a pas toujours vécu au même endroit selon les versions de SPIP, et
c'est sa présence qui compte. On essaie les deux portes d'entrée et on rend ce
qu'on a obtenu, plutôt que de le supposer.

### Une besogne d'après-coup n'annule pas le travail fait

Le plus coûteux n'était pas l'appel manquant, c'était ce qu'il emportait. Une
exception dans le ménage remontait à la tour en « Erreur interne » pour une mise
à jour **qui avait eu lieu** : le webmestre lit un échec, relance, et le parc
affiche une version fausse. Chaque étape se range donc dans le compte rendu sous
son nom (`dashagent_apres_maj_etape()`), échec compris, et la suivante se joue
quand même. Ce qui n'a pas été fait se lit au lieu de se deviner.

### Une alerte du core se lit dans l'instantané de la requête

Signalé en production, après une mise à jour de plugins par le parc : les sites
gérés affichaient **« Erreur dans les plugins : …/plugins/auto/waf/v1.2.23/waf_pipelines.php »**,
et le message ne partait qu'en visitant leur page *Gestion des plugins*. Rien
n'était cassé pour autant — c'est une alerte périmée, pas une panne.

Trois faits, tous lus dans le core plutôt que supposés :

- la meta `message_crash_plugins` n'est écrite que par `include_once_check()`
  (`ecrire/inc/utils.php`), que les **caches de chargement générés** appellent
  ligne par ligne (`plugin.php`, `plugins_precompile_*`). Un dossier versionné
  que la mise à jour vient de remplacer fait donc écrire l'alerte à la première
  visite qui charge encore l'ancien cache ;
- elle n'est effacée qu'au recalcul de la liste des plugins, et **sans regarder
  si les fichiers sont revenus** : le dossier ayant changé de nom, ce
  fichier-là ne reviendra jamais ;
- cet effacement est gardé par `isset($GLOBALS['meta']['message_crash_plugins'])`,
  soit **l'instantané lu à l'amorçage de la requête**.

Tout est là : l'agent démarre *avant* le remplacement des fichiers, l'alerte est
écrite *après*, et son recalcul ne la voit donc pas. Il régénère pourtant les
caches correctement — le site est sain, et son webmestre lit une erreur.

D'où, dans `dashagent_apres_maj()`, un `lire_metas()` **avant** le recalcul, qui
suffit à ce que le core fasse son ménage lui-même, et un constat d'après coup
pour la visite tombée *pendant* le recalcul (`dashagent_crash_plugins_perime()`,
pure : on n'efface qu'après un recalcul abouti, sans quoi l'alerte serait
peut-être exacte).

Mesuré sur un SPIP 4.4 réel, meta écrite en SQL direct comme le ferait une autre
requête : recalcul seul, l'alerte reste ; `lire_metas()` puis recalcul, elle
part. C'est la seule façon de savoir laquelle des deux hypothèses était la
bonne, et elle a coûté une archive de core à télécharger.

**La règle, et elle dépasse ce cas : une fonction du core qui lit
`$GLOBALS['meta']` lit un instantané, pas la base.** Tout ce qui écrit une meta
dans une autre requête que la nôtre lui est invisible. Appelée depuis une action
qui vient de changer le disque, une telle fonction raisonne sur un état
périmé — et son garde-fou peut alors ne jamais se déclencher, sans qu'aucune
erreur ne soit levée.

Deux fautes dans le contrôle écrit pour s'en protéger, trouvées par mutation et
non en relisant :

- il cherchait `lire_metas(` **n'importe où dans le fichier**, qui en contient
  un autre après le recalcul et un troisième dans le chemin SVP. Le retirer de
  l'endroit qui compte le laissait au vert : un contrôle qui ne distingue pas
  « avant » de « après » ne vérifie pas la règle qu'il énonce. Il porte
  désormais sur l'ordre des deux appels **dans le corps de la fonction** ;
- `corps_de_fonction()` démarrait sur la première occurrence du **nom**, et
  `dashagent_apres_maj()` est appelée deux fois dans son fichier avant d'y être
  déclarée : la recherche rendait le corps de la fonction appelante. Un corps
  parfaitement plausible, simplement pas celui demandé. Elle exige maintenant un
  `function` devant le nom.

Et un piège de l'outillage, pour mémoire : `php_sans_commentaires()` passe par
`token_get_all()`, qui prend un fragment sans balise ouvrante pour du **HTML en
ligne** — le tamis rendait donc une chaîne vide sur un corps de fonction, et le
contrôle échouait sur du code juste.

### Une alerte que le webmestre ne voit qu'en ouvrant le site n'est pas vue

Corollaire, et c'est le webmestre qui l'a demandé : cette alerte s'affiche dans
l'espace privé du site géré, à qui sait y configurer les plugins. Sur un parc de
douze sites, elle se découvre donc **un site à la fois**, et seulement quand on
passe par là. L'agent la joint maintenant à son inventaire
(`dashagent_infos_plugins_crash()`), la tour la range dans une colonne et le
parc en pose un badge.

Ce qui remonte, et pas plus : le décompte, et les chemins **ramenés à la racine
du site**. Ils nomment le plugin et la version en cause, qui est tout ce qui se
corrige ; le chemin absolu de l'hébergement n'apprendrait rien de plus et
bavarderait sur l'arborescence d'en face — la même règle que
`dashagent_exception_message()`.

Trois précautions, toutes déjà écrites ailleurs dans ce dépôt et qui valent ici
mot pour mot :

- **l'inventaire lit, il ne répare pas.** Rien n'est effacé en le collectant :
  le ménage appartient au recalcul d'après mise à jour, et une lecture qui
  corrige en passant devient impossible à raisonner ;
- **une meta illisible ne fait pas tomber l'inventaire.** Elle vient d'un site
  qui a pu être tripoté, et un inventaire perdu coûte plus cher qu'un chiffre
  manquant ;
- **un agent d'avant la 1.0.28 ne joint rien**, et son silence vaut « on ne sait
  pas ». Le parc n'affiche alors aucun badge — ce qui est exactement ce qu'on
  peut dire d'un site qui ne nous renseigne pas.

Et la liste est bornée à vingt chemins, chacun tronqué : elle voyage dans une
colonne, puis dans une page. Un retour à la ligne dans un chemin y fabriquerait
une fausse entrée, d'où la neutralisation des caractères de contrôle — *ce qui
vient d'un site géré est inerte, y compris hors du HTML*.

### Un plugin désactivé par son propre changement de dossier

Signalé en production après la mise à jour de l'agent : **il se retrouvait
désactivé** sur les sites gérés. Et un agent désactivé, c'est le site qui sort
du parc — plus rien ne répond, donc plus rien ne peut le remettre d'aplomb à
distance.

La convention du dossier versionné le disait déjà — *« sans quoi le plugin
serait désactivé par son propre changement de nom »* — et le chemin zip le
traitait : il passe le nouveau dossier à `dashagent_apres_maj()`. **Le chemin
SVP ne déclarait rien.** Or SVP remplace `plugins/auto/<prefixe>/v<ancienne>`
par la nouvelle et **efface l'ancienne** : la meta désigne alors un dossier
disparu, et `ecrire_plugin_actifs(…, 'ajoute')` reconstruit sa liste depuis elle
en écartant tout dossier absent (`is_plugin_dir()`).

Mesuré sur un SPIP réel, meta pointée sur un dossier inexistant :

    sans déclarer le dossier : *** ABSENT — LE PLUGIN EST DÉSACTIVÉ ***
    en déclarant le dossier  : ACTIF sur auto/zzztest/v1.0.1

**Le dossier se demande au disque, pas à la meta** : celle-ci est précisément ce
qui est faux au moment où l'on en a besoin. `dashagent_dossier_du_prefixe()`
cherche donc dans les deux dispositions — `auto/<prefixe>/v*` pour SVP, un
dossier plat pour notre installateur — et **ne croit pas le nom du dossier** :
c'est le `paquet.xml` qui dit quel préfixe il porte.

Entre deux candidats, `dashagent_dossier_retenu()` prend **la version la plus
élevée**, parce que c'est ce que SPIP fera de toute façon
(`plugin_valide_resume()`) : déclarer l'autre ferait raconter deux histoires
différentes à la meta et au disque. Par `version_compare()`, et c'est tout
l'enjeu : « 1.0.9 » dépasse « 1.0.10 » dans l'ordre alphabétique, et nos numéros
ont deux chiffres depuis longtemps.

Trois choses que les contrôles ont trouvées, et pas la relecture :

- un `(array)` sur l'argument de la fonction pure transformait une chaîne en
  tableau à clef entière, dont la clef `0` devenait **un nom de dossier
  fabriqué** — qu'on aurait déclaré à SPIP pour désactiver le plugin qu'on
  voulait sauver ;
- le garde-fou de structure, premier jet, était rangé dans une boucle qui ne
  visite que les fichiers appelant `ecrire_plugin_actifs()` : `dashagent_svp.php`
  n'en fait pas partie, et **le contrôle ne s'exécutait jamais**. Deuxième fois
  dans la même journée ;
- son deuxième jet, lui, accusait la mise à jour du **core**, qui remplace les
  fichiers de SPIP sans qu'aucun dossier de plugin change de nom et n'a donc rien
  à déclarer. Un garde-fou trop large accuse du code juste, et on finit par le
  désarmer : il nomme désormais les deux conclusions qui concernent un plugin,
  avec un décompte qui tombe si l'une disparaît.

Ce que le parcours d'intégration ne prouve pas, et il faut le savoir : **il ne
reproduit pas la condition**. L'agent y part d'un dossier plat que notre
installateur conserve comme retour en arrière, si bien que la meta ne peut pas
désigner un dossier disparu. Il vérifie désormais que l'agent reste dans la
liste des actifs et que le dossier nommé existe — ce qu'on veut voir —, mais
c'est la mesure sur SPIP réel qui a établi la cause et le remède.

#### Un correctif qui vit dans le code de la mise à jour ne corrige pas la sienne

Et c'est la faute la plus coûteuse de ce chantier, parce qu'elle était
prévisible et qu'elle a frappé **tout le parc d'un coup**. L'agent 1.0.29
déclare le dossier et clôt le sujet. Mais la mise à jour d'un agent est
exécutée **par l'agent installé**, pas par celui qu'on installe : passer de la
1.0.28 à la 1.0.29 est donc précisément l'opération que la 1.0.28 ne sait pas
mener, et chaque agent du parc s'est désactivé en installant son propre
remplaçant. Les fichiers étaient bien en place ; seule l'activation était
perdue — et avec elle le seul chemin par lequel la tour pouvait intervenir.

La règle, et elle vaut pour tout code qui se met à jour lui-même : **un
correctif logé dans le code qui exécute la mise à jour prend effet à la mise à
jour *suivante*, jamais à la sienne.** Ce qu'il faut annoncer en le publiant
n'est donc pas « c'est corrigé » mais « la prochaine fois, c'est corrigé ; cette
fois-ci, le défaut se joue une dernière fois ».

Et comme la tour ne peut rien sur un site dont l'agent est éteint, le passage de
relais est forcément **hors protocole** : `outils/reactiver-agent.php`, déposé
par FTP à la racine du site géré et ouvert une fois. Il fait, depuis l'extérieur
du plugin, exactement ce que la 1.0.29 fait désormais de l'intérieur — chercher
le dossier **sur le disque**, le croire sur son `paquet.xml` et non sur son nom,
retenir la version la plus élevée, et le déclarer en mode « ajoute », qui
n'éteint rien d'autre.

Trois choses que l'éprouver a apprises, et dont deux ne se devinent pas :

- **il doit porter sa propre recherche de dossier.** Le plugin étant inactif,
  aucune de ses fonctions n'est chargée : appeler `dashagent_dossier_du_prefixe()`
  serait appeler ce qui n'existe pas ;
- **il doit charger les filtres de texte**, pour la raison déjà consignée plus
  haut : `ecrire_plugin_actifs()` fait relire les `paquet.xml` au core, et un nom
  de plugin peut y porter du balisage multilingue ;
- **son propre constat ne peut pas passer par `find_in_path()`.** La liste des
  chemins a été bâtie à l'amorçage du processus, quand le plugin était encore
  absent : elle répondra non quoi qu'on fasse. Mesuré des deux côtés —
  réactivation faite, `find_in_path()` dit non dans le même processus et retrouve
  le fichier dans le suivant. Ce qui se vérifie est donc ce que la **prochaine**
  requête chargera : le cache de chemins que le recalcul vient de réécrire, et la
  présence du fichier sur le disque. C'est la même faute que le contrôle dont
  l'attente ne peut pas être vraie, et elle s'est glissée dans l'outil écrit pour
  réparer la précédente.

#### Un plafond `necessite` désactive en cascade, et aucune case ne rallume

L'autre cause de désactivation, signalée en production après une mise à jour de
plugins : les plugins mis à jour ont **forcé la désactivation de ceux qui en
dépendaient**. Ce n'est pas le dossier versionné de la section précédente, c'est
la version elle-même — et le remède n'est pas le même.

Mesuré sur un SPIP 4.4 réel, deux plugins d'essai dont l'un déclare
`necessite zzzbase [1.0.0;1.0.0]` :

- **SVP ne refuse rien.** Son décideur ne regarde les dépendances que du paquet
  qu'on lui désigne, jamais celles des plugins déjà installés qui pointent vers
  lui ;
- **SPIP désactive le dépendant** dès que la version sort de l'intervalle, et
  range son préfixe dans `plugin_attente` avec son motif dans
  `plugin_erreur_activation` ;
- **le dossier reste sur le disque**, intact. Rien n'est cassé, le plugin est
  simplement éteint ;
- **l'opération s'annonçait réussie**, et c'est le pire : 88 plugins actifs
  avant, 87 après, et un compte rendu sans un mot ;
- **le recocher ne marche pas.** Mesuré aussi : la réactivation échoue sur le
  même motif, puisque la condition tient toujours. Le webmestre n'a aucun geste
  à sa portée, et c'est ce qui rend la panne coûteuse.

Trois réponses, dans cet ordre, parce que chacune rattrape ce que la précédente
laisse passer.

**Refuser avant d'agir** (`dashagent_dependants_casses()`, consultée par
`dashagent_svp_preflight()`). On relit le `paquet.xml` de chaque plugin actif
**sur le disque** — pas le catalogue, qui dit ce qui est publié et non ce qui est
installé —, on y cherche les `<necessite>` qui nomment la cible, et on fait juger
l'intervalle par **`plugin_version_compatible()`**, seul lecteur de cette
grammaire dans SPIP (bornes ouvertes, versions candidates). En réécrire une copie
serait la faute déjà payée sur les statuts de chantier.

Le refus porte la raison `dependants`, et c'est la **liste blanche** de
`dashboard_chantier_svp_repli()` qui le rend sûr : une raison inconnue d'elle
n'ouvre pas le repli par archive, lequel aurait cassé le dépendant tout autant.
Un garde-fou que l'appelant contourne n'est pas un garde-fou — vérifié, pas
supposé.

Il se lève par `forcer`, et **la tour n'arme aucun bouton pour cela**. C'est le
choix déjà fait pour le saut de branche : *signalé, jamais proposé*. Éteindre
sciemment un plugin sur un site de production n'est pas une décision qui se prend
d'un clic dans un tableau de bord ; le message dit quoi corriger, et la capacité
existe côté agent pour le jour où elle se décidera.

**Dire ce qu'on a perdu** (`dashagent_svp_conclure()`). Et c'est là que le banc a
trouvé une faute que la relecture n'aurait pas vue : le premier jet comparait le
nombre d'actifs **avant et après** `dashagent_apres_maj()`. Or SVP désactive le
dépendant **dès sa propre action**, donc bien avant que cette fonction ne relève
son « avant ». Les deux comptes valaient 87, la différence était vide, et
l'opération s'annonçait réussie en ayant perdu un plugin.

Ce qui le sait est `plugin_attente`, que SPIP écrit avec son motif. D'où le
verdict sur **l'union des deux sources** — *le succès se constate sur
l'inventaire, pas sur la réponse* —, et le motif du core repris tel quel : lui
seul connaît la cause.

**Rattraper ce qui était éteint à tort** (`dashagent_plugins_reconcilier()`,
appelée par `dashagent_apres_maj()`). Deux boucles : les actifs dont le dossier a
disparu, et les préfixes en attente. Le dossier **se demande au disque**
(`dashagent_dossier_du_prefixe()`), la meta étant précisément ce qui est faux au
moment où l'on en a besoin.

La mesure a corrigé deux idées fausses que j'avais sur cette fonction :

- **le core reprend déjà ses plugins en attente tout seul.**
  `ecrire_plugin_actifs()` réinjecte `plugin_attente` à chaque appel, y compris en
  mode « ajoute » (`ecrire/inc/plugin.php`, autour de la ligne 805). Et sous la
  garde `isset($GLOBALS['meta']['plugin_attente'])`, soit **l'instantané lu à
  l'amorçage** : c'est le `lire_metas()` déjà posé pour l'alerte de crash qui le
  rend efficace, et il fait donc double emploi. Neutraliser notre boucle d'attente
  ne change rien au rattrapage dans le cas courant ;
- **mais le core réinjecte le chemin de la meta sans vérifier qu'il existe** — il
  ajoute `liste_chemin_plugin($a)` *après* le filtrage par `is_plugin_dir()`.
  Quand le dossier du plugin en attente a bougé lui aussi, le mutant déclare donc
  le plugin « actif » sur un dossier disparu, état qui le fera tomber au recalcul
  suivant. Mesuré des deux côtés : avec notre boucle, `auto/zzzdep/v1.0.2` et
  `repris` qui le nomme ; sans elle, `auto/zzzdep/v1.0.0`, qui n'existe plus.

**Et « repris » doit vouloir dire « revenu ».** Déclarer un dossier n'active
rien : c'est SPIP qui arbitre, et il refuse tout plugin dont la condition de
désactivation tient toujours. Le premier jet annonçait la reprise sur la seule
tentative, si bien que la tour lisait un rattrapage qui n'avait pas eu lieu. La
liste se recoupe donc avec les actifs **d'après** le recalcul, ce qui reste en
plan se lit dans `plugins_en_echec`, et le motif dans `plugins_perdus`.

Deux pièges de l'outillage rencontrés en écrivant les garde-fous, tous deux déjà
consignés plus haut et payés une fois de plus :

- **les trois contrôles qui cherchent une clef de tableau** (`'forcer'`,
  `'plugins_perdus'`, `'plugins_repris'`) étaient écrits sur
  `php_sans_commentaires()`, qui écarte les chaînes littérales **à dessein**. Ils
  ne pouvaient pas réussir, et ils échouaient sur du code juste. D'où
  `php_sans_remarques()`, le second tamis, désormais une fonction nommée plutôt
  qu'un bloc recopié ;
- **deux positions ne se comparent que sur le même texte.** Le contrôle d'ordre
  lisait le décalage du recalcul sur un tamis et celui de la clef sur l'autre :
  la comparaison ne voulait rien dire.

Le tamis des motifs, enfin, a livré deux défauts à lui seul
(`dashagent_plugins_inerte()`) :

- **la coupe se faisait sur l'octet.** Un motif français atteint le plafond en
  pleine lettre accentuée, et `substr()` rendait un demi-caractère ;
- **le `u` sur une classe purement ASCII faisait tout perdre.** La classe des
  caractères de contrôle ne nomme que des octets ; avec le modificateur, `preg`
  rend `null` sur un motif qui n'est pas de l'UTF-8 valide, et c'est le motif
  entier qui disparaissait au lieu d'un caractère. Un site géré peut très bien
  répondre du latin-1.

Et les deux signes de comparaison que SPIP compose lui-même — `&ge;`, `&le;` —
sont rendus, **eux seuls** : une liste fermée de deux caractères qui ne peuvent
pas ouvrir de balise. Décoder les entités en général reviendrait à refabriquer le
balisage qu'on vient de retirer.

Ce que le banc ne prouve pas, et qu'il faut savoir : **il ne reproduit pas la
cascade sur plus d'un niveau.** Un plugin qui dépend d'un dépendant tomberait
avec lui, et la réconciliation devrait alors les reprendre dans le bon ordre —
l'ordre étant celui que `ecrire_plugin_actifs()` calcule, pas le nôtre. Rien ne
suggère que ça échoue ; rien ne l'établit non plus.

### Un message d'erreur sans son endroit ne sert à rien

`getMessage()` suffit pour une erreur qu'on a levée soi-même, et pas du tout
pour une erreur du langage : « Call to undefined function typo() » décrit
parfaitement le symptôme et tait le **où**, qui est la seule chose qui se
corrige. `dashagent_exception_message()` y joint fichier et ligne, le chemin
ramené à la racine du site quand on la connaît — plus lisible, et moins bavard
sur l'arborescence d'en face.

Deux fautes trouvées par ses propres contrôles, pas en relisant : un `ltrim()`
qui retirait la barre de tête même quand la racine n'avait pas été reconnue — un
`home/user/…` ni absolu ni relatif, désignant un fichier qui n'existe pas —, et
une vérification écrite en tautologie, donc toujours vraie.

`tests/test_structure.php` exige que tout fichier appelant `ecrire_plugin_actifs()`
ou `plugin_installes_meta()` charge d'abord les filtres. Deux pièges à ce
contrôle, tous deux rencontrés : chercher à l'expression régulière sur le source
brut **compte les mentions**, si bien qu'expliquer la règle dans une remarque
suffisait à la croire respectée — d'où `php_sans_commentaires()`, qui passe par
`token_get_all()` ; et ce tamis sépare les jetons par des espaces, si bien qu'une
recherche de la forme collée `nom(` ne trouve plus rien. Il s'éprouve par
mutation : retirer l'appel fait tomber deux vérifications.

## Un texte qu'on fera relire ailleurs doit dire qu'il a été masqué

`dashagent_serveur_fichier()` passe tout ce qu'il rend par
`dashagent_masquer_texte()`, qui remplace la valeur de toute affectation dont le
nom est parlant. Sur un `mes_options.php` c'est la raison d'être du filtre ; sur
un `.htaccess` il est **presque toujours inerte**, les directives d'Apache
n'ayant pas la forme d'une affectation PHP.

Presque. Un `Redirect` vers une adresse portant des identifiants y tombe, et à
juste titre. Or le `.htaccess` a ceci de particulier qu'on le lit **pour le faire
relire ailleurs puis le redéployer** : un texte masqué recollé tel quel écrit
`••••••••` à la place de ce que le masque protégeait, et rien dans le texte ne
dit que la marque n'y était pas à l'origine.

D'où la clef `masque` dans la réponse — le texte rendu diffère-t-il de celui du
disque —, et la règle qui va avec : **l'avertissement voyage avec le texte**, pas
seulement dans la page. Le bloc de comparaison le porte en tête, en commentaire,
parce que c'est là qu'il sera lu.

Le masque ne se retire pas pour autant : ce qu'il protège n'a rien à faire dans
une conversation. On le signale, on ne le désarme pas.

L'empreinte, elle, porte sur le **fichier entier du disque** et non sur ce qu'on
en rend : la lecture est plafonnée à `_DASHAGENT_FICHIER_MAX` et le masque
réécrit. C'est cette empreinte-là qui servira de précondition à une écriture, et
une empreinte calculée sur le texte rendu n'y répondrait jamais.

## Une native peut n'exister que sous un SAPI

`apache_get_modules()` est une fonction de PHP, et elle n'existe que lorsque PHP
est chargé **comme module d'Apache**. Sous FPM ou CGI — le cas de la plupart des
mutualisés —, elle est absente, et l'appeler est fatal.

Trois conséquences, et chacune a coûté un aller-retour :

- **l'appel se garde par `function_exists()`**, et le résultat se distingue de
  l'absence de modules : `modules_connus` à faux veut dire « on ne sait pas »,
  là où une liste vide se lirait « aucun module chargé ». C'est la règle du
  silence, appliquée à une capacité du serveur ;
- **le contrôle de surface d'API ne peut pas la découvrir.** `$natives` vient de
  `get_defined_functions()`, c'est-à-dire des fonctions du processus qui exécute
  les tests, un `php` en ligne de commande : la fonction y est introuvable et se
  fait accuser d'être hors contrat. Elle est donc nommée à la main dans
  `$natives_absentes` — et, parce qu'autoriser un nom sans exiger son garde-fou
  rouvrirait la porte, `tests/test_structure.php` vérifie que chaque appel d'une
  de ces natives est bien sous `function_exists()`. Éprouvé par mutation :
  remplacer la garde par `true` fait tomber le contrôle ;
- **ce garde-fou a besoin de deux tamis, et pas du même.**
  `php_sans_commentaires()` écarte aussi les **chaînes littérales** — à dessein,
  pour qu'un nom simplement cité ne compte pas comme un appel. C'est donc lui qui
  repère l'appel, et jamais lui qui peut trouver le `function_exists('nom')`,
  dont tout l'intérêt est précisément dans la chaîne. Le premier jet cherchait les
  deux dans le même texte et ne pouvait pas réussir.

Et un piège de l'outillage, pour mémoire : `verifier()` ne prend que **deux**
paramètres. Un troisième argument passé pour servir de détail est silencieusement
ignoré par PHP — le voisinage en passait déjà un, sans effet. Le détail s'écrit
par un `echo` après l'appel, comme le fait le reste du fichier.

### Une variable de boucle ne s'appelle pas `$racine`

`chemin_plugin()` lit `global $racine`. Une boucle de haut niveau écrite
`foreach (… as $racine)` écrase donc la racine du dépôt pour **tous les appels
qui suivent**, et le test tombe sur « Plugin introuvable : tourdecontrole » —
message qui ne désigne pas le coupable et qui apparaît très loin de lui.

## Le serveur intégré de PHP n'est pas exempt d'opcache

`php -S` tourne sous le SAPI **`cli-server`**, pas `cli` : c'est donc
`opcache.enable` qui décide de l'activation, et non `opcache.enable_cli` qu'on
croit seul en cause. Là où opcache est actif par défaut,
`opcache.revalidate_freq` vaut deux secondes.

Conséquence pour le parcours d'intégration, qui modifie des fichiers du site
pendant qu'il tourne : **un fichier réécrit peut rester invisible deux
secondes**, l'ancien code continuant d'être exécuté. Un fichier créé pour
l'occasion ne pose pas ce problème — c'est la réécriture qui mord.

`tests/integration/scenario.mjs` ramène le budget d'une tranche de sauvegarde à
zéro en réécrivant `config/mes_options.php`. Une fois sur deux, l'export se
faisait d'un seul tenant et le contrôle échouait sans que rien, ni dans le
journal ni sur la page, ne désigne opcache. Deux parades, parce que le serveur
peut aussi être lancé à la main : `-d opcache.revalidate_freq=0` au démarrage
dans `executer.sh`, et un battement de deux secondes et demie après chaque
réécriture.

## Tests à passer avant tout commit

```bash
php tests/test_protocole.php    # protocole, masquage, chantiers
php tests/test_structure.php    # manifestes, tables, contrat d'API, squelettes
php tests/test_depot.php        # catalogue SVP et archives publiées
```

Le parcours sur SPIP réel (`tests/integration/executer.sh`) est à relancer dès
qu'on touche à une opération distante, à une table ou à un squelette de la fiche
d'un site. Voir `tests/integration/README.md`.

## Langue

Le code, les commentaires, les messages de commit et la documentation sont en
français. Les chaînes affichées passent par `lang/`, en français et en anglais.

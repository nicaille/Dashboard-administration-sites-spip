#!/usr/bin/env bash
# Installe un SPIP réel, y active les deux plugins, et déroule le parcours complet.
# Usage : tests/integration/executer.sh /chemin/vers/SPIP-vX.Y.Z.zip [port]
set -u

ZIP="${1:-}"
PORT="${2:-8321}"
RACINE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Répertoire de travail : surchargeable, certains environnements
# restreignent l'écriture hors d'un emplacement dédié.
TRAVAIL="${DASHBOARD_TEST_DIR:-${TMPDIR:-/tmp}/dashboard-integration}"
SITE="$TRAVAIL/site"
BASE="http://127.0.0.1:$PORT"
export BDD="$SITE/config/bases/spip.sqlite"
# Version de branche annoncée par l’archive de core factice.
CORE_CIBLE="4.4.99"
# Version de schéma annoncée par cette archive : elle déclenche une vraie
# migration de base après le remplacement des fichiers.
#
# Elle se **dérive de l'archive** au lieu d'être écrite ici, et ce n'est pas du
# raffinement : un numéro figé finit sous celui qu'annonce l'archive qu'on lui
# donne. Mesuré sur une 4.4.29, qui déclare 2026092400 là où ce fichier portait
# 2026090100 : le faux core annonçait alors un schéma **plus ancien** que celui
# de la base, et l'étape de migration refusait — « La base est en version
# 2026092400, plus récente que les fichiers » —, pour un échec qui n'a rien à
# voir avec ce qu'on voulait éprouver. Elle est calculée plus bas, une fois le
# site installé.
BASE_CIBLE="${BASE_CIBLE:-}"

if [ -z "$ZIP" ] || [ ! -f "$ZIP" ]; then
	echo "usage : $0 /chemin/vers/SPIP-vX.Y.Z.zip [port]" >&2
	exit 2
fi

# Le serveur php -S garde le répertoire racine qu'il a résolu au démarrage :
# effacer ce répertoire sous ses pieds le laisse servir un arbre fantôme, et
# l'installation semble réussir sans rien écrire sur le disque. D'où ce
# drapeau, pour préparer le site d'abord et ne démarrer le serveur qu'ensuite :
#   DASHBOARD_TEST_PREPARATION_SEULE=1 tests/integration/executer.sh <zip> <port>
#   cd <site> && php -d opcache.revalidate_freq=0 -S 127.0.0.1:<port> -t <site> &
#   DASHBOARD_TEST_SANS_PREPARATION=1 tests/integration/executer.sh <zip> <port>
# ---------------------------------------------------------------------------
# Migration de schéma : partir d'une version plus ancienne, pas d'un site neuf.
#
# Le parcours installait la base **à neuf**, donc SPIP ne jouait que l'étape
# `create` — « installation : on ne fait que l'operation create »,
# `ecrire/base/upgrade.php`. Les dix-sept branches de migration des deux
# plugins n'étaient donc **jamais exécutées**, et c'est par là qu'est passée la
# régression de la tour 1.0.46, celle qui ajoutait une colonne : sur une tour
# dont la migration n'avait pas joué, la synchronisation échouait en silence.
#
# On installe donc d'abord une version dont le `schema=` diffère du courant, et
# on monte ensuite. **Pas la version précédente** : deux versions successives
# déclarent souvent le même schéma — 1.0.48 et 1.0.49 par exemple —, et la
# montée ne jouerait alors aucune branche. Un contrôle qui perd son sujet ne le
# dit jamais, d'où la recherche sur le schéma et non sur le numéro de version.
#
# Rend la liste des versions candidates au départ, **du schéma le plus ancien
# au plus récent**, une par schéma distinct : `schéma|dossier|commit`.
#
# Du plus ancien, parce qu'une montée depuis le schéma le plus bas atteignable
# joue **toutes** les branches intermédiaires, la plus récente comprise. Une
# passe profonde subsume donc la passe courte, et l'installation de SPIP — le
# vrai coût du parcours — n'a lieu qu'une fois.
#
# Ce que ça ne peut pas atteindre, et qu'il faut savoir : le tout premier
# commit du dépôt déclare déjà `schema="1.0.6"` pour la tour et `1.0.5` pour
# l'agent. Le code qui créait les schémas antérieurs n'a jamais existé ici, et
# leurs branches resteront donc hors de portée de ce harnais — cinq pour la
# tour, quatre pour l'agent. On ne prétend pas les couvrir.
plugin_candidats_par_schema() {
	local prefixe="$1" c d s
	command -v git >/dev/null 2>&1 || return 0
	git -C "$RACINE" rev-parse --git-dir >/dev/null 2>&1 || return 0
	for c in $(git -C "$RACINE" log --format=%H -400 -- plugins/ 2>/dev/null); do
		d="$(git -C "$RACINE" ls-tree --name-only "$c" plugins/ 2>/dev/null \
			| grep -E "^plugins/$prefixe-[0-9]" | sort -V | tail -1)"
		[ -n "$d" ] || continue
		s="$(git -C "$RACINE" show "$c:$d/paquet.xml" 2>/dev/null \
			| grep -o 'schema="[^"]*"' | cut -d'"' -f2)"
		[ -n "$s" ] || continue
		echo "$s|$(basename "$d")|$c"
	done | sort -u -t'|' -k1,1V
}

# Le nombre de branches de migration qu'une montée de $1 à $2 traverse, lu dans
# les déclarations du plugin et jamais écrit à la main.
branches_traversees() {
	local fichier="$1" depart="$2" cible="$3"
	grep -oE "\\\$maj\['[0-9.]+'\]" "$fichier" 2>/dev/null \
		| grep -oE "[0-9]+\.[0-9]+\.[0-9]+" \
		| while read -r v; do
			php -r "exit(version_compare('$v', '$depart', '>') && version_compare('$v', '$cible', '<=') ? 0 : 1);" \
				&& echo "$v"
		done | wc -l | tr -d ' '
}

schema_declare() {
	grep -o 'schema="[^"]*"' "$1/paquet.xml" 2>/dev/null | cut -d'"' -f2
}

if [ -z "${DASHBOARD_TEST_SANS_PREPARATION:-}" ]; then
echo "== Préparation du site dans $SITE"
rm -rf "$TRAVAIL"; mkdir -p "$SITE"
unzip -q "$ZIP" -d "$SITE"
# L'archive peut contenir un répertoire racine unique.
if [ ! -f "$SITE/spip.php" ]; then
	interne="$(find "$SITE" -maxdepth 2 -name spip.php | head -1)"
	[ -n "$interne" ] && mv "$(dirname "$interne")" "$SITE.tmp" && rm -rf "$SITE" && mv "$SITE.tmp" "$SITE"
fi
mkdir -p "$SITE/plugins" "$SITE/config/bases"
# Les dossiers portent leur version : on les prend au glob plutôt que de
# figer un numéro que la prochaine montée de version démentirait.
# On pose d'abord la version au schéma le plus ancien qu'on sache installer :
# une montée depuis elle joue **toutes** les branches intermédiaires. La liste
# ordonnée est écrite à côté, parce que le candidat le plus ancien peut très
# bien ne plus s'installer sur un SPIP récent — on le saura seulement une fois
# SPIP en place, et on reculera alors d'un cran.
for prefixe in tourdecontrole tourdecontrole_agent; do
	dossier_courant="$(basename "$(ls -d "$RACINE"/plugins/$prefixe-* | sort -V | tail -1)")"
	schema_courant="$(schema_declare "$RACINE/plugins/$dossier_courant")"
	echo "$schema_courant" > "$TRAVAIL/schema-cible-$prefixe.txt"
	plugin_candidats_par_schema "$prefixe" \
		| awk -F'|' -v cible="$schema_courant" '$1 != cible' > "$TRAVAIL/candidats-$prefixe.txt"
	premier="$(head -1 "$TRAVAIL/candidats-$prefixe.txt")"
	if [ -n "$premier" ]; then
		ancien="$(echo "$premier" | cut -d'|' -f2)"
		commit="$(echo "$premier" | cut -d'|' -f3)"
		# Sans `--strip-components` : l'archive porte déjà le chemin
		# `plugins/<dossier>`, et le dépouiller ferait atterrir le plugin à la
		# racine du site. Mesuré : le schéma de départ ressortait vide.
		git -C "$RACINE" archive "$commit" "plugins/$ancien" | tar -x -C "$SITE"
		echo "   $prefixe : départ visé en $ancien (schéma $(echo "$premier" | cut -d'|' -f1) → $schema_courant)"
	else
		cp -a "$RACINE/plugins/$dossier_courant" "$SITE/plugins/"
		echo "   $prefixe : aucune version à schéma plus ancien — aucune migration à jouer"
	fi
done
chmod -R 777 "$SITE/tmp" "$SITE/local" "$SITE/config" "$SITE/IMG" "$SITE/plugins" 2>/dev/null
fi

if [ -n "${DASHBOARD_TEST_PREPARATION_SEULE:-}" ]; then
	echo "== Site préparé, serveur à démarrer manuellement sur $BASE"
	exit 0
fi

# Un serveur déjà en écoute est réutilisé tel quel : c'est plus rapide à
# relancer, et certains environnements n'autorisent pas un démon lancé depuis
# un script. Dans ce cas, démarrez-le vous-même avant :
#   cd <site> && php -d opcache.revalidate_freq=0 -S 127.0.0.1:<port> -t <site>
#
# La détection exige un **200**, et non le seul succès de `curl` : son code de
# sortie vaut zéro dès qu'une réponse HTTP arrive, 503 comprise. Un parcours
# interrompu laisse ses travailleurs `php -S` en écoute sur une racine qui a
# disparu ; ils servent alors une page « Site en travaux », étaient pris pour un
# serveur vivant, et le parcours suivant partait s'installer dans le vide — sans
# que rien, dans son journal, ne désigne la cause. « Présente ne veut pas dire
# valide », appliqué à un port.
if [ "$(curl -s --noproxy '*' -o /dev/null --max-time 2 -w '%{http_code}' "$BASE/spip.php")" = "200" ]; then
	echo "== Serveur déjà en écoute sur $BASE"
else
	echo "== Démarrage du serveur sur $BASE"
	# `-d opcache.revalidate_freq=0` : le serveur intégré tourne sous le SAPI
	# « cli-server », pour lequel c'est `opcache.enable` qui décide — et non
	# `opcache.enable_cli`, qu'on croit à tort seul en cause. Avec le réglage
	# par défaut, un fichier réécrit en cours de parcours peut rester invisible
	# deux secondes : le parcours modifie `config/mes_options.php` à la volée,
	# et son changement passait alors purement et simplement à la trappe.
	cd "$SITE" && PHP_CLI_SERVER_WORKERS=4 php -d opcache.revalidate_freq=0 -S "127.0.0.1:$PORT" -t "$SITE" > "$TRAVAIL/serveur.log" 2>&1 &
	SERVEUR=$!
	cd "$RACINE"
	sleep 2
	# Arrêt par PID : un pkill sur le motif tuerait aussi ce script, dont la
	# ligne de commande contient le même texte.
	trap 'kill "$SERVEUR" 2>/dev/null' EXIT
fi

echo "== Installation de SPIP (SQLite)"
cp "$RACINE/tests/integration/aide-install.mjs" "$TRAVAIL/"
cp "$RACINE/tests/integration/scenario.mjs" "$TRAVAIL/"
BASE_URL="$BASE" node "$TRAVAIL/aide-install.mjs" || { echo "installation échouée" >&2; exit 1; }

# Sans compte administrateur, tout le parcours se déroulerait déconnecté et les
# vérifications passeraient sur des pages vides : on le constate tout de suite.
auteurs="$(php -r '$d=new SQLite3(getenv("BDD"));echo (int)$d->querySingle("SELECT count(*) FROM spip_auteurs");' 2>/dev/null)"
if [ "${auteurs:-0}" -lt 1 ]; then
	echo "installation incomplète : aucun compte administrateur créé" >&2
	exit 1
fi

# L'installeur laisse connect.tmp.php : c'est l'étape finale qui le renomme.
[ -f "$SITE/config/connect.tmp.php" ] && cp "$SITE/config/connect.tmp.php" "$SITE/config/connect.php"
rm -rf "$SITE"/tmp/cache/*

echo "== Activation et installation des plugins"
cat > "$SITE/zz-activer.php" <<'PHPEOF'
<?php
use function SpipLeague\Component\Kernel\param;
require_once __DIR__ . '/vendor/autoload.php';
include_once param('spip.dirs.core') . 'inc_version.php';
include_spip('inc/plugin');
include_spip('inc/meta');
header('Content-Type: text/plain; charset=utf-8');
// Les dossiers portent leur version : on les retrouve au glob plutôt que de
// figer un numéro que la prochaine montée de version démentirait.
$dossiers = [];
foreach (['tourdecontrole', 'tourdecontrole_agent'] as $prefixe) {
	foreach ((array) glob(_DIR_PLUGINS . $prefixe . '-*', GLOB_ONLYDIR) as $chemin) {
		$dossiers[] = basename($chemin) . '/';
	}
}
ecrire_plugin_actifs($dossiers, false, 'ajoute');
lire_metas();
plugin_installes_meta();
lire_metas();
$actifs = array_keys(unserialize($GLOBALS['meta']['plugin'] ?? '') ?: []);
echo in_array('TOURDECONTROLE', $actifs, true) && in_array('TOURDECONTROLE_AGENT', $actifs, true)
	? "PLUGINS_ACTIFS\n" : "ECHEC : " . implode(',', $actifs) . "\n";
PHPEOF
# La toute première requête construit les caches de plugins ; la liste des
# plugins actifs n'est visible qu'au passage suivant, exactement comme lorsqu'on
# recharge la page des plugins dans un navigateur. D'où ces tentatives.
active=""
for _ in 1 2 3; do
	if curl -s --noproxy '*' "$BASE/zz-activer.php" | grep -q PLUGINS_ACTIFS; then
		active="oui"
		break
	fi
done
if [ -z "$active" ]; then
	echo "activation des plugins échouée" >&2
	exit 1
fi
echo "== Migration de schéma depuis une version antérieure"
# Les metas de schéma **avant** : elles disent d'où l'on part, et sans elles un
# contrôle qui passe au vert ne prouverait rien — c'est la leçon du test qui
# perd son sujet.
cat > "$SITE/zz-schema.php" <<'PHPEOF'
<?php
use function SpipLeague\Component\Kernel\param;
require_once __DIR__ . '/vendor/autoload.php';
include_once param('spip.dirs.core') . 'inc_version.php';
include_spip('inc/meta');
include_spip('base/abstract_sql');
include_spip('inc/plugin');
include_spip('inc/texte');
include_spip('inc/filtres');
header('Content-Type: text/plain; charset=utf-8');
if (isset($_GET['declarer']) || isset($_GET['migrer'])) {
	// **Déclarer le nouveau dossier d'abord.** `plugin_installes_meta()`
	// parcourt `$GLOBALS['meta']['plugin']` et installe le dossier que la meta
	// nomme : tant qu'elle désigne l'ancien, c'est l'ancienne version qui se
	// réinstalle, et aucune migration ne se joue. Mesuré : le schéma restait à
	// 1.0.13 après la montée, sans la moindre erreur.
	$dossiers = [];
	foreach (['tourdecontrole', 'tourdecontrole_agent'] as $prefixe) {
		foreach ((array) glob(_DIR_PLUGINS . $prefixe . '-*', GLOB_ONLYDIR) as $chemin) {
			$dossiers[] = basename($chemin) . '/';
		}
	}
	ecrire_plugin_actifs($dossiers, false, 'ajoute');
	lire_metas();
}
// En deux requêtes, comme l'activation plus haut : les caches de chargement
// écrits par la déclaration ne sont relus qu'au passage suivant.
if (isset($_GET['migrer'])) {
	ob_start();
	plugin_installes_meta();
	ob_end_clean();
	lire_metas();
}
lire_metas();
$sortie = [];
foreach (['tourdecontrole', 'tourdecontrole_agent'] as $prefixe) {
	$sortie[] = $prefixe . '=' . (string) ($GLOBALS['meta'][$prefixe . '_base_version'] ?? '');
}
// Les colonnes manquantes se dérivent des déclarations, jamais d'une liste
// écrite ici : une liste à la main ne suit pas quand une colonne s'ajoute.
// Deux fichiers, et pas un seul : `dashboard_colonnes_absentes()` vit dans
// `inc/`, mais `dashboard_tables_presentes()` vit dans le fichier de fonctions
// du plugin, celui que SPIP charge tout seul pour les plugins actifs. Le
// premier jet n'incluait que l'`inc/`, et imprimait donc « non » là où il
// fallait lire « je n'ai pas pu poser la question » — une fonction introuvable
// déguisée en base incomplète.
include_spip('inc/dashboard_client');
include_spip('tourdecontrole_fonctions');

if (!function_exists('dashboard_tables_presentes')) {
	$sortie[] = 'tables=fonction_absente';
} else {
	$sortie[] = 'tables=' . (dashboard_tables_presentes() ? 'oui' : 'non');
}

if (!function_exists('dashboard_colonnes_absentes')) {
	$sortie[] = 'colonnes_absentes=fonction_absente';
} else {
	$absentes = [];
	foreach (['spip_dashboard_sites', 'spip_dashboard_plugins', 'spip_dashboard_chantiers'] as $table) {
		foreach ((array) dashboard_colonnes_absentes($table) as $colonne) {
			$absentes[] = $table . '.' . $colonne;
		}
	}
	$sortie[] = 'colonnes_absentes=' . implode(',', $absentes);
}
echo implode("\n", $sortie) . "\nSCHEMA_FIN\n";
PHPEOF

lire_schema() {
	local url="$1" essai sortie
	for essai in 1 2 3; do
		sortie="$(curl -s --noproxy '*' "$url")"
		case "$sortie" in *SCHEMA_FIN*) echo "$sortie"; return 0;; esac
	done
	echo "$sortie"
}

# La marche par candidats. Le plus ancien peut ne plus s'installer sur un SPIP
# récent : on ne le sait qu'ici, SPIP en place. Le critère n'est pas « le
# plugin est actif » — il peut l'être sans que ses tables aient été créées —
# mais **la meta de version de schéma, écrite par l'installation elle-même**.
MIGRATION_DEPART=""
for prefixe in tourdecontrole tourdecontrole_agent; do
	cible="$(cat "$TRAVAIL/schema-cible-$prefixe.txt" 2>/dev/null)"
	retenu=""
	rang=0
	while IFS='|' read -r schema dossier commit; do
		[ -n "$dossier" ] || continue
		rang=$((rang + 1))
		[ "$rang" -gt 6 ] && break
		if [ ! -d "$SITE/plugins/$dossier" ]; then
			git -C "$RACINE" archive "$commit" "plugins/$dossier" | tar -x -C "$SITE"
		fi
		lire_schema "$BASE/zz-activer.php" >/dev/null 2>&1
		curl -s --noproxy '*' "$BASE/zz-activer.php" >/dev/null 2>&1
		lu="$(lire_schema "$BASE/zz-schema.php" | grep -E "^$prefixe=" | cut -d= -f2)"
		if [ "$lu" = "$schema" ]; then
			retenu="$dossier|$schema"
			echo "   $prefixe : retenu $dossier (schéma $schema → $cible)"
			break
		fi
		echo "   $prefixe : $dossier ne s'installe pas ici (meta lue « ${lu:-vide} ») — candidat suivant"
		rm -rf "$SITE/plugins/$dossier"
	done < "$TRAVAIL/candidats-$prefixe.txt"
	if [ -n "$retenu" ]; then
		MIGRATION_DEPART="$MIGRATION_DEPART$prefixe=${retenu%|*}:${retenu#*|}:$cible "
	else
		# Deux situations que rien ne distingue si on les nomme pareil, et la
		# confusion coûte à celui qui relira le rapport dans six mois : la
		# liste était **vide** — aucune version n'a jamais déclaré d'autre
		# schéma —, ou elle ne l'était pas et **aucun candidat n'a tenu**. On
		# repart de la version du jour dans les deux cas, mais on le dit
		# autrement. Ce qu'on ne distingue pas, on ne le nomme pas.
		cp -a "$RACINE"/plugins/$prefixe-* "$SITE/plugins/" 2>/dev/null
		MIGRATION_DEPART="$MIGRATION_DEPART$prefixe=::$cible "
		if [ "$rang" -eq 0 ]; then
			echo "   $prefixe : aucune version à schéma plus ancien dans l’historique — rien à jouer"
		else
			echo "   $prefixe : $rang candidat(s) essayé(s), aucun installable — rien à jouer"
		fi
	fi
done

MIGRATION_AVANT="$(lire_schema "$BASE/zz-schema.php" | grep -E '^tourdecontrole' | tr '\n' ' ')"
echo "   avant : $MIGRATION_AVANT"
# Le nombre de branches que la montée va traverser, lu dans les déclarations.
MIGRATION_BRANCHES=""
for entree in $MIGRATION_DEPART; do
	prefixe="${entree%%=*}"; reste="${entree#*=}"
	depart="$(echo "$reste" | cut -d: -f2)"; cible="$(echo "$reste" | cut -d: -f3)"
	fichier="$RACINE/plugins/$(basename "$(ls -d "$RACINE"/plugins/$prefixe-* | sort -V | tail -1)")/${prefixe}_administrations.php"
	n=0
	[ -n "$depart" ] && n="$(branches_traversees "$fichier" "$depart" "$cible")"
	MIGRATION_BRANCHES="$MIGRATION_BRANCHES$prefixe=$n "
	echo "   $prefixe : $n branche(s) de migration à traverser"
done
export MIGRATION_BRANCHES

# La version du jour arrive **à côté** de l'ancienne, comme le veut la
# convention des dossiers versionnés, et SPIP retient la plus élevée.
cp -a "$RACINE"/plugins/tourdecontrole-* "$RACINE"/plugins/tourdecontrole_agent-* "$SITE/plugins/"
chmod -R 777 "$SITE/plugins" 2>/dev/null

lire_schema "$BASE/zz-schema.php?declarer=1" >/dev/null
MIGRATION_APRES="$(lire_schema "$BASE/zz-schema.php?migrer=1")"
echo "   après : $(echo "$MIGRATION_APRES" | grep -E '^tourdecontrole' | tr '\n' ' ')"
echo "   base  : $(echo "$MIGRATION_APRES" | grep -E '^tables=|^colonnes_absentes=' | tr '\n' ' ')"

export MIGRATION_DEPART
export MIGRATION_SCHEMA_AVANT="$MIGRATION_AVANT"
export MIGRATION_SCHEMA_APRES="$(echo "$MIGRATION_APRES" | grep -E '^tourdecontrole' | tr '\n' ' ')"
export MIGRATION_TABLES="$(echo "$MIGRATION_APRES" | grep -E '^tables=' | cut -d= -f2)"
export MIGRATION_COLONNES="$(echo "$MIGRATION_APRES" | grep -E '^colonnes_absentes=' | cut -d= -f2)"

# Le ménage : on retire les anciens dossiers et on **déclare les nouveaux dans
# le même geste**. Les retirer sans déclarer laisserait la meta désigner un
# dossier disparu, c'est-à-dire exactement la panne que ce dépôt a déjà payée.
for entree in $MIGRATION_DEPART; do
	ancien="${entree#*=}"; ancien="${ancien%%:*}"
	[ -n "$ancien" ] && rm -rf "$SITE/plugins/$ancien"
done
curl -s --noproxy '*' "$BASE/zz-activer.php" >/dev/null || true
curl -s --noproxy '*' "$BASE/zz-activer.php" | grep -q PLUGINS_ACTIFS || {
	echo "les plugins ne sont plus actifs après la migration" >&2
	exit 1
}
rm -f "$SITE/zz-schema.php"

rm -f "$SITE/zz-activer.php"

echo "== Plugin de test et dépôt local (pour la mise à jour)"
mkdir -p "$SITE/plugins/zzztest" "$SITE/zzztest-archives"
cat > "$SITE/plugins/zzztest/paquet.xml" <<'XMLEOF'
<paquet prefix="zzztest" categorie="outil" version="1.0.0" etat="test" compatibilite="[4.1.0;4.*]">
	<nom>Plugin de test</nom>
	<auteur>Test</auteur>
	<licence>GPL 3</licence>
</paquet>
XMLEOF
echo 'VERSION 1.0.0' > "$SITE/plugins/zzztest/marqueur.txt"
# La version 1.0.1, servie en zip par le serveur local
rm -rf "$TRAVAIL/paquet"; mkdir -p "$TRAVAIL/paquet/zzztest"
sed 's/version="1.0.0"/version="1.0.1"/' "$SITE/plugins/zzztest/paquet.xml" > "$TRAVAIL/paquet/zzztest/paquet.xml"
echo 'VERSION 1.0.1' > "$TRAVAIL/paquet/zzztest/marqueur.txt"
(cd "$TRAVAIL/paquet" && zip -qr "$SITE/zzztest-archives/zzztest.zip" zzztest)
# Une version de l'agent plus récente d'un cran, pour la mise à jour de l'agent
# sur tout le parc. Le code est celui du dépôt, à l'identique : seule la version
# du paquet.xml change. L'agent déployé est donc fonctionnellement le même — ce
# qu'on veut éprouver ici, c'est qu'un plugin puisse se remplacer lui-même
# pendant qu'il répond, pas qu'un nouveau code fonctionne.
dossier_agent="$(basename "$(ls -d "$RACINE"/plugins/tourdecontrole_agent-* | sort -V | tail -1)")"
version_agent="${dossier_agent#tourdecontrole_agent-}"
version_agent_suivante="$(echo "$version_agent" | awk -F. '{print $1"."$2"."$3+1}')"
rm -rf "$TRAVAIL/agent"; mkdir -p "$TRAVAIL/agent"
cp -r "$RACINE/plugins/$dossier_agent" "$TRAVAIL/agent/tourdecontrole_agent"
sed -i "s/version=\"$version_agent\"/version=\"$version_agent_suivante\"/" \
	"$TRAVAIL/agent/tourdecontrole_agent/paquet.xml"
(cd "$TRAVAIL/agent" && zip -qr "$SITE/zzztest-archives/tourdecontrole_agent.zip" tourdecontrole_agent)

# Le catalogue du dépôt, au format que SVP sait lire : c'est lui qu'il relira, et
# c'est de lui qu'il tirera la version disponible. L'écrire à la main en base
# aurait testé notre SQL, pas la chaîne réelle.
taille_zip="$(stat -c%s "$SITE/zzztest-archives/zzztest.zip")"
taille_zip_agent="$(stat -c%s "$SITE/zzztest-archives/tourdecontrole_agent.zip")"
cat > "$SITE/zzztest-archives/paquets.xml" <<XMLEOF
<?xml version="1.0" encoding="utf-8"?>
<depot>
	<titre>Dépôt de test</titre>
	<type>http</type>
	<url_archives>$BASE/zzztest-archives</url_archives>
</depot>
<archives>
	<archive dtd="paquet">
		<zip>
			<file>zzztest.zip</file>
			<size>$taille_zip</size>
			<date>$(date '+%s')</date>
			<last_commit>$(date '+%Y-%m-%d %H:%M:%S')</last_commit>
			<source>auto/zzztest/v1.0.1/</source>
		</zip>
		<paquet prefix="zzztest" categorie="outil" version="1.0.1" etat="test" compatibilite="[4.1.0;4.*]">
			<nom>Plugin de test</nom>
			<auteur>Test</auteur>
			<licence>GPL 3</licence>
		</paquet>
	</archive>
</archives>
XMLEOF

# Un second catalogue, celui-là annonçant aussi l'agent. Il n'est pas servi tout
# de suite : le parcours vérifie d'abord qu'un parc entièrement à jour n'affiche
# plus rien à mettre à jour, ce qu'une version d'agent en attente démentirait.
# Le scénario le mettra en place au moment voulu, et fera relire le dépôt — soit
# exactement ce qui se passe quand une nouvelle version paraît.
head -n -1 "$SITE/zzztest-archives/paquets.xml" > "$SITE/zzztest-archives/paquets-agent.xml"
cat >> "$SITE/zzztest-archives/paquets-agent.xml" <<XMLEOF
	<archive dtd="paquet">
		<zip>
			<file>tourdecontrole_agent.zip</file>
			<size>$taille_zip_agent</size>
			<date>$(date '+%s')</date>
			<last_commit>$(date '+%Y-%m-%d %H:%M:%S')</last_commit>
			<source>auto/tourdecontrole_agent/v$version_agent_suivante/</source>
		</zip>
		<paquet prefix="tourdecontrole_agent" categorie="outil" version="$version_agent_suivante" etat="stable" compatibilite="[4.1.0;4.*]">
			<nom>Agent du tableau de bord</nom>
			<auteur>Test</auteur>
			<licence>GPL 3</licence>
		</paquet>
	</archive>
</archives>
XMLEOF
# Le site de test sert ses archives en http sur la boucle locale.
cat > "$SITE/config/mes_options.php" <<'OPTEOF'
<?php
define('_DASHAGENT_ARCHIVES_HTTP', true);
OPTEOF

cat > "$SITE/zz-depot.php" <<'PHPEOF'
<?php
use function SpipLeague\Component\Kernel\param;
require_once __DIR__ . '/vendor/autoload.php';
include_once param('spip.dirs.core') . 'inc_version.php';
include_spip('inc/plugin');
include_spip('inc/meta');
header('Content-Type: text/plain; charset=utf-8');
ecrire_plugin_actifs(['zzztest/'], false, 'ajoute');
lire_metas();
plugin_installes_meta();
lire_metas();
sql_delete('spip_depots', 'titre = ' . sql_quote('Dépôt de test'));
$id_depot = sql_insertq('spip_depots', ['titre' => 'Dépôt de test', 'type' => 'http',
	'url_archives' => url_de_base() . 'zzztest-archives',
	'xml_paquets' => url_de_base() . 'zzztest-archives/paquets.xml']);

// C'est SVP qui lit le catalogue et en tire les paquets distants : écrire nous-
// mêmes la ligne en base testerait notre SQL, pas la chaîne que le tableau de
// bord déclenchera à distance.
include_spip('inc/svp_depoter_distant');
$lu = svp_actualiser_depot($id_depot);

// Puis les plugins présents sur le disque, et la mise à jour constatée : sans
// ces deux passes, SVP n'a pas de paquet local pour ZZZTEST et l'agent
// retomberait sur le déploiement d'archive.
include_spip('inc/svp_depoter_local');
svp_actualiser_paquets_locaux();
svp_actualiser_maj_version();

$local = sql_fetsel(['pa.version', 'pa.maj_version'], ['spip_paquets AS pa', 'spip_plugins AS pl'],
	['pa.id_plugin = pl.id_plugin', 'pa.id_depot = 0', 'pl.prefixe = ' . sql_quote('ZZZTEST')]);
$actifs = array_keys(unserialize($GLOBALS['meta']['plugin'] ?? '') ?: []);
if (!$lu) {
	echo "ECHEC : catalogue du dépôt de test illisible par SVP\n";
} elseif (!in_array('ZZZTEST', $actifs, true)) {
	echo "ECHEC : zzztest inactif\n";
} elseif (!$local) {
	echo "ECHEC : aucun paquet local SVP pour zzztest\n";
} elseif (!$local['maj_version']) {
	echo "ECHEC : SVP n'annonce pas de mise à jour pour zzztest\n";
} else {
	echo "DEPOT_PRET\n";
}
PHPEOF
curl -s --noproxy '*' -o /dev/null "$BASE/spip.php"
# Comme pour l'activation initiale : la liste des plugins actifs n'est visible
# qu'au passage suivant celui qui l'a recalculée.
depot=""
for _ in 1 2 3; do
	if curl -s --noproxy '*' "$BASE/zz-depot.php" | grep -q DEPOT_PRET; then
		depot="oui"
		break
	fi
done
if [ -z "$depot" ]; then
	echo "dépôt de test non créé, ou plugin de test inactif" >&2
	exit 1
fi
rm -f "$SITE/zz-depot.php"

echo "== Archive de core factice (pour la mise à jour du noyau)"
# L'archive officielle est réutilisée telle quelle, avec deux retouches : la
# version de branche annoncée, et un témoin dans ecrire/ qui prouve que ce sont
# bien les fichiers de l'archive qui sont arrivés sur le site. Le contenu reste
# celui d'un SPIP valide, donc le site fonctionne encore après le remplacement.
mkdir -p "$SITE/core-archives"
# Le nom porte volontairement une capitale, alors que le nom de repli du
# tableau de bord est en minuscules : la mise à jour du core ne peut donc
# aboutir que s'il a bien relevé le nom exact dans l'index du dépôt, au lieu
# de le fabriquer. Un système de fichiers sensible à la casse fait le reste.
cp "$ZIP" "$SITE/core-archives/SPIP-v$CORE_CIBLE.zip"

# Le schéma annoncé doit dépasser celui de l'archive installée, sans quoi la
# migration refuse de jouer. SPIP écrit cette valeur avec des séparateurs de
# chiffres — `$spip_version_base = 2026_09_24_00;` —, qu'il faut retirer avant
# de compter : une lecture naïve rendrait « 2026 ».
if [ -z "$BASE_CIBLE" ]; then
	BASE_CIBLE="$(php -r '
		$src = (string) @file_get_contents($argv[1]);
		if (!preg_match("/\\\$spip_version_base\s*=\s*([0-9_]+)/", $src, $m)) {
			fwrite(STDERR, "version de schema introuvable dans " . $argv[1] . "\n");
			exit(1);
		}
		echo (int) str_replace("_", "", $m[1]) + 1;
	' "$SITE/ecrire/inc_version.php")" || { echo "version de schéma du core illisible" >&2; exit 1; }
fi
# La branche de l'archive installée, relevée avant que la mise à jour ne
# remplace ce fichier : le scénario en a besoin pour vérifier la transition que
# le journal annonce, et la lire dans ce journal ne prouverait rien.
CORE_DEPART="$(php -r '
	$src = (string) @file_get_contents($argv[1]);
	echo preg_match("/\\\$spip_version_branche\s*=\s*[\x27\"]([^\x27\"]+)/", $src, $m) ? $m[1] : "";
' "$SITE/ecrire/inc_version.php")"
[ -n "$CORE_DEPART" ] || { echo "branche du core installé illisible" >&2; exit 1; }

echo "== Faux core : branche $CORE_CIBLE, schéma $BASE_CIBLE, départ $CORE_DEPART"

php "$RACINE/tests/integration/preparer-core.php" "$SITE/core-archives/SPIP-v$CORE_CIBLE.zip" "$CORE_CIBLE" "$BASE_CIBLE" \
	|| { echo "archive de core non préparée" >&2; exit 1; }

# L'annuaire des versions, servi en local aux deux formats que publie spip.net.
# Deux fichiers et non un : le format 3 ne liste pas toutes les branches que le
# format 2 publie, et un jeu d'essai qui servirait la même charge aux deux
# adresses ne prouverait rien de la fusion. Le répertoire porte donc un fichier
# « 3 » et un index, aux adresses exactes que la tour construit.
mkdir -p "$SITE/versions-api"
cat > "$SITE/versions-api/3" <<JSON
{"api":3,"versions":{
"dev":{"url":"$BASE/core-archives/spip-master.zip","php":["8.4"]},
"$CORE_CIBLE":{"url":"$BASE/core-archives/SPIP-v$CORE_CIBLE.zip","php":["7.4","8.0","8.1","8.2","8.3","8.4","8.5"],
"ram":134217728,"freespace":157286400,"sha256":"$(php -r 'echo hash_file("sha256", $argv[1]);' "$SITE/core-archives/SPIP-v$CORE_CIBLE.zip")"}
}}
JSON
# Le format 2 publie en plus une branche 4.1, que le format 3 ignore — le cas
# réel : un site d'une branche ancienne ne doit pas devenir invisible.
cat > "$SITE/versions-api/index.php" <<'JSON'
<?php
header('Content-Type: application/json');
echo json_encode([
	'api' => 2,
	'versions' => [
		'dev'    => 'spip/dev/spip-master.zip',
		'4.1.20' => 'spip/archives/spip-v4.1.20.zip',
	],
	'default_branch' => '4.4',
	'requirements' => ['php' => ['4.4' => '7.4.0', '4.1' => '7.3.0']],
	'digests' => ['4.1.20' => ['sha1' => '05fecbf918f889526e6ab22a86d0ae838b57f83b']],
]);
JSON

# Témoins dans les répertoires que la mise à jour ne doit jamais toucher.
for garde in config IMG local squelettes plugins; do
	mkdir -p "$SITE/$garde"
	echo "temoin-$garde" > "$SITE/$garde/temoin-dashboard.txt"
done

# Le plugin SPIP WAF n'est pas livré ici — c'est une contribution tierce, et le
# dépôt n'a pas à en porter une copie. Quand on lui en donne une, le parcours
# vérifie aussi l'onglet qui lit son tableau de bord ; sinon il le saute et le
# dit. Usage : WAF_ZIP=/chemin/waf-vX.Y.Z.zip tests/integration/executer.sh …
if [ -n "${WAF_ZIP:-}" ] && [ -f "$WAF_ZIP" ]; then
	echo "== Installation du plugin SPIP WAF"
	unzip -qo "$WAF_ZIP" -d "$SITE/plugins"
	dossier_waf="$(find "$SITE/plugins" -maxdepth 1 -name 'waf*' -type d | head -1)"
	cat > "$SITE/zz-waf.php" <<'PHPEOF'
<?php
use function SpipLeague\Component\Kernel\param;
require_once __DIR__ . '/vendor/autoload.php';
include_once param('spip.dirs.core') . 'inc_version.php';
include_spip('inc/plugin');
include_spip('inc/meta');
include_spip('base/create');
include_spip('base/abstract_sql');
header('Content-Type: text/plain; charset=utf-8');
$dossiers = [];
foreach ((array) glob(_DIR_PLUGINS . 'waf*', GLOB_ONLYDIR) as $chemin) {
	$dossiers[] = basename($chemin) . '/';
}
ecrire_plugin_actifs($dossiers, false, 'ajoute');
lire_metas();
plugin_installes_meta();
lire_metas();
// La table n'est créée qu'une fois le registre des tables peuplé : le premier
// passage active le plugin, le second seulement peut la créer.
maj_tables(['spip_waf_events']);
$tables = (array) sql_alltable('%');
echo in_array('spip_waf_events', $tables, true) ? "WAF_PRET\n" : "WAF_INCOMPLET\n";
PHPEOF
	for _ in 1 2 3; do
		curl -s --noproxy '*' "$BASE/zz-waf.php" | grep -q WAF_PRET && break
	done
	rm -f "$SITE/zz-waf.php"
	echo "   plugin WAF : ${dossier_waf:-?}"
fi

echo "== Parcours fonctionnel"
BASE_URL="$BASE" SITE_DIR="$SITE" TRAVAIL_DIR="$TRAVAIL" CORE_CIBLE="$CORE_CIBLE" BASE_CIBLE="$BASE_CIBLE" CORE_DEPART="$CORE_DEPART" AGENT_CIBLE="$version_agent_suivante" node "$TRAVAIL/scenario.mjs"
CODE=$?

echo
echo "Site laissé en place pour inspection : $SITE"
exit $CODE

<?php
/**
 * Mises à jour pilotées à distance : plugins et core SPIP.
 *
 * Principe directeur : on ne détruit jamais l'existant avant d'avoir la
 * nouvelle version validée sur le disque, et le remplacement se fait par
 * `rename()` — atomique, et sans arracher sous les pieds de PHP des fichiers
 * qu'il est en train d'inclure.
 *
 * @package SPIP\Dashagent\Inc
 */

if (!defined('_ECRIRE_INC_VERSION')) {
	return;
}

/**
 * Répertoires jamais remplacés par une mise à jour du core : ils contiennent
 * les données et la configuration propres au site.
 *
 * @return array
 */
function dashagent_core_intouchables() {
	return ['config', 'IMG', 'local', 'tmp', 'plugins', 'squelettes', 'lib', 'extensions', 'sites'];
}

/**
 * Répertoires et fichiers constituant le core, remplaçables lors d'une mise à jour.
 *
 * @return array
 */
function dashagent_core_remplacables() {
	return [
		'ecrire', 'prive', 'squelettes-dist', 'plugins-dist',
		'spip.php', 'index.php', 'htaccess.txt', 'favicon.ico', 'composer.json', 'composer.lock',
	];
}

/* -------------------------------------------------------------------------- */
/* Plugins                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Retourne la description d'un plugin actif, ou null.
 *
 * @param string $prefixe
 * @return array|null
 */
function dashagent_plugin_actif($prefixe) {
	include_spip('inc/dashagent_infos');

	$prefixe = strtoupper((string) $prefixe);
	foreach (dashagent_infos_plugins() as $plugin) {
		if ($plugin['prefixe'] === $prefixe) {
			return $plugin;
		}
	}

	return null;
}

/**
 * Le dossier qui porte réellement un préfixe, cherché **sur le disque**.
 *
 * `dashagent_plugin_actif()` ne sert pas ici : elle lit la liste des plugins
 * actifs, c'est-à-dire la meta — précisément ce qui est faux quand on en a
 * besoin.
 *
 * Le cas, mesuré en production : SVP remplace `plugins/auto/<prefixe>/v1.0.27`
 * par `v1.0.28` et **efface l'ancien**. La meta désigne encore l'ancien, et
 * `ecrire_plugin_actifs(…, 'ajoute')` reconstruit sa liste depuis elle en
 * écartant tout dossier absent (`is_plugin_dir()`) : le plugin est **désactivé
 * par son propre changement de nom**. Pour l'agent, c'est le site qui sort du
 * parc, puisque plus rien ne répond.
 *
 * On va donc le chercher là où il est, et on ne croit pas le nom du dossier :
 * c'est son `paquet.xml` qui dit quel préfixe il porte. Deux endroits, parce
 * qu'il y a deux installateurs — `auto/<prefixe>/v*` pour SVP, un dossier plat
 * pour le nôtre.
 *
 * @param string $prefixe
 * @return string Chemin relatif à `_DIR_PLUGINS`, chaîne vide si introuvable
 */
function dashagent_dossier_du_prefixe($prefixe) {
	$prefixe = strtoupper(trim((string) $prefixe));
	if ($prefixe === '') {
		return '';
	}

	$racine = defined('_DIR_PLUGINS') ? _DIR_PLUGINS : 'plugins/';
	$motifs = [
		$racine . 'auto/' . strtolower($prefixe) . '/*',
		$racine . '*',
	];

	$candidats = [];
	foreach ($motifs as $motif) {
		foreach ((array) glob($motif, GLOB_ONLYDIR) as $chemin) {
			$controle = dashagent_verifier_archive_plugin($chemin, $prefixe);
			if (empty($controle['ok'])) {
				continue;
			}
			$relatif = ltrim(substr($chemin, strlen($racine)), '/');
			if ($relatif !== '') {
				$candidats[$relatif] = (string) $controle['version'];
			}
		}
	}

	return dashagent_dossier_retenu($candidats);
}

/**
 * Lequel de ces dossiers SPIP retiendra, et donc lequel déclarer.
 *
 * Pure, et c'est là qu'est la règle : **SPIP retient la version la plus
 * élevée** quand deux dossiers déclarent le même préfixe
 * (`plugin_valide_resume()`). Déclarer l'autre ferait cohabiter deux avis, et
 * c'est le plus élevé qui gagnerait de toute façon — autant le dire soi-même,
 * pour que la meta et le disque racontent la même histoire.
 *
 * `version_compare()` et non une comparaison de chaînes : « 1.0.9 » est
 * supérieur à « 1.0.10 » dans l'ordre alphabétique, et le parc porte justement
 * des numéros à deux chiffres.
 *
 * @param array<string, string> $candidats Dossier relatif => version déclarée
 * @return string
 */
function dashagent_dossier_retenu($candidats) {
	// Pas de `(array)` sur l'argument : convertir une chaîne donne un tableau
	// à clef entière, dont la clef `0` deviendrait un nom de dossier. Le
	// contrôle unitaire l'a trouvé — un dossier fabriqué qu'on aurait déclaré
	// à SPIP, pour désactiver le plugin qu'on voulait sauver.
	if (!is_array($candidats)) {
		return '';
	}

	$retenu = '';
	$haute  = '';

	foreach ($candidats as $dossier => $version) {
		// Une clef entière n'est pas un chemin : PHP ne convertit en entier que
		// les clefs purement numériques, et aucun de nos dossiers ne l'est.
		if (!is_string($dossier)) {
			continue;
		}
		$version = trim((string) $version);
		if ($dossier === '') {
			continue;
		}
		if ($retenu === '' || ($version !== '' && version_compare($version, $haute, '>'))) {
			$retenu = $dossier;
			$haute  = $version;
		}
	}

	return $retenu;
}

/**
 * Analyse ce qu'il est possible de faire pour mettre à jour un plugin.
 *
 * @param array $args {prefixe}
 * @return array
 */
function dashagent_plugin_preflight($args) {
	include_spip('inc/dashagent_fs');

	$plugin = dashagent_plugin_actif($args['prefixe'] ?? '');
	if (!$plugin) {
		return ['ok' => false, 'erreur' => 'Plugin inconnu ou inactif sur ce site'];
	}
	if ($plugin['distribue']) {
		return ['ok' => false, 'erreur' => 'Plugin distribué avec le core : il se met à jour avec SPIP', 'plugin' => $plugin];
	}

	$strategies = [];
	if (dashagent_exec_disponible() && $plugin['source'] === 'git') {
		$strategies[] = 'git';
	}
	if (class_exists('ZipArchive')) {
		$strategies[] = 'zip';
	}

	return [
		'ok'          => (bool) $strategies,
		'erreur'      => $strategies ? '' : 'Aucune stratégie de mise à jour disponible (ni git utilisable, ni extension zip)',
		'plugin'      => $plugin,
		'strategies'  => $strategies,
		'inscriptible' => is_writable($plugin['chemin']) && is_writable(dirname(rtrim($plugin['chemin'], '/'))),
		'archive_svp' => dashagent_plugin_url_svp($plugin['prefixe'], $diagnostic_svp),
		'diagnostic_svp' => $diagnostic_svp,
	];
}

/**
 * Met à jour un plugin.
 *
 * @param array $args
 *     - string `prefixe` (obligatoire)
 *     - string `url_archive` : ZIP https à déployer (prioritaire)
 *     - string `sha256` : empreinte attendue de l'archive
 *     - string `strategie` : git|zip, sinon déduite
 * @return array
 */
function dashagent_plugin_maj($args) {
	$preflight = dashagent_plugin_preflight($args);
	if (empty($preflight['ok'])) {
		return ['ok' => false, 'erreur' => $preflight['erreur'], 'preflight' => $preflight];
	}

	$plugin    = $preflight['plugin'];
	$strategie = (string) ($args['strategie'] ?? '');
	$url       = (string) ($args['url_archive'] ?? '');

	if ($strategie === '') {
		if ($url !== '') {
			$strategie = 'zip';
		} elseif (in_array('git', $preflight['strategies'], true)) {
			$strategie = 'git';
		} else {
			$url = (string) $preflight['archive_svp'];
			$diagnostic = $preflight['diagnostic_svp'] ?? [];
			$strategie = 'zip';
		}
	}

	if ($strategie === 'git') {
		$resultat = dashagent_plugin_maj_git($plugin);
	} elseif ($strategie === 'zip') {
		if ($url === '') {
			$diag = $diagnostic ?? [];
			$detail = 'aucun paquet distant pour ce préfixe dans les dépôts SVP du site';
			if (!empty($diag['paquets_distants'])) {
				$detail = $diag['paquets_distants'] . ' paquet(s) distant(s) trouvé(s), mais '
					. ($diag['sans_nom_archive'] ? $diag['sans_nom_archive'] . ' sans nom d’archive' : '')
					. ($diag['sans_nom_archive'] && $diag['sans_conteneur_archives'] ? ' et ' : '')
					. ($diag['sans_conteneur_archives'] ? $diag['sans_conteneur_archives'] . ' dont le dépôt n’a pas d’URL d’archives' : '')
					. ' — relancez la mise à jour des dépôts dans SVP';
			}

			return ['ok' => false, 'erreur' => 'Aucune URL d’archive : ' . $detail];
		}
		$resultat = dashagent_plugin_maj_zip($plugin, $url, (string) ($args['sha256'] ?? ''));
	} else {
		return ['ok' => false, 'erreur' => 'Stratégie inconnue : ' . $strategie];
	}

	if (!empty($resultat['ok'])) {
		// Le plugin a changé de dossier : sans le lui dire, SPIP ne retrouve
		// plus celui qu'il avait noté comme actif et désactive le plugin.
		$declare = [];
		if (!empty($resultat['dossier_relatif']) && $resultat['dossier_relatif'] !== $plugin['dossier']) {
			$declare = [$plugin['prefixe'] => $resultat['dossier_relatif']];
		}
		$resultat['post'] = dashagent_apres_maj($declare);

		// La liste des plugins vient d'être réécrite en base : sans relecture,
		// $GLOBALS['meta'] garde l'état d'avant la mise à jour et la version
		// constatée serait celle de départ.
		include_spip('inc/meta');
		if (function_exists('lire_metas')) {
			lire_metas();
		}

		$apres = dashagent_plugin_actif($plugin['prefixe']);
		$resultat['version_avant'] = $plugin['version'];
		$resultat['version_apres'] = $apres['version'] ?? null;
	}
	$resultat['strategie'] = $strategie;
	if ($url !== '') {
		$resultat['url_archive'] = $url;
	}

	return $resultat;
}

/**
 * Mise à jour par `git pull --ff-only`.
 *
 * @param array $plugin
 * @return array
 */
function dashagent_plugin_maj_git($plugin) {
	$dir = escapeshellarg(rtrim($plugin['chemin'], '/'));
	$sortie = [];
	$code = 0;

	@exec('git -C ' . $dir . ' fetch --quiet 2>&1', $sortie, $code);
	if ($code !== 0) {
		return ['ok' => false, 'erreur' => 'git fetch a échoué', 'sortie' => $sortie];
	}

	$sortie = [];
	@exec('git -C ' . $dir . ' pull --ff-only 2>&1', $sortie, $code);
	if ($code !== 0) {
		return ['ok' => false, 'erreur' => 'git pull --ff-only a échoué (dépôt modifié localement ?)', 'sortie' => $sortie];
	}

	return ['ok' => true, 'erreur' => '', 'sortie' => $sortie];
}

/**
 * Mise à jour par déploiement d'une archive ZIP.
 *
 * @param array $plugin
 * @param string $url
 * @param string $sha256
 * @return array
 */
function dashagent_plugin_maj_zip($plugin, $url, $sha256 = '') {
	include_spip('inc/dashagent');
	include_spip('inc/dashagent_fs');

	$travail = dashagent_dir_travail();
	if (!$travail) {
		return ['ok' => false, 'erreur' => 'Répertoire de travail indisponible'];
	}

	$jeton   = bin2hex(random_bytes(6));
	$archive = $travail . 'plugin-' . $jeton . '.zip';
	$extrait = $travail . 'plugin-' . $jeton . '/';

	$dl = dashagent_telecharger($url, $archive);
	if (!$dl['ok']) {
		return ['ok' => false, 'erreur' => $dl['erreur']];
	}

	if ($sha256 !== '' && !hash_equals(strtolower($sha256), hash_file('sha256', $archive))) {
		@unlink($archive);

		return ['ok' => false, 'erreur' => 'Empreinte SHA-256 de l’archive non conforme'];
	}

	$unzip = dashagent_dezipper($archive, $extrait);
	@unlink($archive);
	if (!$unzip['ok']) {
		dashagent_supprimer_repertoire($extrait, true);

		return ['ok' => false, 'erreur' => $unzip['erreur']];
	}

	$controle = dashagent_verifier_archive_plugin($unzip['racine'], $plugin['prefixe']);
	if (!$controle['ok']) {
		dashagent_supprimer_repertoire($extrait, true);

		return ['ok' => false, 'erreur' => $controle['erreur']];
	}

	$ancien  = rtrim($plugin['chemin'], '/');
	$cible   = dashagent_dossier_versionne($ancien, $plugin['version'], $controle['version']);
	$echange = dashagent_installer_a_cote($ancien, $cible, $unzip['racine']);
	dashagent_supprimer_repertoire($extrait, true);

	if (!$echange['ok']) {
		return ['ok' => false, 'erreur' => $echange['erreur']];
	}

	return [
		'ok'              => true,
		'erreur'          => '',
		'version_archive' => $controle['version'],
		'sauvegarde'      => $echange['sauvegarde'],
		'dossier_avant'   => basename($ancien),
		'dossier'         => $echange['dossier'],
		'dossier_relatif' => dashagent_dossier_relatif($plugin['dossier'], $echange['dossier']),
	];
}

/**
 * Vérifie qu'une archive extraite est bien le plugin attendu.
 *
 * Sans ce contrôle, une URL d'archive erronée écraserait un plugin par un autre.
 *
 * @param string $racine
 * @param string $prefixe
 * @return array{ok: bool, erreur: string, version: string}
 */
function dashagent_verifier_archive_plugin($racine, $prefixe) {
	$paquet = rtrim($racine, '/') . '/paquet.xml';
	if (!is_file($paquet)) {
		return ['ok' => false, 'erreur' => 'Archive invalide : paquet.xml absent', 'version' => ''];
	}
	$xml = file_get_contents($paquet);
	if (!preg_match('/prefix\s*=\s*"([^"]+)"/i', $xml, $m)) {
		return ['ok' => false, 'erreur' => 'Archive invalide : préfixe illisible', 'version' => ''];
	}
	if (strtoupper($m[1]) !== strtoupper($prefixe)) {
		return ['ok' => false, 'erreur' => 'Archive incohérente : préfixe ' . $m[1] . ' au lieu de ' . $prefixe, 'version' => ''];
	}
	// Ce numéro sert ensuite à nommer un répertoire : il vient du `paquet.xml`
	// d'une archive téléchargée, donc d'ailleurs. Un `version="../.."` n'aurait
	// aucune chance d'aboutir — les composants intermédiaires n'existent pas —
	// mais on ne laisse pas une valeur étrangère approcher un chemin sans la
	// borner d'abord.
	$version = preg_match('/\sversion\s*=\s*"([^"]+)"/i', $xml, $v) ? trim($v[1]) : '';
	if ($version !== '' && !preg_match('/^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/', $version)) {
		return ['ok' => false, 'erreur' => 'Archive invalide : numéro de version inexploitable', 'version' => ''];
	}

	return ['ok' => true, 'erreur' => '', 'version' => $version];
}

/**
 * Où déposer une nouvelle version d'un plugin.
 *
 * Le dossier n'est pas réutilisé : la nouvelle version s'installe à côté, dans
 * un dossier qui porte son propre numéro. Autrement `saisies/v6.3.4`
 * contiendrait la 6.3.6, et plus rien sur le disque ne dirait la vérité.
 *
 * La convention du site est respectée plutôt qu'imposée : si le nom actuel
 * porte l'ancien numéro, sous quelque forme que ce soit (`v6.3.4`, `-6.3.4`,
 * `_6.3.4`), il est remplacé sur place ; sinon le numéro est ajouté à la fin.
 *
 * @param string $chemin Répertoire actuel du plugin
 * @param string $version_avant
 * @param string $version_apres
 * @return string Chemin du répertoire à créer
 */
function dashagent_dossier_versionne($chemin, $version_avant, $version_apres) {
	$chemin = rtrim((string) $chemin, '/');
	$parent = dirname($chemin);
	$nom    = basename($chemin);
	$version_apres = trim((string) $version_apres);

	if ($version_apres === '') {
		return $chemin;
	}

	$version_avant = trim((string) $version_avant);
	if ($version_avant !== '' && strpos($nom, $version_avant) !== false) {
		$nouveau = str_replace($version_avant, $version_apres, $nom);
	} elseif (preg_match('/^(.*?)([-_]?v?)(\d+(?:\.\d+)+)$/', $nom, $m)) {
		// Un numéro déjà là sous une autre forme est remplacé en gardant ce qui
		// l'annonce : `v6.3.4` reste un `v…`, `nom-6.3.4` reste un `nom-…`.
		$nouveau = $m[1] . $m[2] . $version_apres;
	} else {
		// Rien qui ressemble à un numéro : on l'ajoute, avec le tiret
		// qu'emploient les archives de SPIP.
		$nouveau = $nom . '-' . $version_apres;
	}

	// Un nom vide ou réduit à des séparateurs rendrait le chemin inutilisable.
	// Un nom qui porte un séparateur, lui, ferait sortir du répertoire des
	// plugins : le numéro de version vient d'une archive, il n'a rien à décider
	// de l'endroit où l'on écrit.
	$nouveau = trim($nouveau, '/');
	if ($nouveau === '' || $nouveau === '.' || $nouveau === '..') {
		return $chemin;
	}
	if (strpbrk($nouveau, "/\\\0") !== false || strpos($nouveau, '..') !== false) {
		return $chemin;
	}

	return $parent . '/' . $nouveau;
}

/**
 * Le chemin du nouveau dossier tel que SPIP le nomme : relatif à `plugins/`.
 *
 * C'est sous cette forme que la liste des plugins actifs est tenue ; sans elle,
 * SPIP ne retrouverait pas le plugin après le changement de nom et le
 * désactiverait.
 *
 * @param string $dossier_avant Chemin relatif actuel, p. ex. `auto/saisies/v6.3.4`
 * @param string $nom_apres Nom du nouveau dossier, sans son chemin
 * @return string
 */
function dashagent_dossier_relatif($dossier_avant, $nom_apres) {
	$nom_apres = trim((string) $nom_apres, '/');
	if ($nom_apres === '') {
		return (string) $dossier_avant;
	}
	$parent = trim(dirname('/' . trim((string) $dossier_avant, '/')), '/');

	return ($parent === '' || $parent === '.') ? $nom_apres : $parent . '/' . $nom_apres;
}

/**
 * Installe une nouvelle version à côté de l'ancienne, sans rien écraser.
 *
 * L'ancienne est mise de côté sous un nom suffixé, ce qui la retire de la liste
 * des plugins que SPIP retient — il garde la version la plus haute par préfixe —
 * tout en la laissant disponible pour un retour arrière, jusqu'à ce que la tâche
 * d'entretien l'efface.
 *
 * @param string $ancien Répertoire actuel du plugin
 * @param string $nouveau Répertoire à créer
 * @param string $source Répertoire extrait à déployer
 * @return array{ok: bool, erreur: string, sauvegarde: string, dossier: string}
 */
function dashagent_installer_a_cote($ancien, $nouveau, $source) {
	include_spip('inc/dashagent_fs');

	$ancien  = rtrim($ancien, '/');
	$nouveau = rtrim($nouveau, '/');
	$source  = rtrim($source, '/');

	// Même nom : le site ne versionne pas ses dossiers, ou la version n'a pas
	// bougé. On retombe alors sur le remplacement en place.
	if ($nouveau === $ancien) {
		$echange = dashagent_remplacer_repertoire($ancien, $source);

		return $echange + ['dossier' => basename($ancien)];
	}

	// Un déploiement précédent a pu laisser ce nom derrière lui.
	if (is_dir($nouveau)) {
		return [
			'ok' => false,
			'erreur' => 'Le répertoire ' . basename($nouveau) . ' existe déjà : déploiement interrompu',
			'sauvegarde' => '',
			'dossier' => '',
		];
	}

	if (!@rename($source, $nouveau) && !dashagent_copier_repertoire($source, $nouveau)) {
		return [
			'ok' => false,
			'erreur' => 'Déploiement impossible dans ' . basename($nouveau) . ' (droits ?)',
			'sauvegarde' => '',
			'dossier' => '',
		];
	}

	// La nouvelle version est en place : écarter l'ancienne ne peut plus faire
	// perdre le plugin, et son échec éventuel ne doit pas faire échouer la mise
	// à jour — SPIP retiendra de toute façon la version la plus haute.
	// Le point initial met l'ancienne version hors de portée du balayage de
	// SPIP, qui ignore les dossiers cachés : sans lui, le site listerait deux
	// fois le même plugin jusqu'au prochain entretien.
	$sauvegarde = dirname($ancien) . '/.' . basename($ancien) . '.dashagent-' . date('YmdHis');
	if (is_dir($ancien) && !@rename($ancien, $sauvegarde)) {
		$sauvegarde = '';
	}

	return [
		'ok'         => true,
		'erreur'     => '',
		'sauvegarde' => $sauvegarde ? basename($sauvegarde) : '',
		'dossier'    => basename($nouveau),
	];
}

/**
 * Remplace un répertoire par un autre, en conservant l'ancien pour rollback.
 *
 * @param string $cible Répertoire à remplacer
 * @param string $source Répertoire déjà validé
 * @return array{ok: bool, erreur: string, sauvegarde: string}
 */
function dashagent_remplacer_repertoire($cible, $source) {
	include_spip('inc/dashagent_fs');

	$cible  = rtrim($cible, '/');
	$source = rtrim($source, '/');
	$sauvegarde = $cible . '.dashagent-' . date('YmdHis');

	if (is_dir($cible) && !@rename($cible, $sauvegarde)) {
		return ['ok' => false, 'erreur' => 'Impossible de mettre l’ancienne version de côté (droits ?)', 'sauvegarde' => ''];
	}

	// rename() entre le répertoire temporaire et l'arborescence du site peut
	// franchir une frontière de système de fichiers : on retombe sur une copie.
	if (!@rename($source, $cible) && !dashagent_copier_repertoire($source, $cible)) {
		if (is_dir($sauvegarde)) {
			@rename($sauvegarde, $cible);
		}

		return ['ok' => false, 'erreur' => 'Déploiement impossible, ancienne version restaurée', 'sauvegarde' => ''];
	}

	return ['ok' => true, 'erreur' => '', 'sauvegarde' => basename($sauvegarde)];
}

/**
 * URL d'archive d'un plugin telle que connue par les dépôts SVP locaux.
 *
 * @param string $prefixe
 * @param array|null $diagnostic Renseigné avec le détail de la recherche
 * @return string
 */
function dashagent_plugin_url_svp($prefixe, &$diagnostic = null) {
	$diagnostic = ['paquets_distants' => 0, 'sans_conteneur_archives' => 0, 'sans_nom_archive' => 0];
	include_spip('inc/dashagent_infos');
	include_spip('inc/plugin');

	if (!dashagent_table_existe('spip_paquets') || !dashagent_table_existe('spip_depots')) {
		return '';
	}

	$res = sql_select(
		[
			'pa.version AS version',
			'pa.nom_archive AS nom_archive',
			'pa.src_archive AS src_archive',
			'de.url_archives AS url_archives',
		],
		['spip_paquets AS pa', 'spip_plugins AS pl', 'spip_depots AS de'],
		['pa.id_plugin = pl.id_plugin', 'pa.id_depot = de.id_depot', 'pa.id_depot > 0', 'pl.prefixe = ' . sql_quote($prefixe)],
		'',
		'',
		'',
		'',
		'',
		'continue'
	);
	if (!$res) {
		return '';
	}

	$meilleure = ['version' => '', 'url' => ''];
	$vus = 0;
	$sans_conteneur = 0;
	$sans_archive = 0;

	while ($ligne = sql_fetch($res, '')) {
		$vus++;
		if (trim((string) $ligne['url_archives']) === '') {
			$sans_conteneur++;
		}
		if (trim((string) $ligne['nom_archive']) === '') {
			$sans_archive++;
		}
		$url = dashagent_url_archive_depot($ligne);
		if ($url === '') {
			continue;
		}
		if ($meilleure['version'] === '' || spip_version_compare((string) $ligne['version'], $meilleure['version'], '>')) {
			$meilleure = ['version' => (string) $ligne['version'], 'url' => $url];
		}
	}

	// Dit pourquoi la recherche a échoué : sans cela, impossible de savoir si le
	// plugin est absent des dépôts ou si le dépôt lui-même est incomplet.
	$diagnostic = [
		'paquets_distants' => $vus,
		'sans_conteneur_archives' => $sans_conteneur,
		'sans_nom_archive' => $sans_archive,
	];

	return $meilleure['url'];
}

/**
 * Compose l'URL de l'archive d'un paquet à partir de sa ligne de dépôt SVP.
 *
 * C'est `url_archives` du dépôt suivi de `nom_archive` du paquet — et non
 * `src_archive`, qui désigne selon les cas un chemin local (`auto/prefixe/version`)
 * ou l'adresse d'un dépôt git ou svn, jamais un zip téléchargeable.
 *
 * @param array $ligne Colonnes url_archives et nom_archive du paquet distant
 * @return string Chaîne vide si ce dépôt ne sert pas d'archives téléchargeables
 */
function dashagent_url_archive_depot($ligne) {
	$base    = trim((string) ($ligne['url_archives'] ?? ''));
	$archive = trim((string) ($ligne['nom_archive'] ?? ''));

	// Le `type` du dépôt décrit son dépôt de sources (svn, git…), pas le moyen
	// de récupérer l'archive : `choisir_teleporteur()` retourne « http » par
	// défaut, et le zip reste servi depuis url_archives. Filtrer sur ce type
	// écarterait la plupart des dépôts, plugins.spip.net compris.
	if ($base === '' || $archive === '') {
		return '';
	}

	return rtrim($base, '/') . '/' . ltrim($archive, '/');
}

/* -------------------------------------------------------------------------- */
/* Core                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Contrôles préalables à une mise à jour du core.
 *
 * @return array
 */
function dashagent_core_preflight() {
	include_spip('inc/dashagent');
	include_spip('inc/dashagent_fs');

	$racine   = _DIR_RACINE ?: './';
	$controles = [];

	$controles['zip']              = class_exists('ZipArchive');
	$controles['racine_inscriptible'] = is_writable($racine);
	$controles['travail']          = (bool) dashagent_dir_travail();

	foreach (dashagent_core_remplacables() as $entree) {
		$chemin = $racine . $entree;
		if (file_exists($chemin)) {
			$controles['inscriptible_' . $entree] = is_writable($chemin);
		}
	}

	$libre = dashagent_espace_disque_libre();
	$controles['disque_suffisant'] = ($libre === null) ? true : ($libre > 200 * 1024 * 1024);

	$bloquants = array_keys(array_filter($controles, function ($v) {
		return $v === false;
	}));

	return [
		'ok'         => !$bloquants,
		'erreur'     => $bloquants ? 'Contrôles préalables en échec : ' . implode(', ', $bloquants) : '',
		'controles'  => $controles,
		'disque_libre' => $libre,
		'version_actuelle' => (string) ($GLOBALS['spip_version_branche'] ?? ''),
	];
}

/**
 * Met à jour le core SPIP depuis une archive ZIP officielle.
 *
 * @param array $args
 *     - string `url_archive` (obligatoire, https)
 *     - string `sha256` : empreinte attendue
 *     - string `version_attendue` : contrôle de cohérence
 * @return array
 */
function dashagent_core_maj($args) {
	include_spip('inc/dashagent');
	include_spip('inc/dashagent_fs');

	$preflight = dashagent_core_preflight();
	if (!$preflight['ok']) {
		return ['ok' => false, 'erreur' => $preflight['erreur'], 'preflight' => $preflight];
	}

	$url = (string) ($args['url_archive'] ?? '');
	if ($url === '') {
		return ['ok' => false, 'erreur' => 'URL d’archive du core obligatoire'];
	}

	$travail = dashagent_dir_travail();
	$jeton   = bin2hex(random_bytes(6));
	$archive = $travail . 'core-' . $jeton . '.zip';
	$extrait = $travail . 'core-' . $jeton . '/';

	$dl = dashagent_telecharger($url, $archive);
	if (!$dl['ok']) {
		return ['ok' => false, 'erreur' => $dl['erreur']];
	}
	if (!empty($args['sha256']) && !hash_equals(strtolower((string) $args['sha256']), hash_file('sha256', $archive))) {
		@unlink($archive);

		return ['ok' => false, 'erreur' => 'Empreinte SHA-256 de l’archive non conforme'];
	}

	$unzip = dashagent_dezipper($archive, $extrait);
	@unlink($archive);
	if (!$unzip['ok']) {
		dashagent_supprimer_repertoire($extrait, true);

		return ['ok' => false, 'erreur' => $unzip['erreur']];
	}

	$controle = dashagent_verifier_archive_core($unzip['racine'], (string) ($args['version_attendue'] ?? ''));
	if (!$controle['ok']) {
		dashagent_supprimer_repertoire($extrait, true);

		return ['ok' => false, 'erreur' => $controle['erreur']];
	}

	$echange = dashagent_core_deployer($unzip['racine']);
	dashagent_supprimer_repertoire($extrait, true);

	if (!$echange['ok']) {
		return ['ok' => false, 'erreur' => $echange['erreur'], 'detail' => $echange];
	}

	return [
		'ok'      => true,
		'erreur'  => '',
		'version_avant' => $preflight['version_actuelle'],
		'version_apres' => $controle['version'],
		'remplaces'     => $echange['remplaces'],
		'rollback'      => $echange['rollback'],
		'post'          => dashagent_apres_maj(),
	];
}

/**
 * Vérifie qu'une archive extraite est bien une distribution SPIP.
 *
 * @param string $racine
 * @param string $version_attendue
 * @return array{ok: bool, erreur: string, version: string}
 */
function dashagent_verifier_archive_core($racine, $version_attendue = '') {
	$racine = rtrim($racine, '/');
	foreach (['spip.php', 'ecrire/inc_version.php'] as $temoin) {
		if (!is_file($racine . '/' . $temoin)) {
			return ['ok' => false, 'erreur' => 'Archive invalide : ' . $temoin . ' absent', 'version' => ''];
		}
	}

	$source  = file_get_contents($racine . '/ecrire/inc_version.php');
	$version = preg_match('/spip_version_branche\s*=\s*[\'"]([^\'"]+)/', $source, $m) ? $m[1] : '';
	if ($version === '') {
		return ['ok' => false, 'erreur' => 'Archive invalide : version du core illisible', 'version' => ''];
	}
	if ($version_attendue !== '' && $version !== $version_attendue) {
		return ['ok' => false, 'erreur' => 'Archive en version ' . $version . ' au lieu de ' . $version_attendue, 'version' => $version];
	}

	return ['ok' => true, 'erreur' => '', 'version' => $version];
}

/**
 * Déploie une distribution SPIP validée sur le site.
 *
 * Chaque entrée est mise de côté par renommage avant d'être remplacée ; en cas
 * d'échec en cours de route, toutes les entrées déjà traitées sont restaurées.
 *
 * @param string $source Racine de la distribution extraite
 * @return array
 */
function dashagent_core_deployer($source) {
	include_spip('inc/dashagent_fs');

	$racine       = _DIR_RACINE ?: './';
	$source       = rtrim($source, '/');
	$suffixe      = '.dashagent-' . date('YmdHis');
	$intouchables = dashagent_core_intouchables();
	$remplaces    = [];
	$deplaces     = [];

	foreach (dashagent_core_remplacables() as $entree) {
		if (in_array($entree, $intouchables, true)) {
			continue;
		}
		$neuf = $source . '/' . $entree;
		if (!file_exists($neuf)) {
			continue;
		}
		$actuel = $racine . $entree;
		$vieux  = $actuel . $suffixe;

		if (file_exists($actuel)) {
			if (!@rename($actuel, $vieux)) {
				dashagent_core_restaurer($deplaces);

				return ['ok' => false, 'erreur' => 'Impossible de mettre de côté ' . $entree, 'remplaces' => $remplaces, 'rollback' => ''];
			}
			$deplaces[] = ['actuel' => $actuel, 'vieux' => $vieux];
		}

		$installe = is_dir($neuf)
			? (@rename($neuf, $actuel) || dashagent_copier_repertoire($neuf, $actuel))
			: @copy($neuf, $actuel);

		if (!$installe) {
			dashagent_core_restaurer($deplaces);

			return ['ok' => false, 'erreur' => 'Échec du déploiement de ' . $entree . ', état précédent restauré', 'remplaces' => $remplaces, 'rollback' => ''];
		}
		$remplaces[] = $entree;
	}

	// Une archive dont aucune entrée ne correspond laisserait le site intact et
	// la mise à jour se dirait réussie : c'est un échec, pas un succès muet.
	if (!$remplaces) {
		return [
			'ok'        => false,
			'erreur'    => 'Aucun fichier du core trouvé dans l’archive : rien n’a été remplacé',
			'remplaces' => [],
			'rollback'  => '',
		];
	}

	return ['ok' => true, 'erreur' => '', 'remplaces' => $remplaces, 'rollback' => $suffixe];
}

/**
 * Restaure les entrées mises de côté lors d'un déploiement interrompu.
 *
 * @param array $deplaces
 * @return void
 */
function dashagent_core_restaurer($deplaces) {
	include_spip('inc/dashagent_fs');

	foreach (array_reverse($deplaces) as $entree) {
		if (file_exists($entree['actuel'])) {
			if (is_dir($entree['actuel'])) {
				dashagent_supprimer_repertoire($entree['actuel'], true);
			} else {
				@unlink($entree['actuel']);
			}
		}
		@rename($entree['vieux'], $entree['actuel']);
	}
}

/**
 * Supprime les répertoires de rollback laissés par une mise à jour réussie.
 *
 * @param string $suffixe
 * @return int
 */
function dashagent_nettoyer_rollback($suffixe) {
	include_spip('inc/dashagent_fs');

	if (!preg_match('/^\.dashagent-[0-9]{14}$/', (string) $suffixe)) {
		return 0;
	}
	$n = 0;
	foreach ((array) glob((_DIR_RACINE ?: './') . '*' . $suffixe) as $chemin) {
		if (is_dir($chemin)) {
			dashagent_supprimer_repertoire($chemin, true);
			$n++;
		} elseif (@unlink($chemin)) {
			$n++;
		}
	}

	return $n;
}

/**
 * Remise en cohérence de SPIP après un remplacement de fichiers.
 *
 * @param array $dossiers Dossiers à déclarer actifs, préfixe => chemin relatif
 *     à `plugins/`. Sert aux plugins qui ont changé de dossier en changeant de
 *     version : SPIP tient sa liste par dossier, pas par préfixe.
 * @return array
 */
function dashagent_apres_maj($dossiers = []) {
	include_spip('inc/dashagent_cache');

	// Les fichiers viennent d'être remplacés, mais PHP garde en mémoire ceux
	// qu'il a compilés : sans purge, les requêtes suivantes exécutent encore
	// l'ancien code, et une migration de schéma enchaînée ne verrait rien à
	// faire. C'est le geste que fait tout outil de déploiement.
	clearstatcache(true);
	$rapport = ['opcache_purge' => false];
	if (function_exists('opcache_reset') && ini_get('opcache.enable')) {
		$rapport['opcache_purge'] = (bool) @opcache_reset();
	}

	$rapport['cache_purge'] = dashagent_purger(['pages', 'squelettes']);

	// Revalider les plugins fait relire leurs `paquet.xml` au core, dont les
	// noms peuvent porter du balisage multilingue : il les passe donc aux
	// filtres de texte, que l'amorçage d'une action ne charge pas.
	//
	// `dashagent_filtres_textes()` vit dans `inc/dashagent`, et ce fichier ne
	// l'incluait pas : il ne marchait que parce que `action/dashagent.php` le
	// charge dès sa première ligne. Tout appelant qui n'est pas cette action —
	// une tâche de fond, un outil, un banc d'essai — tombait sur un fatal **dans
	// la fonction qui déclare les dossiers**, donc sans déclarer aucun dossier.
	// Un fichier inclut ce qu'il appelle.
	include_spip('inc/dashagent');
	$rapport['filtres_textes'] = dashagent_filtres_textes();

	// Relire les metas **avant** le recalcul, et ce n'est pas une précaution de
	// confort. `ecrire_plugin_actifs()` efface l'alerte « Erreur dans les
	// plugins » sous condition :
	//
	//     if (isset($GLOBALS['meta']['message_crash_plugins'])) { effacer_meta(…); }
	//
	// soit l'instantané lu à l'**amorçage de la requête**. Or l'agent a démarré
	// avant que les fichiers ne soient remplacés : l'alerte est écrite après,
	// par la première visite qui charge encore l'ancien cache de chargement, et
	// notre recalcul ne la verrait donc pas. Lui rendre une vue fraîche suffit
	// à ce que le core fasse son ménage lui-même.
	include_spip('inc/meta');
	lire_metas();

	// Compter **avant**, parce que c'est le seul moyen de savoir après coup si
	// l'opération a coûté un plugin. Un décompte qui baisse est un échec, quoi
	// qu'il soit advenu du plugin visé.
	$avant = unserialize((string) ($GLOBALS['meta']['plugin'] ?? '')) ?: [];
	$rapport['actifs_avant'] = count($avant);

	// Réconcilier la liste entière avec le disque, et reprendre ce que SPIP
	// avait mis en attente. L'appelant a pu nommer le dossier du plugin qu'il
	// vient de remplacer ; il ne connaît pas ceux que SVP a déplacés dans son
	// sillage, ni ce qu'une mise à jour antérieure avait laissé en plan.
	include_spip('inc/plugin');
	$reconcilie = dashagent_plugins_reconcilier();
	$rapport['plugins_repares']      = array_keys($reconcilie['declare']);
	$rapport['plugins_introuvables'] = $reconcilie['introuvables'];
	$tentes = $reconcilie['attente'];

	// La déclaration de l'appelant l'emporte : c'est lui qui vient de toucher
	// au disque, et il sait pour quel préfixe.
	$dossiers = (array) $dossiers + $reconcilie['declare'];

	// « ajoute » revalide depuis le disque les plugins déjà actifs, plus ce
	// qu'on lui nomme, et rien d'autre. Surtout pas « raz », qui prend la liste
	// telle qu'on la fournit et désactiverait tous les plugins du répertoire
	// plugins/ — dont celui-ci.
	$rapport['plugins_recalcules'] = dashagent_apres_maj_etape(
		$rapport,
		'plugins_recalcules',
		'ecrire_plugin_actifs',
		static function () use ($dossiers) {
			ecrire_plugin_actifs($dossiers, false, 'ajoute');
		}
	);

	// Et constater : ce que SPIP a gardé, et ce qu'il a refusé de garder. Le
	// diagnostic est déjà écrit par le seul qui le connaisse, on le relit.
	lire_metas();
	$apres = unserialize((string) ($GLOBALS['meta']['plugin'] ?? '')) ?: [];
	$rapport['actifs_apres']   = count($apres);
	$rapport['plugins_perdus'] = dashagent_plugins_perdus();
	$rapport['plugins_sortis'] = array_values(array_diff(array_keys($avant), array_keys($apres)));

	// **Repris veut dire revenu**, pas « tenté ». Declarer un dossier n'active
	// rien : c'est SPIP qui arbitre, et il refuse tout plugin dont la condition
	// de desactivation tient toujours -- un plafond `necessite` viole en est
	// l'exemple meme. Annoncer la reprise sur la seule tentative ferait lire a
	// la tour un rattrapage qui n'a pas eu lieu, et ce qui reste desactive se
	// lit alors dans `plugins_perdus`, qui porte le motif de SPIP.
	$rapport['plugins_repris'] = array_values(array_intersect($tentes, array_keys($apres)));
	$rapport['plugins_en_echec'] = array_values(array_diff($tentes, array_keys($apres)));

	// Et aller constater après coup, parce que la fenêtre ne se ferme pas d'un
	// seul coup : une visite tombée **pendant** le recalcul écrit l'alerte sur
	// un cache qui était encore l'ancien, et la relecture d'avant ne pouvait pas
	// la connaître. Les fichiers de chargement sont maintenant justes ; ce qui
	// reste en base est un vestige, et l'effacer est exactement ce que le core
	// fait à chaque recalcul.
	$rapport['alerte_crash_effacee'] = false;
	lire_metas();
	if (dashagent_crash_plugins_perime($rapport['plugins_recalcules'], isset($GLOBALS['meta']['message_crash_plugins']))) {
		effacer_meta('message_crash_plugins');
		$rapport['alerte_crash_effacee'] = true;
	}

	// Le plugin mis à jour peut avoir un schéma de base à faire évoluer.
	include_spip('plugins/installer');
	$rapport['installations_rejouees'] = dashagent_apres_maj_etape(
		$rapport,
		'installations_rejouees',
		'plugin_installes_meta',
		static function () {
			plugin_installes_meta();
		}
	);

	return $rapport;
}

/**
 * L'alerte « Erreur dans les plugins » est-elle un vestige qu'on peut effacer ?
 *
 * Pure, et c'est tout l'intérêt : la décision se vérifie sans base ni fichiers.
 *
 * La meta `message_crash_plugins` n'est écrite que par `include_once_check()`
 * (`ecrire/inc/utils.php`), quand un cache de chargement généré désigne un
 * fichier qui a disparu — le cas exact du dossier versionné qu'une mise à jour
 * vient de remplacer. Le core ne l'effface qu'au recalcul de la liste des
 * plugins, et **sans regarder si les fichiers sont revenus** : une mise à jour
 * change le nom du dossier, donc ce fichier-là ne reviendra jamais, et attendre
 * son retour garderait l'alerte à l'écran pour toujours.
 *
 * D'où les deux conditions, et pas une de plus :
 *
 * - **le recalcul a abouti.** S'il a échoué, les caches de chargement peuvent
 *   encore désigner des fichiers absents : l'alerte est alors exacte, et
 *   l'effacer masquerait un site réellement en peine ;
 * - **l'alerte est là.** Effacer une meta absente est un écrit pour rien dans
 *   la table des metas, qui se recopie dans le cache de SPIP à chaque hit.
 *
 * @param bool $recalcul Le recalcul de la liste des plugins a-t-il abouti
 * @param bool $alerte La meta est-elle présente
 * @return bool
 */
function dashagent_crash_plugins_perime($recalcul, $alerte) {
	return (bool) $recalcul && (bool) $alerte;
}

/**
 * Joue une étape du ménage d'après mise à jour, sans qu'elle puisse l'annuler.
 *
 * Le remplacement des fichiers a déjà réussi quand on arrive ici. Laisser une
 * de ces étapes s'échapper ferait remonter « Erreur interne » à la tour pour
 * une mise à jour **qui a eu lieu** : le webmestre lit un échec, la relance, et
 * le parc affiche une version fausse. C'est arrivé en production sur un
 * `Call to undefined function typo()`.
 *
 * On range donc chaque échec dans le compte rendu, sous le nom de l'étape, et
 * on continue. Le travail fait reste fait, et ce qui n'a pas été fait se lit —
 * plutôt que de se deviner.
 *
 * @param array $rapport Compte rendu, enrichi d'une clef `<nom>_erreur` en cas d'échec
 * @param string $nom Nom de l'étape dans le compte rendu
 * @param string $fonction Fonction du core dont l'absence rend l'étape impossible
 * @param callable $faire
 * @return bool L'étape a-t-elle été menée à son terme
 */
function dashagent_apres_maj_etape(&$rapport, $nom, $fonction, $faire) {
	include_spip('inc/dashagent_erreurs');

	if (!function_exists($fonction)) {
		$rapport[$nom . '_erreur'] = $fonction . '() introuvable';

		return false;
	}

	try {
		$faire();
	} catch (\Throwable $e) {
		$rapport[$nom . '_erreur'] = dashagent_exception_message($e);
		spip_log('dashagent : ' . $nom . ' — ' . $rapport[$nom . '_erreur'], 'dashagent' . _LOG_ERREUR);

		return false;
	}

	return true;
}

/* -------------------------------------------------------------------------- */
/* Plugins tombés d'une mise à jour                                           */
/* -------------------------------------------------------------------------- */

/**
 * Ce dossier de plugin existe-t-il encore ?
 *
 * Deux racines, parce que la meta mêle les deux : `plugins/` pour ce qui est
 * installé, `plugins-dist/` pour ce que SPIP livre. Et les **fournitures**
 * (`procure:`) ne désignent aucun dossier — ce sont des capacités déclarées,
 * pas des fichiers : les chercher sur le disque les déclarerait toutes perdues.
 *
 * @param string $dossier Chemin relatif tel que la meta le retient
 * @return bool
 */
function dashagent_plugin_dossier_present($dossier) {
	$dossier = (string) $dossier;
	if ($dossier === '' || strpos($dossier, 'procure:') !== false) {
		return true;
	}

	return @is_dir(_DIR_PLUGINS . $dossier)
		|| (defined('_DIR_PLUGINS_DIST') && @is_dir(_DIR_PLUGINS_DIST . $dossier));
}

/**
 * Les plugins qu'il faut redéclarer à SPIP, et pourquoi.
 *
 * Deux populations, et une seule façon de les traiter :
 *
 * - **un plugin actif dont le dossier a disparu.** C'est le défaut du dossier
 *   versionné : SVP remplace `auto/<prefixe>/v<ancienne>` par la nouvelle et
 *   efface l'ancienne, et la meta désigne alors un dossier qui n'existe plus.
 *   Le recalcul qui suit l'écarterait ;
 * - **un plugin en attente** (`plugin_attente`), que SPIP n'a pas pu activer
 *   la dernière fois — faute d'une dépendance, par exemple. Si la cause a
 *   disparu depuis, il doit revenir.
 *
 * On les déclare, et **c'est SPIP qui arbitre** : `ecrire_plugin_actifs()`
 * refuse ce qui ne peut pas l'être, et son refus est consigné dans
 * `plugin_erreur_activation`. Tenter est donc sans risque et auto-vérifié —
 * bien plus sûr que de décider nous-mêmes qui mérite de revenir.
 *
 * Le dossier se demande **au disque**, jamais à la meta : celle-ci est
 * précisément ce qui est faux au moment où l'on en a besoin.
 *
 * Et cette fonction ne **répare** que : elle ne rend jamais un préfixe que ni
 * la liste des actifs ni l'attente ne mentionnait. Un plugin que le webmestre a
 * désactivé exprès reste désactivé.
 *
 * @return array{declare: array, introuvables: array, attente: array}
 */
function dashagent_plugins_reconcilier() {
	include_spip('inc/meta');

	$actifs  = unserialize((string) ($GLOBALS['meta']['plugin'] ?? '')) ?: [];
	$attente = unserialize((string) ($GLOBALS['meta']['plugin_attente'] ?? '')) ?: [];

	$declare = [];
	$introuvables = [];
	$repris = [];

	foreach ((array) $actifs as $prefixe => $info) {
		if (!is_string($prefixe) || !is_array($info)) {
			continue;
		}
		$dossier = (string) ($info['dir'] ?? '');
		if (dashagent_plugin_dossier_present($dossier)) {
			continue;
		}
		$trouve = dashagent_dossier_du_prefixe($prefixe);
		if ($trouve !== '') {
			$declare[$prefixe] = $trouve;
		} else {
			$introuvables[] = $prefixe . ' => ' . $dossier;
		}
	}

	foreach ((array) $attente as $prefixe => $info) {
		if (!is_string($prefixe) || isset($declare[$prefixe])) {
			continue;
		}
		$dossier = is_array($info) ? (string) ($info['dir'] ?? '') : '';
		// Le dossier de l'attente peut avoir bougé lui aussi : le disque
		// l'emporte, et on ne retient l'entrée de la meta qu'à défaut.
		$trouve = dashagent_dossier_du_prefixe($prefixe);
		if ($trouve === '' && $dossier !== '' && dashagent_plugin_dossier_present($dossier)) {
			$trouve = $dossier;
		}
		if ($trouve !== '') {
			$declare[$prefixe] = $trouve;
			$repris[] = $prefixe;
		}
	}

	return ['declare' => $declare, 'introuvables' => $introuvables, 'attente' => $repris];
}

/**
 * Ce que SPIP dit des plugins qu'il n'a pas pu garder actifs.
 *
 * Le diagnostic est déjà écrit, et par le seul qui le connaisse : SPIP range
 * dans `plugin_attente` ce qu'il n'a pas pu activer, et dans
 * `plugin_erreur_activation` la raison, indexée par **chemin** là où l'attente
 * l'est par préfixe. On recoupe les deux.
 *
 * Exemple relevé sur un SPIP réel, un plugin dont la dépendance venait de
 * passer au-delà du plafond qu'il déclare :
 *
 *     plugins/auto/zzzdep/v1.0.0 → « Nécessite le plugin ZZZBASE en version ≤ 1.0.0. »
 *
 * Ce texte vient du `paquet.xml` d'un plugin, donc d'un site géré : il voyage
 * **inerte**, balises retirées et caractères de contrôle neutralisés, et la
 * liste est bornée — elle traverse une colonne puis une page.
 *
 * @param int $maximum Nombre d'entrées rendues au plus
 * @return array Liste de `{prefixe, dossier, raison}`
 */
function dashagent_plugins_perdus($maximum = 20) {
	include_spip('inc/meta');

	$attente = unserialize((string) ($GLOBALS['meta']['plugin_attente'] ?? '')) ?: [];
	$erreurs = unserialize((string) ($GLOBALS['meta']['plugin_erreur_activation'] ?? '')) ?: [];

	$par_chemin = [];
	foreach ((array) $erreurs as $chemin => $messages) {
		$textes = [];
		foreach ((array) $messages as $message) {
			if (is_string($message)) {
				$textes[] = $message;
			}
		}
		$par_chemin[dashagent_plugins_chemin_court((string) $chemin)] = implode(' ', $textes);
	}

	$perdus = [];
	foreach ((array) $attente as $prefixe => $info) {
		if (!is_string($prefixe) || count($perdus) >= (int) $maximum) {
			continue;
		}
		$dossier = is_array($info) ? (string) ($info['dir'] ?? '') : '';
		$court = dashagent_plugins_chemin_court(_DIR_PLUGINS . $dossier);
		$perdus[] = [
			'prefixe' => dashagent_plugins_inerte($prefixe, 60),
			'dossier' => dashagent_plugins_inerte($dossier, 160),
			'raison'  => dashagent_plugins_inerte((string) ($par_chemin[$court] ?? ''), 300),
		];
	}

	return $perdus;
}

/**
 * Un chemin ramené à la racine du site.
 *
 * Le chemin absolu de l'hébergement n'apprendrait rien de plus et bavarderait
 * sur l'arborescence d'en face — la même règle que `dashagent_exception_message()`.
 *
 * @param string $chemin
 * @return string
 */
function dashagent_plugins_chemin_court($chemin) {
	$chemin = (string) $chemin;
	foreach ([_ROOT_RACINE ?? '', defined('_ROOT_CWD') ? _ROOT_CWD : ''] as $racine) {
		$racine = (string) $racine;
		if ($racine !== '' && strpos($chemin, $racine) === 0) {
			$chemin = substr($chemin, strlen($racine));
		}
	}

	return ltrim($chemin, '/');
}

/**
 * Ce qui vient d'un site géré ne voyage ni balisé ni sur plusieurs lignes.
 *
 * Un retour à la ligne fabriquerait une fausse entrée dans la liste, et les
 * entités ne sont pas décodées : les remettre reviendrait à refabriquer du
 * balisage après l'avoir retiré.
 *
 * @param string $texte
 * @param int $maximum
 * @return string
 */
function dashagent_plugins_inerte($texte, $maximum) {
	$texte = strip_tags((string) $texte);

	// SPIP compose lui-même ses intervalles de version en HTML : son message
	// de dépendance porte `&ge;` et `&le;`. Les laisser passer les ferait
	// relire en clair sur la page du parc, où le champ est échappé — un
	// « &amp;le; » que personne ne lit. On les rend donc, et **eux seuls** :
	// une liste fermée de deux signes mathématiques, qui ne peuvent pas ouvrir
	// de balise. Décoder les entités en général reviendrait à refabriquer le
	// balisage qu'on vient de retirer, ce que le dépôt s'interdit partout.
	$texte = str_replace(['&ge;', '&le;'], ['≥', '≤'], $texte);

	// Sans le `u`, et c'est voulu : la classe ne nomme que des octets ASCII,
	// que `preg` retire aussi bien d'une chaîne mal encodée. Avec le `u`, la
	// fonction rendrait `null` sur un message qui n'est pas de l'UTF-8 valide
	// — et l'on perdrait le motif entier au lieu d'un caractère.
	$texte = (string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $texte);
	$texte = trim((string) preg_replace('/\s+/', ' ', $texte));

	// La coupe se fait sur un caractère et non sur un octet : un message
	// français atteint le plafond en pleine lettre accentuée, et `substr()`
	// rendrait un demi-caractère. Repli à l'octet quand la chaîne n'est pas de
	// l'UTF-8 valide, `preg` ne rendant alors rien.
	$coupe = preg_replace('/^(.{0,' . (int) $maximum . '}).*$/us', '$1', $texte);

	return $coupe === null ? substr($texte, 0, (int) $maximum) : $coupe;
}

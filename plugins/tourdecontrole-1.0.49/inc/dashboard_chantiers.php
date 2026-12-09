<?php
/**
 * Chantiers : les mises à jour distantes, menées étape par étape.
 *
 * Une mise à jour ne tient pas dans une requête HTTP. Télécharger une
 * sauvegarde, remplacer un noyau, migrer un schéma : chacune de ces opérations
 * peut durer des minutes, et l'hébergeur du site géré comme celui du tableau de
 * bord coupera bien avant. Un chantier est donc une suite d'étapes persistée en
 * base, dont chaque avancement ne fait qu'un aller-retour avec l'agent.
 *
 * Deux conséquences heureuses : l'avancement est visible pendant qu'il se
 * déroule, et un chantier interrompu — navigateur fermé, requête coupée —
 * reprend là où il en était, poussé par le cron.
 *
 * @package SPIP\Dashboard\Chantiers
 */

if (!defined('_ECRIRE_INC_VERSION')) {
	return;
}

/**
 * Nombre d'avancements au-delà duquel un chantier est déclaré en échec.
 *
 * Une migration de schéma rend la main toutes les vingt-cinq secondes environ ;
 * ce plafond laisse la place à une grosse migration tout en empêchant un
 * chantier qui ne progresse plus de tourner indéfiniment.
 */
if (!defined('_DASHBOARD_CHANTIER_AVANCEMENTS_MAX')) {
	define('_DASHBOARD_CHANTIER_AVANCEMENTS_MAX', 60);
}

/**
 * Délai après lequel un chantier sans nouvelle est considéré comme abandonné.
 *
 * Le navigateur qui le poussait a été fermé, ou la requête a été coupée : le
 * cron peut le reprendre sans risque de doubler un avancement en cours.
 */
if (!defined('_DASHBOARD_CHANTIER_ABANDON')) {
	define('_DASHBOARD_CHANTIER_ABANDON', 180);
}

/**
 * Combien de fois redemander des nouvelles à un site devenu muet.
 *
 * Mettre à jour un plugin, c'est déplacer du code pendant qu'il s'exécute. Quand
 * ce plugin est l'agent lui-même, celui qui déplace est celui qui doit répondre :
 * la réponse peut ne jamais revenir alors même que la mise à jour a réussi.
 * Compter ce silence pour un échec serait doublement faux — on annoncerait
 * perdue une opération aboutie, et on pousserait à la refaire.
 *
 * Le silence n'est donc pas un verdict : on redemande, jusqu'à ce plafond. Six
 * passages laissent largement le temps à SPIP de reconstituer sa liste de
 * plugins, sans immobiliser le chantier si le site est vraiment tombé.
 */
if (!defined('_DASHBOARD_PLUGIN_SILENCES')) {
	define('_DASHBOARD_PLUGIN_SILENCES', 6);
}

/**
 * Étapes de chaque opération, dans l'ordre.
 *
 * La sauvegarde ouvre toutes les listes sans exception : rien n'est remplacé
 * sur un site géré sans qu'une copie de sa base ait d'abord été mise à l'abri.
 *
 * @param string $operation
 * @return array
 */
function dashboard_chantier_etapes($operation) {
	$etapes = [
		// Le catalogue des dépôts est relu d'abord : c'est lui qui dit quelles
		// versions existent, et il ne se rafraîchit pas tout seul. Mettre à jour
		// depuis un catalogue vieux de trois semaines, c'est croire à jour un
		// site qui ne l'est pas — ou déployer une version déjà dépassée.
		'plugin_maj'      => ['depots', 'sauvegarde', 'plugin', 'sync'],
		// Un inventaire relu juste avant de constituer la file : entre le clic
		// et la sauvegarde, il a pu se passer plusieurs minutes, et mettre à
		// jour depuis une liste périmée n'aurait guère de sens.
		'plugin_maj_tous' => ['depots', 'sauvegarde', 'sync', 'plugins', 'sync'],
		// Mêmes étapes que « tous », et c'est voulu : ce qui change n'est pas le
		// déroulé mais la file, qui est **reçue** au lieu d'être calculée. Le
		// `sync` intermédiaire garde son sens — entre le clic et la sauvegarde il
		// a pu passer plusieurs minutes, et un plugin déjà à jour se voit alors
		// écarté par l'étape elle-même.
		'plugin_maj_choix' => ['depots', 'sauvegarde', 'sync', 'plugins', 'sync'],
		// Relire les dépôts et rien d'autre, pour savoir où l'on en est.
		'depots_maj'      => ['depots', 'sync'],
		'core_maj'        => ['sauvegarde', 'preflight', 'core', 'base', 'sync'],
		'base_maj'        => ['sauvegarde', 'base', 'sync'],
	];

	return $etapes[$operation] ?? [];
}

/**
 * Cette opération se mène-t-elle en chantier ?
 *
 * @param string $operation
 * @return bool
 */
function dashboard_chantier_operation_connue($operation) {
	return (bool) dashboard_chantier_etapes($operation);
}

/**
 * Ouvre un chantier sur un site, s'il n'y en a pas déjà un en cours.
 *
 * @param int $id_dashboard_site
 * @param string $operation
 * @param string $cible Préfixe de plugin, version de SPIP… selon l'opération
 * @return array{ok: bool, id: int, message: string}
 */
function dashboard_chantier_creer($id_dashboard_site, $operation, $cible = '', $options = []) {
	$etapes = dashboard_chantier_etapes($operation);
	if (!$etapes) {
		return ['ok' => false, 'id' => 0, 'message' => 'Opération inconnue : ' . $operation];
	}

	// Deux chantiers de front sur le même site se marcheraient dessus : l'un
	// remplacerait des fichiers pendant que l'autre migre le schéma.
	$encours = dashboard_chantier_courant($id_dashboard_site);
	if ($encours) {
		return [
			'ok'      => false,
			'id'      => (int) $encours['id_dashboard_chantier'],
			'message' => 'Une opération est déjà en cours sur ce site : ' . dashboard_chantier_resume($encours),
		];
	}

	$id = sql_insertq('spip_dashboard_chantiers', [
		'id_dashboard_site' => (int) $id_dashboard_site,
		'id_auteur'         => (int) ($GLOBALS['visiteur_session']['id_auteur'] ?? 0),
		'operation'         => $operation,
		'lot'               => (string) ($options['lot'] ?? ''),
		'cible'             => (string) $cible,
		// La file de départ, pour les opérations dont la liste est reçue plutôt
		// que calculée. Aucune des étapes qui précèdent « plugins » ne touche à
		// cette colonne, si bien que la liste y survit intacte.
		'reste'             => (string) ($options['reste'] ?? ''),
		'etape'             => $etapes[0],
		'statut'            => 'attente',
		'rang'              => 0,
		'total'             => count($etapes),
		'date'              => date('Y-m-d H:i:s'),
		'date_etape'        => date('Y-m-d H:i:s'),
	]);

	if (!$id) {
		return ['ok' => false, 'id' => 0, 'message' => 'Chantier non enregistré'];
	}

	return ['ok' => true, 'id' => (int) $id, 'message' => ''];
}

/**
 * Le chantier en cours sur un site, s'il y en a un.
 *
 * @param int $id_dashboard_site
 * @return array|null
 */
function dashboard_chantier_courant($id_dashboard_site) {
	$ligne = sql_fetsel(
		'*',
		'spip_dashboard_chantiers',
		[
			'id_dashboard_site = ' . (int) $id_dashboard_site,
			sql_in('statut', ['attente', 'encours']),
		],
		'',
		'id_dashboard_chantier DESC'
	);

	return $ligne ?: null;
}

/**
 * Un chantier par son identifiant.
 *
 * @param int $id_dashboard_chantier
 * @return array|null
 */
function dashboard_chantier_charger($id_dashboard_chantier) {
	$ligne = sql_fetsel('*', 'spip_dashboard_chantiers', 'id_dashboard_chantier = ' . (int) $id_dashboard_chantier);

	return $ligne ?: null;
}

/**
 * Écrit l'état d'un chantier.
 *
 * @param int $id_dashboard_chantier
 * @param array $champs
 * @return void
 */
function dashboard_chantier_ecrire($id_dashboard_chantier, $champs) {
	include_spip('inc/dashboard_client');
	// Les messages d'étape reprennent souvent mot pour mot ce que le site géré a
	// répondu : ils passent par le même filtre que le reste. Voir dashboard_inerte().
	$champs = dashboard_inerte($champs);
	$champs['date_etape'] = date('Y-m-d H:i:s');
	sql_updateq('spip_dashboard_chantiers', $champs, 'id_dashboard_chantier = ' . (int) $id_dashboard_chantier);
}

/**
 * Un chantier est-il terminé, dans un sens ou dans l'autre ?
 *
 * @param array|null $chantier
 * @return bool
 */
function dashboard_chantier_fini($chantier) {
	return !$chantier || in_array((string) $chantier['statut'], ['ok', 'erreur'], true);
}

/**
 * Fait avancer un chantier d'une étape, et d'une seule.
 *
 * Un avancement fait au plus un aller-retour avec l'agent, de sorte qu'il tient
 * toujours dans une requête. L'appelant rappelle tant que le chantier n'est pas
 * fini : le navigateur pour donner à voir la progression, le cron pour finir le
 * travail quand plus personne ne regarde.
 *
 * @param int $id_dashboard_chantier
 * @return array|null Le chantier après avancement
 */
function dashboard_chantier_avancer($id_dashboard_chantier) {
	include_spip('inc/dashboard_operations');
	include_spip('inc/dashboard_journal');

	$chantier = dashboard_chantier_charger($id_dashboard_chantier);
	if (dashboard_chantier_fini($chantier)) {
		return $chantier;
	}

	$tentatives = (int) $chantier['tentatives'] + 1;
	if ($tentatives > _DASHBOARD_CHANTIER_AVANCEMENTS_MAX) {
		return dashboard_chantier_conclure(
			$chantier,
			false,
			'Opération abandonnée après ' . _DASHBOARD_CHANTIER_AVANCEMENTS_MAX . ' étapes sans aboutir'
				. ' — dernier état : ' . (string) $chantier['message']
		);
	}
	dashboard_chantier_ecrire($id_dashboard_chantier, ['statut' => 'encours', 'tentatives' => $tentatives]);
	$chantier['tentatives'] = $tentatives;
	$chantier['statut'] = 'encours';

	$resultat = dashboard_chantier_executer_etape($chantier);

	if (!$resultat['ok']) {
		return dashboard_chantier_conclure($chantier, false, $resultat['message']);
	}

	// Une étape peut demander à rester en place : c'est le cas de la migration
	// du schéma, que SPIP rend par tranches.
	if (!empty($resultat['rester'])) {
		dashboard_chantier_ecrire($id_dashboard_chantier, [
			'message' => (string) $resultat['message'],
			'reste'   => (string) ($resultat['reste'] ?? $chantier['reste']),
			'detail'  => (string) ($resultat['detail'] ?? $chantier['detail']),
		]);

		return dashboard_chantier_charger($id_dashboard_chantier);
	}

	$etapes = dashboard_chantier_etapes((string) $chantier['operation']);
	$rang   = (int) $chantier['rang'] + 1;

	if ($rang >= count($etapes)) {
		return dashboard_chantier_conclure($chantier, true, (string) $resultat['message']);
	}

	dashboard_chantier_ecrire($id_dashboard_chantier, [
		'rang'    => $rang,
		'etape'   => $etapes[$rang],
		'message' => (string) $resultat['message'],
		'reste'   => (string) ($resultat['reste'] ?? $chantier['reste']),
		'detail'  => (string) ($resultat['detail'] ?? $chantier['detail']),
	]);

	return dashboard_chantier_charger($id_dashboard_chantier);
}

/**
 * Clôt un chantier et en journalise l'issue.
 *
 * @param array $chantier
 * @param bool $ok
 * @param string $message
 * @return array|null
 */
function dashboard_chantier_conclure($chantier, $ok, $message) {
	include_spip('inc/dashboard_journal');

	dashboard_chantier_ecrire((int) $chantier['id_dashboard_chantier'], [
		'statut'   => $ok ? 'ok' : 'erreur',
		'message'  => $message,
		'date_fin' => date('Y-m-d H:i:s'),
	]);

	dashboard_journaliser(
		(int) $chantier['id_dashboard_site'],
		(string) $chantier['operation'],
		$ok ? 'ok' : 'erreur',
		$message,
		['cible' => $chantier['cible'], 'etapes' => (int) $chantier['tentatives']]
	);

	return dashboard_chantier_charger((int) $chantier['id_dashboard_chantier']);
}

/**
 * Exécute l'étape courante d'un chantier.
 *
 * @param array $chantier
 * @return array{ok: bool, message: string, rester?: bool, reste?: string}
 */
function dashboard_chantier_executer_etape($chantier) {
	$id_site = (int) $chantier['id_dashboard_site'];
	$cible   = (string) $chantier['cible'];

	switch ((string) $chantier['etape']) {
		case 'depots':
			return dashboard_chantier_etape_depots($id_site);

		case 'sauvegarde':
			return dashboard_chantier_etape_sauvegarde($id_site);

		case 'preflight':
			$reponse = dashboard_operation_core_preflight($id_site);

			return [
				'ok'      => !empty($reponse['ok']),
				'message' => $reponse['ok'] ? 'Contrôles préalables passés' : (string) $reponse['message'],
			];

		case 'core':
			$reponse = dashboard_operation_core_maj($id_site, $cible);
			if (empty($reponse['ok'])) {
				return ['ok' => false, 'message' => (string) $reponse['message']];
			}

			// La version qui vient d'être posée sur le disque : l'étape suivante
			// s'en sert pour savoir si le site exécute déjà le nouveau code.
			$detail = json_decode((string) $chantier['detail'], true);
			$detail = is_array($detail) ? $detail : [];
			$detail['core_deploye'] = (string) ($reponse['data']['version_apres'] ?? '');

			return [
				'ok'      => true,
				'detail'  => json_encode($detail, JSON_UNESCAPED_UNICODE),
				'message' => (string) $reponse['message'],
			];

		case 'base':
			return dashboard_chantier_etape_base($chantier);

		case 'plugin':
			return dashboard_chantier_etape_plugin($chantier);

		case 'plugins':
			return dashboard_chantier_etape_plugins($chantier);

		case 'sync':
			include_spip('inc/dashboard_sync');
			$reponse = dashboard_synchroniser($id_site);
			if (empty($reponse['ok'])) {
				return ['ok' => false, 'message' => (string) $reponse['message']];
			}

			// Le bilan ne vaut qu'au terme : une synchronisation intermédiaire,
			// comme celle qui précède la mise à jour des plugins, annoncerait
			// sinon un chantier terminé alors qu'il commence à peine.
			$etapes = dashboard_chantier_etapes((string) $chantier['operation']);
			$dernier = ((int) $chantier['rang'] + 1) >= count($etapes);

			return [
				'ok'      => true,
				'message' => $dernier ? dashboard_chantier_bilan($chantier) : 'Inventaire rafraîchi',
			];
	}

	return ['ok' => false, 'message' => 'Étape inconnue : ' . $chantier['etape']];
}

/**
 * Sauvegarde préalable, systématique.
 *
 * Une sauvegarde toute fraîche est acceptée telle quelle : enchaîner deux
 * chantiers sur un même site ne doit pas coûter deux dumps complets.
 *
 * @param int $id_dashboard_site
 * @return array
 */
function dashboard_chantier_etape_sauvegarde($id_dashboard_site) {
	include_spip('inc/dashboard_client');

	$fraicheur = (int) dashboard_config('fraicheur_sauvegarde', 900);
	$recente = $fraicheur > 0
		? sql_fetsel(
			['fichier', 'octets'],
			'spip_dashboard_sauvegardes',
			[
				'id_dashboard_site = ' . (int) $id_dashboard_site,
				'statut = ' . sql_quote('locale'),
				'date > ' . sql_quote(date('Y-m-d H:i:s', time() - $fraicheur)),
			],
			'',
			'date DESC'
		)
		: null;

	if ($recente) {
		return ['ok' => true, 'message' => 'Sauvegarde récente réutilisée : ' . $recente['fichier']];
	}

	$reponse = dashboard_operation_sauvegarder($id_dashboard_site, ['rapatrier' => true]);
	if (empty($reponse['ok'])) {
		return ['ok' => false, 'message' => 'Mise à jour annulée, sauvegarde impossible : ' . (string) $reponse['message']];
	}

	return ['ok' => true, 'message' => (string) $reponse['message']];
}

/**
 * Une tranche de migration du schéma de base.
 *
 * L'agent rend la main dès qu'il a consommé son budget de temps ; tant qu'il
 * annonce qu'il reste à faire, l'étape ne bouge pas.
 *
 * @param int $id_dashboard_site
 * @return array
 */
function dashboard_chantier_etape_base($chantier) {
	$id_dashboard_site = (int) $chantier['id_dashboard_site'];

	// Remplacer des fichiers ne suffit pas à changer le code en service : PHP
	// garde les fichiers déjà compilés, et l'agent peut annoncer encore
	// l'ancienne version pendant quelques secondes. Migrer le schéma sur cette
	// lecture-là ne ferait rien, en silence, et laisserait le site bloqué.
	$detail = json_decode((string) $chantier['detail'], true);
	$attendue = (string) (is_array($detail) ? ($detail['core_deploye'] ?? '') : '');
	if ($attendue !== '') {
		$vue = dashboard_operation_base_preflight($id_dashboard_site);
		$servie = (string) ($vue['data']['version'] ?? '');
		if ($servie !== '' && $servie !== $attendue) {
			// Une seconde avant de redemander : le cache d'opcode se revalide
			// en quelques secondes, et marteler l'agent épuiserait le compteur
			// d'avancements avant qu'il ait eu le temps de basculer.
			sleep(1);

			return [
				'ok'      => true,
				'rester'  => true,
				'message' => 'Le site sert encore SPIP ' . $servie . ' : attente de la prise en compte de ' . $attendue,
			];
		}
	}

	$reponse = dashboard_operation_base_maj($id_dashboard_site);

	if (empty($reponse['ok'])) {
		return ['ok' => false, 'message' => (string) $reponse['message']];
	}
	if (empty($reponse['termine'])) {
		return ['ok' => true, 'rester' => true, 'message' => (string) $reponse['message']];
	}

	return ['ok' => true, 'message' => (string) $reponse['message']];
}

/**
 * Relit le catalogue des dépôts du site géré, un dépôt par avancement.
 *
 * C'est la réponse à un travers qu'on a constaté en vrai : le tableau de bord
 * annonçait « tous les plugins à jour », et un passage à la main dans l'espace
 * privé du site géré — actualiser les dépôts — faisait aussitôt apparaître une
 * mise à jour. Notre inventaire n'était pas faux, il lisait un catalogue périmé.
 *
 * Un site sans SVP n'a pas de dépôt : l'étape passe alors sans rien faire.
 *
 * @param int $id_site
 * @return array
 */
function dashboard_chantier_etape_depots($id_site) {
	$reponse = dashboard_operation_depots_actualiser($id_site, 0);

	if (empty($reponse['ok'])) {
		// L'absence de SVP n'est pas un échec : le site n'a simplement pas de
		// catalogue à relire, et la mise à jour suivra le chemin de l'archive.
		if ((string) ($reponse['data']['raison'] ?? '') === 'svp_absent') {
			return ['ok' => true, 'message' => 'Pas de dépôt à relire sur ce site'];
		}

		return ['ok' => false, 'message' => 'Dépôts : ' . (string) $reponse['message']];
	}

	$data = (array) $reponse['data'];
	if (empty($data['termine'])) {
		return [
			'ok'      => true,
			'rester'  => true,
			'message' => 'Dépôt « ' . (string) ($data['actualise'] ?? '') . ' » relu — reste '
				. (int) ($data['reste'] ?? 0),
		];
	}

	$depots = (array) ($data['depots'] ?? []);
	$titre  = (string) ($data['actualise'] ?? '');

	/* Un catalogue qui n'a pas été rapatrié ne fait pas échouer le chantier :
	   la mise à jour qui suit sait se passer de SVP. Mais elle se dira, parce
	   qu'elle explique pourquoi la version attendue peut n'être pas la bonne. */
	$constat = dashboard_depots_constat($data);

	return [
		'ok'      => true,
		'message' => ($titre === ''
			? 'Catalogue des dépôts déjà à jour'
			: count($depots) . ' dépôt(s) relu(s), dont « ' . $titre . ' »')
			. ($constat !== '' ? ' — ' . $constat : ''),
	];
}

/**
 * La mise à jour d'un plugin : par SVP s'il est là, par archive sinon.
 *
 * SVP fait déjà ce travail, et le fait mieux : il vérifie les dépendances
 * **avant** d'agir, dépose la nouvelle version dans `plugins/auto/<prefixe>/v<x>`,
 * écarte l'ancien dossier, active le nouveau, enchaîne la migration de schéma du
 * plugin et tient son inventaire à jour. Sa file d'actions se joue une action à
 * la fois, ce qui tombe juste : c'est exactement le grain d'un avancement.
 *
 * Le repli sur l'archive n'a lieu que si SVP est hors jeu — absent, sans paquet
 * local, sans mise à jour annoncée. **Jamais** sur un refus de dépendance : ce
 * serait installer précisément ce que SVP vient de refuser.
 *
 * @param array $chantier
 * @return array
 */
function dashboard_chantier_etape_plugin($chantier) {
	include_spip('inc/dashboard_journal');

	$id_site = (int) $chantier['id_dashboard_site'];
	$prefixe = (string) $chantier['cible'];
	$reste   = (string) $chantier['reste'];

	// `reste` porte l'état de l'étape entre deux avancements : vide au premier
	// passage, puis « svp:<version d'avant> » une fois la file constituée sur le
	// site géré — la version de départ, parce qu'après coup elle n'est plus
	// lisible nulle part, et qu'un compte rendu sans elle ne dit rien.
	// « verif:<essais>:<version d'avant> » : le site s'est taillé au milieu de la
	// file, on lui redemande des nouvelles avant de juger quoi que ce soit.
	if (strncmp($reste, 'verif:', 6) === 0) {
		[$essais, $version_avant] = array_pad(explode(':', substr($reste, 6), 2), 2, '');

		return dashboard_chantier_plugin_verifier($id_site, $prefixe, (string) $version_avant, (int) $essais);
	}

	if (strncmp($reste, 'svp:', 4) === 0) {
		return dashboard_chantier_plugin_svp_avancer($id_site, $prefixe, substr($reste, 4));
	}

	// « prep:<essais> » : le site s'est tu **pendant la préparation**, avant
	// qu'aucune file ne soit constituée. Rien n'a été engagé sur lui, et c'est
	// ce qui distingue cet état de `verif:`.
	if (strncmp($reste, 'prep:', 5) === 0) {
		return dashboard_chantier_plugin_prepare_verifier($id_site, $prefixe, (int) substr($reste, 5));
	}

	$prepare = dashboard_operation_plugin_svp_preparer($id_site, $prefixe);
	if (!empty($prepare['ok'])) {
		$actions = (array) ($prepare['data']['actions'] ?? []);

		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'svp:' . (string) ($prepare['data']['version'] ?? ''),
			'message' => $prefixe . ' : SVP prend la main — '
				. ($actions ? implode(' ; ', array_slice($actions, 0, 4)) : 'file constituée'),
		];
	}

	$raison  = (string) ($prepare['data']['raison'] ?? '');
	$message = (string) $prepare['message'];
	$verdict = dashboard_chantier_prepare_verdict(false, (string) ($prepare['code'] ?? ''), $raison);

	// Un silence n'est pas une réponse, et surtout pas celle qui autoriserait à
	// déployer une archive sur un site dont on ne sait rien. On va constater.
	if ($verdict === 'silence') {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'prep:1',
			'message' => $prefixe . ' : le site n’a pas répondu à la préparation — vérification en cours',
		];
	}

	if ($verdict === 'reponse') {
		dashboard_journaliser($id_site, 'plugin_maj', 'erreur', $prefixe . ' : ' . $message, $prepare['data']);

		return ['ok' => false, 'message' => $prefixe . ' : ' . $message];
	}

	// SVP n'est pas en mesure de traiter ce plugin : l'archive reste le chemin.
	// Elle déplace elle aussi du code en cours d'exécution, et se tait de la même
	// façon quand ce code est celui de l'agent.
	$reponse = dashboard_operation_plugin_maj($id_site, $prefixe);
	if (empty($reponse['ok']) && dashboard_silence((string) ($reponse['code'] ?? ''))) {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'verif:1:',
			'message' => $prefixe . ' : le site n’a pas répondu — vérification en cours',
		];
	}

	return ['ok' => !empty($reponse['ok']), 'message' => (string) $reponse['message']];
}

/**
 * Que conclure de ce qu'a répondu la préparation SVP.
 *
 * Quatre issues, et **la deuxième manquait** — c'est la faute que ce correctif
 * répare, et elle a coûté un parc entier.
 *
 * Un site géré qui se tait pendant qu'un plugin se remplace rend sa page
 * d'erreur, pas du JSON : l'appel ressort `reponse_illisible`, c'est-à-dire un
 * **silence**, et son `data` est vide. L'ancienne étape lisait alors une
 * `raison` vide, que `dashboard_chantier_svp_repli()` accepte — la chaîne vide
 * y figure pour les agents trop anciens pour en rendre une. Elle concluait donc
 * « SVP n'est pas en mesure de traiter ce plugin » et **déployait l'archive
 * par-dessus**, sur un site dont on ne savait rien.
 *
 * Deux dégâts, mesurés sur un SPIP réel : l'agent se remplace une seconde fois
 * dans la foulée, et le repli laisse son dossier de sauvegarde **à l'intérieur
 * de `auto/<prefixe>/`**, où SVP l'inventorie comme un second paquet local du
 * même préfixe.
 *
 * C'est la règle d'ouverture du dépôt, appliquée là où elle ne l'était pas :
 * *une réponse se respecte, un silence ne dit rien de l'issue*. Le silence se
 * teste donc **avant** le repli, jamais après.
 *
 * Pure, et c'est voulu : elle décide sans réseau ni base, donc elle se vérifie.
 *
 * @param bool $ok L'appel a-t-il abouti
 * @param string $code Code d'erreur de l'appel, quand il a échoué
 * @param string $raison Raison rendue par l'agent, quand il en rend une
 * @return string `file`, `silence`, `repli` ou `reponse`
 */
function dashboard_chantier_prepare_verdict($ok, $code, $raison) {
	include_spip('inc/dashboard_client');

	if ($ok) {
		return 'file';
	}
	if (dashboard_silence((string) $code)) {
		return 'silence';
	}

	return dashboard_chantier_svp_repli((string) $raison) ? 'repli' : 'reponse';
}

/**
 * Redemander des nouvelles à un site muet **pendant la préparation**.
 *
 * Le pendant de `dashboard_chantier_plugin_verifier()`, à un détail près qui
 * est tout : on ne sait pas si la file SVP a été constituée, et rendre la main
 * à `svp:` ferait jouer une file peut-être vide — le chantier se conclurait
 * alors sans avoir rien mis à jour, en annonçant un succès.
 *
 * On repart donc de la préparation, ce que le protocole autorise : elle repart
 * d'une file propre, un reliquat d'une tentative abandonnée n'étant jamais
 * rejoué.
 *
 * @param int $id_site
 * @param string $prefixe
 * @param int $essais Nombre de coups de sonde déjà donnés
 * @return array
 */
function dashboard_chantier_plugin_prepare_verifier($id_site, $prefixe, $essais) {
	include_spip('inc/dashboard_journal');
	include_spip('inc/dashboard_sync');

	$sync = dashboard_synchroniser($id_site, ['sans_depots' => true]);

	if (!empty($sync['ok'])) {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => '',
			'message' => $prefixe . ' : le site a répondu de nouveau — reprise de la préparation',
		];
	}

	if ($essais < _DASHBOARD_PLUGIN_SILENCES) {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'prep:' . ($essais + 1),
			'message' => $prefixe . ' : le site ne répond pas encore — tentative '
				. ($essais + 1) . ' sur ' . _DASHBOARD_PLUGIN_SILENCES,
		];
	}

	$message = $prefixe . ' : le site n’a pas répondu après ' . _DASHBOARD_PLUGIN_SILENCES
		. ' tentatives. Rien n’a été engagé sur lui : vérifier son état avant de relancer.';

	dashboard_journaliser($id_site, 'plugin_maj', 'erreur', $message, ['prefixe' => $prefixe, 'silences' => $essais]);

	return ['ok' => false, 'message' => $message];
}

/**
 * Un refus de SVP autorise-t-il à revenir au déploiement d'archive ?
 *
 * La distinction est tout le sujet. SVP absent, ou sans aucun paquet local pour
 * ce préfixe : il n'est pas en mesure de traiter ce plugin, l'archive reste le
 * seul chemin.
 *
 * Tout le reste est une **réponse**, et se respecte. Un refus de dépendance, un
 * verrou posé par un administrateur, mais aussi un « aucune mise à jour » : sur
 * un site où SVP suit ce plugin, il a ses raisons de ne pas proposer la version
 * que notre catalogue annonce — un état trop instable, une incompatibilité avec
 * la version de SPIP installée. Déployer l'archive par-dessus reviendrait à
 * installer précisément ce qu'il écarte, et SPIP désactiverait le plugin au
 * recalcul suivant. Mieux vaut le dire et laisser actualiser ses dépôts.
 *
 * @param string $raison Code rendu par l'agent
 * @return bool
 */
function dashboard_chantier_svp_repli($raison) {
	return in_array((string) $raison, ['svp_absent', 'paquet_inconnu', ''], true);
}

/**
 * Une action de la file SVP, et une seule.
 *
 * @param int $id_site
 * @param string $prefixe
 * @param string $version_avant Version de départ, pour le compte rendu final
 * @return array
 */
function dashboard_chantier_plugin_svp_avancer($id_site, $prefixe, $version_avant = '') {
	include_spip('inc/dashboard_journal');
	include_spip('inc/dashboard_sync');

	$reponse = dashboard_operation_plugin_svp_avancer($id_site, $prefixe);
	$data    = (array) ($reponse['data'] ?? []);

	if (empty($reponse['ok'])) {
		// Le site n'a rien répondu — ce qui est exactement ce qu'on attend d'un
		// agent en train de se remplacer lui-même. On ne conclut pas : on ira
		// voir.
		if (dashboard_silence((string) ($reponse['code'] ?? ''))) {
			return [
				'ok'      => true,
				'rester'  => true,
				'reste'   => 'verif:1:' . $version_avant,
				'message' => $prefixe . ' : le site n’a pas répondu — vérification en cours',
			];
		}

		dashboard_journaliser($id_site, 'plugin_maj', 'erreur', $prefixe . ' : ' . (string) $reponse['message'], $data);

		return ['ok' => false, 'message' => $prefixe . ' : ' . (string) $reponse['message']];
	}

	if (empty($data['termine'])) {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'svp:' . $version_avant,
			'message' => $prefixe . ' : ' . (string) ($data['action'] ?? 'action SVP')
				. ' — reste ' . (int) ($data['reste'] ?? 0) . ' action(s)',
		];
	}

	$message = $prefixe . ' : ' . ($version_avant !== '' ? $version_avant : '?')
		. ' → ' . (string) ($data['version_apres'] ?? '?') . ' par SVP';
	$dossier = (string) ($data['dossier'] ?? '');
	if ($dossier !== '') {
		$message .= ' (dossier ' . rtrim($dossier, '/') . ')';
	}

	dashboard_journaliser($id_site, 'plugin_maj', 'ok', $message, $data);
	dashboard_synchroniser($id_site);

	return ['ok' => true, 'reste' => '', 'message' => $message];
}

/**
 * Redemander des nouvelles à un site devenu muet au milieu d'une mise à jour.
 *
 * On ne cherche pas ici à décider si la mise à jour a réussi : l'inventaire d'un
 * site qu'on vient de bousculer est le pire moment pour l'interroger, et la file
 * SVP n'est peut-être pas épuisée. On cherche seulement à savoir **si le site
 * parle à nouveau**. S'il parle, on rend la main à la file SVP, qui dira
 * elle-même où elle en est — et c'est elle, pas nous, qui sait ce qu'il reste à
 * jouer.
 *
 * La synchronisation sert de coup de sonde parce qu'elle fait d'une pierre deux
 * coups : elle établit que l'agent répond, et elle rafraîchit l'inventaire que
 * la mise à jour vient de rendre faux. Ses dépôts sont écartés — les relire
 * prendrait le temps d'une requête entière pour une information dont on n'a pas
 * besoin ici.
 *
 * @param int $id_site
 * @param string $prefixe
 * @param string $version_avant Version de départ, à reporter au compte rendu
 * @param int $essais Nombre de coups de sonde déjà donnés
 * @return array
 */
function dashboard_chantier_plugin_verifier($id_site, $prefixe, $version_avant, $essais) {
	include_spip('inc/dashboard_journal');
	include_spip('inc/dashboard_sync');

	$sync = dashboard_synchroniser($id_site, ['sans_depots' => true]);

	if (!empty($sync['ok'])) {
		// Le site est revenu : la file SVP reprend la main où elle en était.
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'svp:' . $version_avant,
			'message' => $prefixe . ' : le site a répondu de nouveau — reprise de la mise à jour',
		];
	}

	if ($essais < _DASHBOARD_PLUGIN_SILENCES) {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => 'verif:' . ($essais + 1) . ':' . $version_avant,
			'message' => $prefixe . ' : le site ne répond pas encore — tentative '
				. ($essais + 1) . ' sur ' . _DASHBOARD_PLUGIN_SILENCES,
		];
	}

	/* Le site est muet pour de bon. Ce n'est toujours pas la preuve d'un échec :
	   la mise à jour a pu aboutir et laisser le site en panne pour une tout autre
	   raison. Le message le dit, plutôt que d'accuser une opération dont personne
	   ici ne connaît l'issue. */
	$message = $prefixe . ' : le site n’a pas répondu après ' . _DASHBOARD_PLUGIN_SILENCES
		. ' tentatives. La mise à jour a pu aboutir malgré tout : vérifier l’état du site'
		. ' avant de la relancer.';

	dashboard_journaliser($id_site, 'plugin_maj', 'erreur', $message, ['prefixe' => $prefixe, 'silences' => $essais]);

	return ['ok' => false, 'message' => $message];
}

/**
 * Les plugins à mettre à jour, un par avancement.
 *
 * Un plugin par aller-retour : vingt plugins dans une seule requête, c'est la
 * coupure assurée, et l'impossibilité de dire lequel a échoué.
 *
 * @param array $chantier
 * @return array
 */
function dashboard_chantier_etape_plugins($chantier) {
	$id_site = (int) $chantier['id_dashboard_site'];
	$reste = array_values(array_filter(explode(',', (string) $chantier['reste'])));

	/* **Une file reçue ne se reconstitue jamais.** Pour `plugin_maj_choix`, la
	   liste des préfixes est posée à la création du chantier : si elle est vide
	   ici, c'est qu'elle est épuisée, et non qu'il faut aller la chercher. La
	   retomber sur l'inventaire transformerait deux cases cochées en autant de
	   mises à jour que le site a de plugins en retard — sur un parc entier, et
	   sans que rien ne le signale, puisque chacune réussirait.

	   La distinction tient donc à l'opération, pas à l'état de la file : c'est le
	   seul endroit qui dise d'où la file devait venir. */
	if (!$reste && (string) $chantier['operation'] === 'plugin_maj_choix') {
		return ['ok' => true, 'message' => 'Aucun plugin restant'];
	}

	// File vide : c'est le premier passage sur cette étape, il faut la constituer.
	// Une fois le dernier plugin traité, l'étape avance et l'on ne repasse plus
	// ici, donc il n'y a pas de risque de reconstituer une file déjà épuisée.
	if (!$reste) {
		$lignes = sql_allfetsel(
			'prefixe',
			'spip_dashboard_plugins',
			[
				'id_dashboard_site = ' . $id_site,
				'maj_disponible = ' . sql_quote('oui'),
				'distribue = ' . sql_quote('non'),
			],
			'',
			'prefixe'
		);
		$reste = array_column($lignes, 'prefixe');
		if (!$reste) {
			return ['ok' => true, 'message' => 'Aucun plugin à mettre à jour'];
		}
	}

	/* Ce qui a été demandé se mémorise au premier passage, avant que la file ne
	   commence à se vider. Sans cela, l'écran de résultat ne saurait plus quoi
	   confronter à l'inventaire d'après : `reste` est vide au terme, et une liste
	   reconstituée depuis les plugins encore en retard ne mentionnerait jamais
	   ceux qui ont réussi. */
	$detail_lu = json_decode((string) $chantier['detail'], true);
	$demandes  = (is_array($detail_lu) && is_array($detail_lu['demandes'] ?? null))
		? $detail_lu['demandes']
		: $reste;

	$prefixe = (string) array_shift($reste);
	$reponse = dashboard_operation_plugin_maj($id_site, $prefixe);
	$message = (string) $reponse['message'];

	// Un plugin récalcitrant n'annule pas les autres, mais il n'est pas non plus
	// passé sous silence : son échec est retenu et figurera au compte rendu.
	$echecs = dashboard_chantier_echecs($chantier);
	if (empty($reponse['ok'])) {
		if (dashboard_silence((string) ($reponse['code'] ?? ''))) {
			/* Le site s'est tu. Inutile de le sonder ici : l'étape « sync » qui
			   clôt cette opération relira l'inventaire de toute façon, et c'est
			   lui qui dira si la version a bougé. Retenir un échec maintenant
			   ferait figurer au compte rendu une panne peut-être imaginaire. */
			$message = $prefixe . ' : le site n’a pas répondu — l’inventaire final tranchera';
		} else {
			$echecs[$prefixe] = $message;
		}
	}
	$detail = json_encode(['demandes' => $demandes, 'echecs' => $echecs], JSON_UNESCAPED_UNICODE);

	if ($reste) {
		return [
			'ok'      => true,
			'rester'  => true,
			'reste'   => implode(',', $reste),
			'detail'  => $detail,
			'message' => $message . ' — ' . count($reste) . ' restant(s)',
		];
	}

	return ['ok' => true, 'reste' => '', 'detail' => $detail, 'message' => $message];
}

/**
 * Les échecs déjà retenus au cours d'un chantier.
 *
 * @param array $chantier
 * @return array
 */
function dashboard_chantier_echecs($chantier) {
	$detail = json_decode((string) $chantier['detail'], true);

	return is_array($detail['echecs'] ?? null) ? $detail['echecs'] : [];
}

/**
 * Ce qu'il faut retenir d'un chantier arrivé à son terme.
 *
 * @param array $chantier
 * @return string
 */
function dashboard_chantier_bilan($chantier) {
	$site = sql_fetsel(
		['version_spip', 'nb_plugins_maj', 'base_maj'],
		'spip_dashboard_sites',
		'id_dashboard_site = ' . (int) $chantier['id_dashboard_site']
	);

	$echecs = dashboard_chantier_echecs($chantier);
	$bilan = dashboard_chantier_libelle((string) $chantier['operation'], (string) $chantier['cible'])
		. ($echecs ? ' : terminé, ' . count($echecs) . ' en échec (' . implode(', ', array_keys($echecs)) . ')' : ' : terminé');
	if ($site) {
		$bilan .= ' — SPIP ' . $site['version_spip'];
		if ((string) $site['base_maj'] === 'oui') {
			$bilan .= ', base encore en attente de migration';
		}
		if ((int) $site['nb_plugins_maj'] > 0) {
			$bilan .= ', ' . (int) $site['nb_plugins_maj'] . ' plugin(s) encore à mettre à jour';
		}
	}

	return $bilan;
}

/**
 * Nom lisible d'une opération.
 *
 * @param string $operation
 * @param string $cible
 * @return string
 */
function dashboard_chantier_libelle($operation, $cible = '') {
	$libelles = [
		'plugin_maj'      => 'Mise à jour du plugin ' . $cible,
		'plugin_maj_tous' => 'Mise à jour de tous les plugins',
		'plugin_maj_choix' => 'Mise à jour des plugins choisis' . ($cible !== '' ? ' (' . $cible . ')' : ''),
		'depots_maj'      => 'Relecture des dépôts de plugins',
		'core_maj'        => 'Mise à jour du core SPIP',
		'base_maj'        => 'Migration de la base',
	];

	return $libelles[$operation] ?? $operation;
}

/**
 * Résumé d'un chantier en une ligne.
 *
 * @param array $chantier
 * @return string
 */
function dashboard_chantier_resume($chantier) {
	$etapes = dashboard_chantier_etapes((string) $chantier['operation']);
	$rang   = min((int) $chantier['rang'] + 1, max(1, count($etapes)));

	return dashboard_chantier_libelle((string) $chantier['operation'], (string) $chantier['cible'])
		. ' (étape ' . $rang . '/' . max(1, count($etapes)) . ')';
}

/**
 * Les chantiers laissés en plan, que le cron peut reprendre.
 *
 * @param int $limite
 * @return array
 */
function dashboard_chantiers_abandonnes($limite = 5) {
	return sql_allfetsel(
		'*',
		'spip_dashboard_chantiers',
		[
			sql_in('statut', ['attente', 'encours']),
			'date_etape < ' . sql_quote(date('Y-m-d H:i:s', time() - _DASHBOARD_CHANTIER_ABANDON)),
		],
		'',
		'date_etape',
		'0,' . max(1, (int) $limite)
	);
}

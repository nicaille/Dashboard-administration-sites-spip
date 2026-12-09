/**
 * Parcours fonctionnel complet sur un SPIP réellement installé.
 *
 * Le tableau de bord et l'agent sont ici sur le même site : le dashboard
 * s'appaire avec l'agent local, ce qui exerce tout le protocole signé sans
 * dépendre d'un second hébergement.
 */
import { chromium } from '/opt/node22/lib/node_modules/playwright/index.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, existsSync, utimesSync, copyFileSync, unlinkSync } from 'node:fs';

const base = process.env.BASE_URL || 'http://127.0.0.1:8321';
const site = process.env.SITE_DIR;
const bdd = `${site}/config/bases/spip.sqlite`;
const lu = (relatif) => { try { return readFileSync(`${site}/${relatif}`, 'utf8'); } catch { return null; } };

let echecs = 0;
const dit = (titre, ok, detail = '') => {
	if (!ok) { echecs++; }
	console.log(`  ${ok ? 'ok   ' : 'ÉCHEC'} ${titre}${detail ? ' — ' + detail : ''}`);
};

/* Combien de pages ont été relues contre les fuites de squelette. Un contrôle
   qui perd son sujet ne le dit jamais : si ce nombre tombe, c'est que des
   chargements ont cessé de passer par `aller()`. */
let fuites = 0;

/** Interroge la base du site installé. */
const sql = (requete) => execFileSync('php', ['-r',
	`$db=new SQLite3(getenv("BDD"));$r=$db->query(getenv("REQ"));$o=[];while($x=$r->fetchArray(SQLITE3_ASSOC))$o[]=$x;echo json_encode($o);`,
], { env: { ...process.env, BDD: bdd, REQ: requete } }).toString();

/** Écrire dans la base du site, pour poser un état que le parcours ne produit pas. */
const sqlEcrire = (requete) => execFileSync('php', ['-r',
	`$db=new SQLite3(getenv("BDD"));$db->exec(getenv("REQ"));`,
], { env: { ...process.env, BDD: bdd, REQ: requete } }).toString();

/** Une page SPIP en échec affiche une trace PHP ou un bloc d'erreur de squelette. */
async function erreurs(page) {
	const t = await page.locator('body').innerText();
	const pb = [];
	const php = t.match(/(Fatal error|Uncaught|Parse error|Warning:|Notice:)[^\n]{0,200}/);
	if (php) { pb.push('PHP : ' + php[0]); }
	const spip = t.match(/(Erreur SQL|Table SQL[^\n]{0,80}inconnue|Erreur\(s\) dans le squelette)[^\n]{0,160}/i);
	if (spip) { pb.push('SPIP : ' + spip[0]); }
	return pb;
}

/**
 * Traque ce qui ne devrait jamais atteindre l'écran : chaîne de langue brute,
 * bloc de squelette non compilé, nom multilingue, version normalisée par SVP,
 * extension PHP prise pour un plugin.
 */
async function artefacts(page) {
	const t = await page.locator('body').innerText();
	const trouves = [];
	const regles = [
		[/<:[a-z]+:[a-z0-9_]+:>/, 'chaîne de langue non interprétée'],
		[/\[\(#?[a-zA-Z0-9_|={}\s]*\)/, 'bloc de squelette non compilé'],
		[/\[[a-z]{2}\][A-ZÀ-Ÿa-z]/, 'nom multilingue non résolu'],
		[/\b0\d\d\.\d/, 'version normalisée par SVP'],
		[/\bPHP:[A-Z]/, 'extension PHP listée comme plugin'],
	];
	for (const [motif, libelle] of regles) {
		const m = t.match(motif);
		if (m) {
			trouves.push(libelle + ' (' + m[0].slice(0, 40) + ')');
		}
	}
	return trouves;
}

async function ouvrir(page, titre, url) {
	await page.goto(base + url, { waitUntil: 'domcontentloaded' });
	const pb = await erreurs(page);
	dit(titre, pb.length === 0, pb.join(' ; '));
	await sansFuite(page, titre);
	return page.locator('body').innerText();
}

/**
 * Refuse qu'une syntaxe de squelette atteigne le navigateur.
 *
 * Un bloc optionnel cassé ne lève aucune erreur : SPIP rend le bloc entier
 * littéralement — commentaires de squelette compris — et la page reste par
 * ailleurs fonctionnelle. Un seul crochet littéral dans le corps du bloc
 * suffit, et le formulaire du journal en portait un, dans le nom d'un champ à
 * valeurs multiples. Le contrôle qui cherchait « Argument manquant » n'y
 * voyait rien : il cherchait une erreur là où il n'y en a pas.
 *
 * Le contrôle est ici plutôt que sur la page où le défaut est né : il ne coûte
 * rien et il ne peut pas se tromper — une syntaxe d'ouverture de balise n'a
 * aucune raison d'atteindre un navigateur. Il est appelé par `aller()`, donc
 * sur **chaque** chargement de page du parcours, y compris ceux à venir.
 *
 * La vérification statique, elle, ne sait pas le faire : un bloc optionnel
 * s'écrit aussi `[texte(#BALISE)texte]`, si bien qu'un crochet suivi d'autre
 * chose qu'une parenthèse peut parfaitement en ouvrir un.
 */
async function sansFuite(page, ou) {
	const texte = await page.locator('body').innerText();
	const fuite = texte.indexOf('[(');
	fuites++;
	dit(`${ou} : aucune syntaxe de squelette n’atteint le navigateur`,
		fuite === -1,
		fuite === -1 ? '' : texte.slice(Math.max(0, fuite - 40), fuite + 100));
}

/** Va sur une page du site installé, et refuse qu'elle laisse fuir du squelette. */
async function aller(page, url, attente = 'domcontentloaded') {
	await page.goto(base + url, { waitUntil: attente });
	await sansFuite(page, url.replace(/^\/ecrire\/\?exec=/, '').slice(0, 48));

	return page.locator('body').innerText();
}

/**
 * Déclenche un bouton du plugin (les libellés du menu de SPIP se ressemblent).
 *
 * Les actions sont des formulaires POST — le balisage de #BOUTON_ACTION — et
 * non plus des liens : une action qui change l'état d'un site ne se déclenche
 * pas en suivant un lien.
 */
async function bouton(page, libelle) {
	const lien = page.locator('form.bouton_action_post button', { hasText: libelle }).first();
	if (!(await lien.count())) { dit(`bouton « ${libelle} »`, false, 'introuvable'); return ''; }
	// Pas de Promise.all avec la navigation : si le serveur tarde, l'attente
	// conjointe échoue au lieu de laisser l'opération se terminer.
	await lien.click();
	await page.waitForLoadState('domcontentloaded').catch(() => {});
	await page.waitForTimeout(2500);
	const pb = await erreurs(page);
	dit(`opération « ${libelle} »`, pb.length === 0, pb.join(' ; '));
	return page.locator('body').innerText();
}

const nav = await chromium.launch();
const page = await (await nav.newContext({ viewport: { width: 1500, height: 3000 } })).newPage();
page.on('pageerror', (e) => dit('erreur JavaScript', false, e.message));

console.log('\n### Connexion');
await aller(page, '/spip.php?page=login');
await page.fill('input[name="var_login"]', 'admin');
await page.fill('input[name="password"]', 'motdepasse-de-test-1234');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('input[type=submit],button[type=submit]').last().click()]);
await page.waitForTimeout(400);
dit('espace privé accessible', page.url().includes('exec='), page.url());

console.log('\n### Tables installées');
const tables = JSON.parse(sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%dash%' ORDER BY name")).map((t) => t.name);
for (const attendue of ['spip_dashagent_journal', 'spip_dashagent_nonces', 'spip_dashboard_journal',
	'spip_dashboard_plugins', 'spip_dashboard_sauvegardes', 'spip_dashboard_sites']) {
	dit(attendue, tables.includes(attendue));
}

console.log('\n### Migration de schéma depuis une version antérieure');

/* Le parcours installait la base à neuf, donc SPIP ne jouait que l'étape
   `create` : les dix-sept branches de migration des deux plugins n'étaient
   jamais exécutées. C'est par là qu'est passée la régression de la tour
   1.0.46, dont la synchronisation échouait en silence sur une colonne absente.

   `executer.sh` installe donc d'abord une version dont le `schema=` diffère du
   courant, puis pose celle du jour par-dessus. Ce qui se vérifie ici n'est pas
   « la mise à jour a répondu OK » — c'est exactement ce que disait la 1.0.46 —
   mais **l'état de la base après coup**. */

const litSchema = (brut) => Object.fromEntries(
	String(brut || '').trim().split(/\s+/).filter(Boolean)
		.map((p) => p.split('=')).filter((p) => p.length === 2));

const depart = Object.fromEntries(
	String(process.env.MIGRATION_DEPART || '').trim().split(/\s+/).filter(Boolean)
		.map((e) => {
			const [prefixe, reste] = e.split('=');
			const [dossier, avant, cible] = String(reste || '').split(':');
			return [prefixe, { dossier, avant, cible }];
		}));

const schemaAvant = litSchema(process.env.MIGRATION_SCHEMA_AVANT);
const schemaApres = litSchema(process.env.MIGRATION_SCHEMA_APRES);
const branches = litSchema(process.env.MIGRATION_BRANCHES);

let migrationsJouees = 0;
for (const [prefixe, d] of Object.entries(depart)) {
	if (!d.dossier) {
		/* Aucune version à schéma plus ancien dans l'historique : il n'y a rien à
		   jouer, et le dire vaut mieux que passer au vert en silence. */
		dit(`${prefixe} : aucune migration à éprouver`, true,
			`schéma ${d.cible} inchangé dans tout l’historique du préfixe`);
		continue;
	}
	migrationsJouees++;
	/* Le contrôle qui compte : on **part bien d'un schéma antérieur**. Sans lui,
	   le jour où la découverte de version tomberait en panne, tout passerait au
	   vert sur un site neuf — et le trou serait rouvert sans que rien ne le
	   dise. */
	dit(`${prefixe} : la base part du schéma ${d.avant}`,
		schemaAvant[prefixe] === d.avant, `meta lue : ${schemaAvant[prefixe] ?? '(aucune)'}`);
	dit(`${prefixe} : la migration a porté la base en ${d.cible}`,
		schemaApres[prefixe] === d.cible, `meta lue : ${schemaApres[prefixe] ?? '(aucune)'}`);
	dit(`${prefixe} : le schéma a réellement bougé`,
		schemaAvant[prefixe] !== schemaApres[prefixe], `${schemaAvant[prefixe]} → ${schemaApres[prefixe]}`);
	/* Et combien de branches la montée traverse. Sans ce décompte, le jour où
	   la marche par candidats retomberait sur l'avant-dernier schéma, la passe
	   redeviendrait courte sans que rien ne le dise — un test qui perd son
	   sujet ne l'annonce jamais. Un plancher, pas une égalité : le nombre
	   grandit à chaque migration ajoutée. */
	dit(`${prefixe} : la montée traverse plus d’une branche`,
		Number(branches[prefixe] || 0) >= 2, `${branches[prefixe] || 0} branche(s)`);
}

dit('au moins une migration a été jouée', migrationsJouees >= 1,
	`${migrationsJouees} plugin(s) migré(s)`);

/* Et ce que la migration devait produire, dérivé des déclarations et jamais
   d'une liste écrite ici : une liste à la main ne suit pas quand une colonne
   s'ajoute, et c'est la faute déjà payée sur les tables. */
/* Le détail distingue les deux : une sonde qui n'a pas pu charger la fonction
   ne dit rien de la base, et l'afficher comme une table manquante enverrait
   chercher au mauvais endroit. Premier jet, et il a fallu lister les tables à
   la main pour s'en rendre compte. */
const sondeMuette = (v) => v === 'fonction_absente'
	? 'la sonde n’a pas pu charger la fonction — ce n’est pas un verdict sur la base' : null;

dit('toutes les tables déclarées sont présentes après migration',
	process.env.MIGRATION_TABLES === 'oui',
	sondeMuette(process.env.MIGRATION_TABLES) || process.env.MIGRATION_TABLES || '(non mesuré)');
dit('aucune colonne déclarée ne manque après migration',
	String(process.env.MIGRATION_COLONNES || '') === '',
	sondeMuette(process.env.MIGRATION_COLONNES) || process.env.MIGRATION_COLONNES || '(aucune)');

console.log('\n### Pages de l’espace privé');
await ouvrir(page, 'vue du parc', '/ecrire/?exec=dashboard');
await ouvrir(page, 'configuration du tableau de bord', '/ecrire/?exec=configurer_tourdecontrole');
await ouvrir(page, 'configuration de l’agent', '/ecrire/?exec=configurer_tourdecontrole_agent');
await ouvrir(page, 'formulaire de création', '/ecrire/?exec=dashboard_site&new=oui');

// L'agent de test est sur la boucle locale, donc en http : le tableau de bord
// refuse cette URL tant que l'exception n'est pas accordée. À poser avant la
// création, puisque c'est la saisie du formulaire qui est validée.
console.log('\n### Autorisation du http local');
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.check('[name="autoriser_http"]');
await page.locator('form input[type=submit]').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(500);
dit('http local autorisé', (await page.locator('body').innerText()).includes('enregistrée'));

await aller(page, '/ecrire/?exec=dashboard_site&new=oui');

console.log('\n### Création d’un site');
await page.fill('[name="titre"]', 'Site de test');
await page.fill('[name="url_site"]', base + '/');
await page.fill('[name="url_agent"]', base + '/spip.php?action=dashagent');
await page.check('[name="generer_secret"]').catch(() => {});
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(700);
dit('enregistrement sans erreur', (await erreurs(page)).length === 0, (await erreurs(page)).join(' ; '));
const sites = JSON.parse(sql('SELECT titre, statut, substr(secret,1,3) AS prefixe FROM spip_dashboard_sites'));
dit('site enregistré en base', sites.length === 1, JSON.stringify(sites));
dit('secret chiffré, jamais en clair', sites[0]?.prefixe === 'c2:', 'préfixe ' + (sites[0]?.prefixe || '?'));

console.log('\n### Appairage avec l’agent local');
await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
await page.check('[name="generer"]');
for (const op of ['op_infos', 'op_purger', 'op_sauvegarde']) { await page.check(`[name="${op}"]`).catch(() => {}); }
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(500);
const secret = ((await page.locator('body').innerText()).match(/([a-f0-9]{64})/) || [])[1];
dit('secret de l’agent généré', !!secret);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1&modifier=oui');
await page.fill('[name="secret_clair"]', secret || '');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(500);
dit('fiche appairée', (await erreurs(page)).length === 0);

console.log('\n### Synchronisation signée');
await aller(page, '/ecrire/?exec=dashboard');
await bouton(page, 'Synchroniser');
const etat = JSON.parse(sql('SELECT etat, version_spip, php_version, nb_plugins, substr(erreur,1,60) AS erreur FROM spip_dashboard_sites'))[0] || {};
dit('site joignable', etat.etat === 'ok', etat.erreur || '');
dit('version du core remontée', /^\d+\.\d+\.\d+/.test(etat.version_spip || ''), etat.version_spip);
dit('inventaire des plugins remonté', Number(etat.nb_plugins) > 0, etat.nb_plugins + ' plugins');

console.log('\n### Opérations à distance');
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const apresPurge = await bouton(page, 'Vider');
dit('caches réellement vidés', /Caches vidés\s*:\s*\d+/.test(apresPurge), (apresPurge.match(/Caches vidés[^\n]{0,40}/) || [''])[0]);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const apresSauvegarde = await bouton(page, 'Sauvegarder la base');
dit('sauvegarde créée et rapatriée', /rapatri/i.test(apresSauvegarde), (apresSauvegarde.match(/Sauvegarde[^\n]{0,80}/) || [''])[0]);

const sauvegardes = JSON.parse(sql('SELECT fichier, octets, statut FROM spip_dashboard_sauvegardes'));
dit('sauvegarde enregistrée localement', sauvegardes.some((s) => s.statut === 'locale' && Number(s.octets) > 0), JSON.stringify(sauvegardes));

// Le site géré doit voir ce qui a été pris chez lui. Ces fichiers vivent sous
// tmp/, hors espace web : sans ce tableau, son webmestre pouvait refuser qu'on
// en produise, mais pas constater leur existence ni s'en défaire.
const dossierSauvegardes = site + '/tmp/dashagent/sauvegardes';
const surDisque = () => readdirSync(dossierSauvegardes).filter((n) => /\.sql\.gz$/.test(n));

await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
const tableauSauvegardes = page.locator('#sauvegardes');
dit('le site géré liste ses sauvegardes',
	(await tableauSauvegardes.locator('tbody tr').count()) === surDisque().length
		&& surDisque().length > 0,
	(await tableauSauvegardes.locator('tbody tr').count()) + ' ligne(s) pour ' + surDisque().length + ' fichier(s)');
dit('la légende donne le poids total',
	/[0-9].*(o|io)\b/.test(await tableauSauvegardes.locator('caption').innerText()),
	(await tableauSauvegardes.locator('caption').innerText()).replace(/\s+/g, ' ').trim());
dit('aucune balise ne ressort en clair sur la page de l’agent',
	!/#[A-Z_]{3,}|URL_ACTION_AUTEUR/.test(await page.locator('body').innerText()));

// La suppression : une action POST signée, pas un lien.
const supprimer = tableauSauvegardes.locator('form.bouton_action_post button').first();
dit('la suppression est un bouton d’action du thème',
	/\bbtn\b/.test((await supprimer.getAttribute('class')) || '')
		&& /\bbtn_danger\b/.test((await supprimer.getAttribute('class')) || ''),
	(await supprimer.getAttribute('class')) || '');
const avantSuppression = surDisque().length;
// `once` et non `on` : un gestionnaire permanent happerait la confirmation de
// la mise à jour du core, plus loin, qui a déjà le sien — et Playwright refuse
// qu'un même dialogue soit accepté deux fois.
page.once('dialog', (d) => d.accept());
await supprimer.click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(1200);
dit('le fichier est réellement supprimé du site',
	surDisque().length === avantSuppression - 1,
	avantSuppression + ' → ' + surDisque().length);
dit('la suppression rend la main sous son encadré',
	page.url().includes('#sauvegardes'), page.url());
dit('la suppression est annoncée',
	/supprim/i.test(await page.locator('.reponse_formulaire').last().innerText()),
	(await page.locator('.reponse_formulaire').last().innerText()).trim());
dit('la suppression est inscrite au journal du site',
	/sauvegarde_supprimer/.test(await page.locator('body').innerText()));

console.log('\n### Une sauvegarde qui se découpe en tranches');

/*
 * L'export se fait par tranches bornées en temps, pour passer sous la patience
 * d'un cache en frontal. Sur une base de test, la première tranche suffirait —
 * on ramène donc le budget à zéro le temps de ce passage, ce qui force une
 * tranche par lot de lignes et exerce pour de bon la reprise : troncature au
 * dernier point de contrôle, structure non réécrite, rang repris là où il en
 * était.
 */
const optionsChemin = site + '/config/mes_options.php';
const optionsAvant = readFileSync(optionsChemin, 'utf8');
writeFileSync(optionsChemin, optionsAvant + "\ndefine('_DASHAGENT_SAUVEGARDE_BUDGET', 0);\n");
/* Le serveur intégré tourne sous le SAPI « cli-server », pour lequel opcache
   est gouverné par `opcache.enable` — et non par `opcache.enable_cli`, qu'on
   croit seul en cause. Un fichier réécrit peut donc rester invisible le temps
   de `opcache.revalidate_freq`, deux secondes par défaut : le parcours ne
   voyait alors aucun découpage, sans que rien ne désigne le coupable. Le
   lanceur met ce délai à zéro ; ce battement couvre le serveur lancé à la
   main. */
await page.waitForTimeout(2500);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const apresDecoupee = await bouton(page, 'Sauvegarder la base');
// Le libellé du bouton commence lui aussi par « Sauvegarde… » : c'est la ligne
// du compte rendu qu'on veut, celle qui porte le poids entre parenthèses.
const compteRendu = (apresDecoupee.match(/Sauvegarde (?:créée|retrouvée)[^\n]{0,160}/) || [''])[0];
dit('un export découpé aboutit et se rapatrie', /rapatri/i.test(apresDecoupee), compteRendu);
dit('et il a réellement pris plusieurs tranches',
	/\b([2-9]|\d{2,}) tranches/.test(apresDecoupee), compteRendu || apresDecoupee.slice(0, 160));

writeFileSync(optionsChemin, optionsAvant);
await page.waitForTimeout(2500);

/*
 * Le fichier produit porte un membre gzip par tranche. Le contrôle au
 * rapatriement l'a déjà accepté — c'est ce que dit « rapatri » ci-dessus ; on
 * le relit ici d'une autre main, pour voir les membres et retrouver la marque
 * de fin. Piège à retenir : `gzdecode()` ne rend que le **premier** membre.
 */
try {
	const verdict = execFileSync('php', ['-r', `
		$dir = getenv('SITE') . '/tmp/dashboard/sauvegardes';
		$f = null;
		foreach (glob($dir . '/*/*.sql.gz') ?: [] as $c) { $f = $c; }
		if (!$f) { echo 'AUCUN_FICHIER'; exit; }
		$brut = file_get_contents($f);
		$sql = ''; $depart = 0; $membres = 0;
		while ($depart < strlen($brut)) {
			$ctx = inflate_init(ZLIB_ENCODING_GZIP);
			$morceau = @inflate_add($ctx, substr($brut, $depart));
			if ($morceau === false) { echo 'REFUS_ZLIB'; exit; }
			$sql .= $morceau;
			$lu = (int) inflate_get_read_len($ctx);
			if ($lu <= 0) { echo 'MEMBRE_VIDE'; exit; }
			$depart += $lu; $membres++;
		}
		if (strpos($sql, '-- fin de sauvegarde') === false) { echo 'SANS_MARQUE:' . $membres; exit; }
		if (strlen($sql) <= strlen((string) gzdecode($brut))) { echo 'UN_SEUL_MEMBRE:' . $membres; exit; }
		echo 'OK:' . $membres . ' membres, ' . strlen($sql) . ' octets';
	`], { env: { ...process.env, SITE: site } }).toString();
	dit('l’archive rapatriée porte plusieurs membres et se relit en entier',
		verdict.startsWith('OK:'), verdict);
} catch (e) {
	dit('l’archive rapatriée porte plusieurs membres et se relit en entier', false, e.message.slice(0, 160));
}

console.log('\n### Mise à jour d’un plugin');
await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
await page.check('[name="op_plugin_maj"]').catch(() => {});
await page.locator('form input[type=submit]').last().click();
await page.waitForTimeout(700);

await aller(page, '/ecrire/?exec=dashboard');
await bouton(page, 'Synchroniser');

console.log('\n### Vue d’ensemble : relire les dépôts du parc');

// Pour voir un catalogue périmé il faut en avoir un : on coupe le
// rafraîchissement automatique, on vieillit le dépôt de trois jours, puis on
// relève l'inventaire — qui n'y touchera donc pas. Couper le rafraîchissement
// ne fait pas taire l'avertissement : c'est le cas où plus rien ne rajeunit le
// catalogue, et l'âge s'apprécie alors sur la validité par défaut d'un jour.
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="fraicheur_depots"]', '0');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(500);
sqlEcrire("UPDATE spip_depots SET maj = datetime('now', '-3 days')");
await aller(page, '/ecrire/?exec=dashboard');
await bouton(page, 'Synchroniser');

const fraicheur = page.locator('#depots');
dit('la fraîcheur des catalogues est affichée sur le parc',
	/3 jour/.test(await fraicheur.innerText()), (await fraicheur.innerText()).replace(/\s+/g, ' ').trim());
dit('un catalogue périmé est signalé',
	(await page.locator('#depots.dashboard-depots-perimes').count()) === 1);
dit('le compte du parc est celui des sites',
	(await page.locator('.dashboard-synthese li').last().innerText()).trim().startsWith(
		String(JSON.parse(sql('SELECT SUM(nb_plugins_maj) AS n FROM spip_dashboard_sites'))[0].n)),
	(await page.locator('.dashboard-synthese li').last().innerText()).replace(/\s+/g, ' ').trim());

// Le tour du parc, un site à la fois : c'est ce qui rend le compte réel.
const relire = page.locator('[data-parc-action="depots"]:not([data-parc-selection])');
dit('un bouton relit les dépôts de tout le parc', (await relire.count()) === 1);
await relire.click();
await page.waitForFunction(() => !document.querySelector('[data-parc-action="depots"]:not([data-parc-selection])')
	|| !document.querySelector('.dashboard-depots-perimes'), null, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(2500);

const relu = JSON.parse(sql("SELECT maj FROM spip_depots ORDER BY maj DESC LIMIT 1"))[0].maj;
dit('le catalogue a bien été relu', (Date.now() - Date.parse(relu.replace(' ', 'T'))) < 10 * 60 * 1000, relu);
await aller(page, '/ecrire/?exec=dashboard');
dit('plus de catalogue périmé après le tour du parc',
	(await page.locator('#depots.dashboard-depots-perimes').count()) === 0,
	(await page.locator('#depots').innerText()).replace(/\s+/g, ' ').trim());
// Un second tour, sur un catalogue qui n'a pas changé depuis le premier. C'est
// le cas qui figeait le parc : SVP réécrit alors le même `sha_paquets` en
// comptant sur ON UPDATE CURRENT_TIMESTAMP pour dater le dépôt, ce que MySQL ne
// fait pas quand l'UPDATE n'altère rien. Le dépôt restait « à relire », et le
// navigateur redemandait le même site sans fin.
//
// Le dépôt est vieilli d'abord : sans cela il a moins d'une minute et le
// plancher de fraîcheur le déclare à jour, si bien que rien ne serait relu.
// Ce banc tourne sur SQLite, où SPIP date la ligne de lui-même : le test
// n'oppose donc pas les deux moteurs, il vérifie l'invariant qui compte —
// après un tour, le dépôt est daté, et le tour s'achève.
sqlEcrire("UPDATE spip_depots SET maj = datetime('now', '-2 days')");
await aller(page, '/ecrire/?exec=dashboard');
const avantSecondTour = JSON.parse(sql('SELECT maj FROM spip_depots ORDER BY id_depot LIMIT 1'))[0].maj;
await page.locator('[data-parc-action="depots"]:not([data-parc-selection])').click();
await page.waitForFunction(() => /Termin|suivant/.test(
	(document.querySelector('.dashboard-depots-avancement') || {}).textContent || ''), null, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(2500);
const apresSecondTour = JSON.parse(sql('SELECT maj FROM spip_depots ORDER BY id_depot LIMIT 1'))[0].maj;
dit('un catalogue inchangé est daté quand même',
	apresSecondTour !== avantSecondTour, avantSecondTour + ' → ' + apresSecondTour);
dit('le dépôt n’est plus annoncé à relire',
	(await page.locator('#depots.dashboard-depots-perimes').count()) === 0,
	(await page.locator('#depots').innerText()).replace(/\s+/g, ' ').trim());

/*
 * La copie locale du catalogue, et ce que le banc peut en dire.
 *
 * SVP passe par `copie_locale($url, 'modif')`, qui ne retélécharge que si le
 * serveur annonce le fichier plus récent que la copie rangée sous
 * `IMG/distant/`. En production, cette copie est redatée à chaque vérification
 * même sans rapatriement : une vérification faite pendant qu'un cache servait
 * l'ancien fichier la rend définitivement « plus récente » que le catalogue
 * publié, et plus rien n'est jamais rapatrié.
 *
 * **Ce verrou-là ne se reproduit pas ici** : `php -S` ne répond pas aux requêtes
 * conditionnelles, il renvoie le fichier entier quoi qu'on lui demande. Ce banc
 * ne peut donc prouver que le fait acquis — le forçage remplace bien la copie
 * locale, jusqu'à celle qu'on a falsifiée et datée dans le futur.
 *
 * Que le forçage **efface** cette copie, c'est `tests/test_structure.php` qui
 * l'exige, en confrontant les deux bouts : retirer l'effacement fait tomber son
 * contrôle, là où le parcours d'intégration reste au vert.
 */
const copies = existsSync(site + '/IMG/distant/xml')
	? readdirSync(site + '/IMG/distant/xml').filter((n) => /\.xml$/.test(n))
	: [];
dit('SVP garde une copie locale du catalogue sous IMG/distant/', copies.length > 0,
	copies.join(', ') || '(aucune)');

if (copies.length) {
	const copie = site + '/IMG/distant/xml/' + copies[0];
	const vrai = readFileSync(copie, 'utf8');
	/* Une copie modifiée, et datée dans le futur : sans effacement, aucune
	   relecture ne peut plus la remplacer. Le marqueur est un commentaire XML,
	   donc la copie reste analysable — c'est son remplacement qu'on éprouve,
	   pas la robustesse de l'analyseur de SVP. */
	writeFileSync(copie, vrai + '\n<!-- copie falsifiee -->\n');
	const futur = Math.floor(Date.now() / 1000) + 86400;
	utimesSync(copie, futur, futur);
	const falsifie = readFileSync(copie, 'utf8');
	// Le test doit d'abord prouver qu'il a bien posé son piège : une
	// falsification qui ne falsifie rien ferait passer la suite à vide.
	dit('la copie locale a bien été falsifiée', falsifie !== vrai);

	sqlEcrire("UPDATE spip_depots SET maj = datetime('now', '-2 days')");
	await aller(page, '/ecrire/?exec=dashboard');
	await page.locator('[data-parc-action="depots"]:not([data-parc-selection])').click();
	await page.waitForFunction(() => /Termin|suivant/.test(
		(document.querySelector('.dashboard-depots-avancement') || {}).textContent || ''), null, { timeout: 60000 }).catch(() => {});
	await page.waitForTimeout(2500);

	const apres = existsSync(copie) ? readFileSync(copie, 'utf8') : '';
	dit('une copie locale falsifiée et datée dans le futur ne survit pas au forçage',
		apres !== falsifie,
		apres === '' ? 'copie absente' : (apres === vrai ? 'catalogue rétabli' : 'copie changée'));
	const compteRenduDepots = (await page.locator('.dashboard-depots-avancement').innerText().catch(() => '')) || '';
	dit('et le compte rendu ne crie pas au loup quand le catalogue est bien revenu',
		!/pas été téléchargé/.test(compteRenduDepots),
		compteRenduDepots.replace(/\s+/g, ' ').trim().slice(0, 160));
}

dit('le compte du parc reste celui des sites',
	(await page.locator('.dashboard-synthese li').last().innerText()).trim().startsWith(
		String(JSON.parse(sql('SELECT SUM(nb_plugins_maj) AS n FROM spip_dashboard_sites'))[0].n)),
	(await page.locator('.dashboard-synthese li').last().innerText()).replace(/\s+/g, ' ').trim());

// Le badge « N à mettre à jour » du tableau du parc nomme au survol les plugins
// concernés : le décompte seul obligeait à ouvrir la fiche du site pour savoir
// lesquels. Vérifié ici, tant que zzztest attend encore sa 1.0.1.
const badgeMaj = page.locator('td .dashboard-survol').first();
dit('le badge des mises à jour est présent dans le tableau du parc', (await badgeMaj.count()) === 1);

if (await badgeMaj.count()) {
	const liste = badgeMaj.locator('.dashboard-survol-liste');

	// Fermée au repos : une liste toujours visible encombrerait le tableau.
	dit('la liste des plugins est masquée au repos', !(await liste.isVisible()));

	await badgeMaj.hover();
	const nomme = (await liste.innerText()).trim();
	dit('le survol du badge nomme les plugins à mettre à jour',
		/Plugin de test/.test(nomme), nomme.replace(/\s+/g, ' ').slice(0, 80));

	// Un nom par ligne : autant de <br /> que d'intervalles entre les noms.
	const sauts = await liste.locator('br').count();
	const noms = nomme.split('\n').map((l) => l.trim()).filter(Boolean).length;
	dit('un plugin par ligne', sauts === Math.max(0, noms - 1), `${noms} nom(s), ${sauts} saut(s)`);

	// Le clavier ouvre la même liste : un survol à la souris n'est pas une
	// interface. La souris est écartée d'abord, sans quoi le survol masquerait
	// le résultat du focus.
	await page.mouse.move(0, 0);
	dit('la liste se referme quand la souris s’éloigne', !(await liste.isVisible()));
	await badgeMaj.focus();
	dit('le focus clavier ouvre la même liste', await liste.isVisible());

	// Le badge et sa liste se répondent, pour un lecteur d'écran.
	const decrit = await badgeMaj.getAttribute('aria-describedby');
	dit('le badge désigne sa liste', !!decrit && decrit === (await liste.getAttribute('id')), decrit || 'aucun');

	// Ce qui vient d'un site géré reste inerte, ici comme ailleurs.
	dit('la liste survolée ne porte aucun balisage venu du site',
		!/<(svg|script|img|details|iframe)/i.test(await liste.innerHTML()));

	/* Avec un seul plugin en attente, le séparateur n'est jamais exercé : le
	   test passerait aussi bien si le <br /> était mal placé. On en ajoute donc
	   un second, le temps de la vérification, avec un nom qui prouve au passage
	   que rien de ce qui vient du site ne s'exécute. */
	sqlEcrire("INSERT INTO spip_dashboard_plugins"
		+ " (id_dashboard_site, prefixe, nom, version, version_disponible, maj_disponible, distribue)"
		+ " VALUES (1, 'ZZZDEUX', 'Deuxieme <svg onload=alert(1)> plugin', '1.0.0', '2.0.0', 'oui', 'non')");
	await aller(page, '/ecrire/?exec=dashboard');

	const badgeDeux = page.locator('td .dashboard-survol').first();
	const listeDeux = badgeDeux.locator('.dashboard-survol-liste');
	await badgeDeux.hover();
	const deuxNoms = (await listeDeux.innerText()).trim().split('\n').map((l) => l.trim()).filter(Boolean);

	dit('deux plugins en attente donnent deux noms',
		deuxNoms.length === 2, deuxNoms.join(' | '));
	dit('un saut de ligne sépare les deux noms, sans en ajouter à la fin',
		(await listeDeux.locator('br').count()) === 1,
		String(await listeDeux.locator('br').count()));
	/* Le tri est bien celui des noms. Le premier n'est pas comparé par son début :
	   SPIP préfixe de son marqueur « ⚠️ » un texte qu'il juge dangereux, ce que
	   fait ici le nom hostile injecté exprès. */
	dit('les noms sont triés',
		/Deuxieme/.test(deuxNoms[0]) && /^Plugin de test$/.test(deuxNoms[1]), deuxNoms.join(' | '));
	dit('un nom de plugin hostile reste inerte dans la liste',
		!/<svg/i.test(await listeDeux.innerHTML()) && /onload/.test(await listeDeux.innerText()),
		(await listeDeux.innerHTML()).replace(/\s+/g, ' ').slice(0, 120));

	sqlEcrire("DELETE FROM spip_dashboard_plugins WHERE prefixe = 'ZZZDEUX'");
	await aller(page, '/ecrire/?exec=dashboard');
}

// Rendre au parc son rafraîchissement automatique pour la suite du parcours.
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="fraicheur_depots"]', '86400');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(500);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');

const ligneMaj = page.locator('tr', { hasText: 'ZZZTEST' });
dit('mise à jour proposée pour ZZZTEST', await ligneMaj.count() > 0);

// L'onglet porte deux décomptes tant qu'un plugin est en retard : le total, et
// le nombre à mettre à jour — la seule information de cet onglet qui appelle un
// geste, d'où les couleurs de l'alerte.
const compteurs = page.locator('#onglet-plugins .dashboard-compteur');
dit('l’onglet « Plugins » porte deux décomptes', (await compteurs.count()) === 2,
	(await compteurs.allInnerTexts()).map((t) => t.trim()).join(' | '));
const enRetard = page.locator('#onglet-plugins .dashboard-compteur-maj');
const surlignees = await page.locator('#panneau-plugins tr.dashboard-ligne-maj').count();
dit('le décompte des mises à jour est celui de la liste',
	(await enRetard.innerText()).trim() === String(surlignees),
	(await enRetard.innerText()).trim() + ' en pastille, ' + surlignees + ' lignes surlignées');
dit('la pastille des mises à jour s’explique au survol',
	/mettre à jour/.test((await enRetard.getAttribute('title')) || ''),
	(await enRetard.getAttribute('title')) || '');

// La pastille compte ce qu'on peut faire, pas ce qui existe : un plugin livré
// avec SPIP suit le core, il n'a pas de bouton et « Tout mettre à jour » ne le
// prend pas. L'y compter laisserait la pastille allumée après une mise à jour
// réussie, sans rien pour l'éteindre.
const realisables = JSON.parse(sql(
	"SELECT COUNT(*) AS n FROM spip_dashboard_plugins WHERE maj_disponible = 'oui' AND distribue = 'non'"))[0].n;
const enregistre = JSON.parse(sql(
	'SELECT nb_plugins_maj AS n FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0].n;
dit('le décompte enregistré est celui des mises à jour réalisables',
	String(enregistre) === String(realisables),
	enregistre + ' enregistré(s) pour ' + realisables + ' réalisable(s)');

// La couleur est le message : vérifier la classe ne prouverait rien, le thème
// du privé ayant déjà donné du blanc sur blanc à des boutons bien classés.
const teinte = await enRetard.evaluate((n) => {
	const s = getComputedStyle(n);
	return { fond: s.backgroundColor, texte: s.color };
});
dit('la pastille est jaune et son texte rouge',
	teinte.fond === 'rgb(255, 233, 176)' && teinte.texte === 'rgb(164, 0, 28)',
	'fond ' + teinte.fond + ', texte ' + teinte.texte);

// Le bouton d'ensemble annonce combien de plugins il va reprendre. Ce décompte
// dans le libellé est ce qui avait cassé l'appel : une balise entre parenthèses
// dans l'argument d'une autre, et tout ressortait en clair sur la page.
const toutMaj = page.locator('#panneau-plugins form.bouton_action_post button', { hasText: 'Tout mettre à jour' });
dit('le bouton d’ensemble porte son décompte',
	(await toutMaj.count()) === 1
		&& (await toutMaj.innerText()).trim() === 'Tout mettre à jour (' + surlignees + ')',
	(await toutMaj.count()) ? (await toutMaj.innerText()).trim() : 'bouton absent');
const boutonMaj = ligneMaj.locator('form.bouton_action_post button').first();
if (await boutonMaj.count()) {
	await boutonMaj.click();
	await page.waitForLoadState('domcontentloaded').catch(() => {});
	await page.waitForTimeout(1000);
	dit('mise à jour sans erreur', (await erreurs(page)).length === 0, (await erreurs(page)).join(' ; '));

	// Une mise à jour de plugin est elle aussi un chantier : sauvegarde d'abord,
	// remplacement ensuite, inventaire pour finir.
	const issuePlugin = await attendreChantier(page, 120);
	dit('le chantier du plugin arrive à son terme', issuePlugin.fini, 'dernière étape vue : ' + issuePlugin.dernier);
	await page.waitForTimeout(1000);

	// Deux lignes au journal : le remplacement, qui nomme la transition, puis la
	// conclusion du chantier.
	const lignesPlugin = JSON.parse(sql(
		"SELECT message FROM spip_dashboard_journal WHERE operation = 'plugin_maj' ORDER BY id_dashboard_journal"
	)).map((l) => String(l.message));
	dit('version passée de 1.0.0 à 1.0.1', lignesPlugin.some((m) => /1\.0\.0\s*→\s*1\.0\.1/.test(m)),
		lignesPlugin.join(' | '));
	// C'est SVP qui a travaillé, pas notre déploiement d'archive : il connaît
	// les dépendances, et il range les plugins là où il sait les retrouver.
	dit('la mise à jour est passée par SVP', lignesPlugin.some((m) => /par SVP/.test(m)),
		lignesPlugin.join(' | '));
	dit('le journal nomme le dossier retenu', lignesPlugin.some((m) => /dossier auto\/zzztest\/v1\.0\.1/.test(m)),
		lignesPlugin.join(' | '));
} else {
	dit('bouton de mise à jour présent', false);
}

// SVP dépose la nouvelle version dans plugins/auto/<prefixe>/v<version>, sa
// convention : rien n'est écrasé, et le dossier dit quelle version il contient.
const versionFichier = execFileSync('php', ['-r',
	`$x=@file_get_contents(getenv('SITE').'/plugins/auto/zzztest/v1.0.1/paquet.xml'); preg_match('/version="([^"]+)"/',(string)$x,$m); echo $m[1] ?? '?';`,
], { env: { ...process.env, SITE: site } }).toString();
dit('la nouvelle version est dans le dossier versionné de SVP', versionFichier === '1.0.1',
	'paquet.xml en ' + versionFichier);
dit('le marqueur 1.0.1 accompagne la nouvelle version',
	(lu('plugins/auto/zzztest/v1.0.1/marqueur.txt') || '').includes('1.0.1'),
	String(lu('plugins/auto/zzztest/v1.0.1/marqueur.txt')));
dit('l’ancienne version est toujours là, intacte',
	(lu('plugins/zzztest/marqueur.txt') || '').includes('1.0.0'), String(lu('plugins/zzztest/marqueur.txt')));

// L'inventaire de SVP doit avoir suivi : sans cela le site géré continue
// d'annoncer l'ancienne version à son propre administrateur.
// Le catalogue du dépôt est relu avant toute décision de mise à jour : c'est lui
// qui dit quelles versions existent, et il ne se rafraîchit pas tout seul. Sa
// date de relecture le prouve mieux qu'un message aperçu au vol.
const depotRelu = execFileSync('php', ['-r',
	`$db=new SQLite3(getenv('BDD'));echo (string) $db->querySingle('SELECT maj FROM spip_depots ORDER BY maj DESC LIMIT 1');`,
], { env: { ...process.env, BDD: bdd } }).toString().trim();
dit('le catalogue du dépôt a été relu à l’instant',
	depotRelu !== '' && (Date.now() - Date.parse(depotRelu.replace(' ', 'T'))) < 10 * 60 * 1000, depotRelu);

// Et le tableau de bord en garde la fraîcheur, pour pouvoir la montrer.
const depotsVus = execFileSync('php', ['-r',
	`$db=new SQLite3(getenv('BDD'));$i=json_decode((string) $db->querySingle('SELECT infos FROM spip_dashboard_sites WHERE id_dashboard_site=1'),true);echo count($i['depots'] ?? []),':',($i['depots'][0]['age'] ?? 'nul');`,
], { env: { ...process.env, BDD: bdd } }).toString().trim();
dit('la fraîcheur des dépôts est remontée au parc', /^1:\d+$/.test(depotsVus), depotsVus);

// SVP range les versions normalisées : « 1.0.1 » s'y écrit « 001.000.001 ».
const paquetLocal = execFileSync('php', ['-r',
	`$db=new SQLite3(getenv('BDD'));$r=$db->querySingle('SELECT pa.version FROM spip_paquets pa JOIN spip_plugins pl ON pl.id_plugin=pa.id_plugin WHERE pa.id_depot=0 AND pl.prefixe="ZZZTEST" ORDER BY pa.version DESC',true);echo $r['version'] ?? '?';`,
], { env: { ...process.env, BDD: bdd } }).toString();
dit('l’inventaire local de SVP a suivi', paquetLocal === '001.000.001', paquetLocal);

// Le remplacement des fichiers ne doit pas désactiver les plugins : « raz »
// sur une liste partielle couperait le dashboard et l'agent eux-mêmes. Et
// changer de dossier ne doit pas non plus les perdre : SPIP tient sa liste par
// dossier, pas par préfixe.
const dossierActif = execFileSync('php', ['-r',
	`$db=new SQLite3(getenv('BDD'));$a=unserialize($db->querySingle('SELECT valeur FROM spip_meta WHERE nom="plugin"'));echo $a['ZZZTEST']['dir'] ?? '?';`,
], { env: { ...process.env, BDD: bdd } }).toString();
dit('SPIP a suivi le plugin dans son nouveau dossier', dossierActif === 'auto/zzztest/v1.0.1', dossierActif);

const actifs = execFileSync('php', ['-r',
	`$db=new SQLite3(getenv('BDD'));$k=array_keys(unserialize($db->querySingle('SELECT valeur FROM spip_meta WHERE nom="plugin"')));echo implode(',',array_intersect(['TOURDECONTROLE','TOURDECONTROLE_AGENT','ZZZTEST'],$k));`,
], { env: { ...process.env, BDD: bdd } }).toString();
dit('aucun plugin désactivé par la mise à jour', actifs.split(',').filter(Boolean).length === 3, actifs);

console.log('\n### Rendu des pages');
for (const [nom, url] of [
	['parc', '/ecrire/?exec=dashboard'],
	['fiche du site', '/ecrire/?exec=dashboard_site&id_dashboard_site=1'],
	['configuration', '/ecrire/?exec=configurer_tourdecontrole'],
	['configuration de l’agent', '/ecrire/?exec=configurer_tourdecontrole_agent'],
]) {
	await aller(page, url);
	const trouves = await artefacts(page);
	dit(`${nom} : rien d’étranger à l’écran`, trouves.length === 0, trouves.join(' | '));
}

console.log('\n### Habillage repris du privé');

// Les boutons du plugin doivent être ceux du thème : sans `.btn`, ils héritent
// du style des `button` nus, dont le texte est blanc — d'où des libellés
// invisibles sur les fonds clairs qu'on leur donnait.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const classesBoutons = await page.locator('form.bouton_action_post button').evaluateAll(
	(b) => b.map((n) => n.className));
dit('des actions sont proposées', classesBoutons.length > 3, classesBoutons.length + ' boutons');
dit('chaque bouton d’action porte la classe du thème',
	classesBoutons.every((c) => /\bbtn\b/.test(c)),
	classesBoutons.filter((c) => !/\bbtn\b/.test(c)).join(' | '));
dit('aucun bouton maison ne subsiste',
	(await page.locator('.dashboard-bouton').count()) === 0);

// Un libellé qui porte un décompte se calcule à part : une balise entre
// parenthèses glissée dans l'argument d'une autre désorganise l'analyse, et
// c'est alors tout l'appel qui ressort en clair au milieu de la page.
const corpsFiche = await page.locator('#panneau-plugins').innerText();
dit('aucun appel de balise ne ressort en clair',
	!/URL_ACTION_AUTEUR|BOUTON_ACTION|#[A-Z_]{3,}/.test(corpsFiche),
	(corpsFiche.match(/(URL_ACTION_AUTEUR|BOUTON_ACTION|#[A-Z_]{3,})/) || [''])[0]);

// L'encadré de la colonne de gauche : le titre vit dans le corps de la boîte.
const encadre = await page.locator('.box.nav-dashboard').innerHTML();
dit('le titre de l’encadré est dans le corps de la boîte',
	/<div class="box__body clearfix">\s*<h2 class="box__title">/.test(encadre),
	encadre.replace(/\s+/g, ' ').slice(0, 90));

// Chaque action rend la main sous l'encadré qui l'a déclenchée, sans quoi la
// page revient en haut et le compte rendu reste hors de vue.
const ancres = await page.locator('form.bouton_action_post').evaluateAll(
	(f) => f.map((n) => decodeURIComponent(n.getAttribute('action') || '')));
dit('les actions reviennent à leur encadré',
	ancres.filter((a) => /#(etat|caches|plugins|sauvegardes|core)\b/.test(a)).length >= 4,
	ancres.filter((a) => !/#/.test(a)).length + ' sans ancre');

// Les trois vues de la liste des plugins.
const filtres = page.locator('.dashboard-filtres a, .dashboard-filtres .on');
dit('trois vues pour la liste des plugins', (await filtres.count()) === 3,
	(await filtres.count()) + ' vues');
const compte = async (url) => {
	await aller(page, url);
	return page.locator('#panneau-plugins tbody tr').count();
};
const tous = await compte('/ecrire/?exec=dashboard_site&id_dashboard_site=1&vue=tous');
const installes = await compte('/ecrire/?exec=dashboard_site&id_dashboard_site=1&vue=installes');
const livres = await compte('/ecrire/?exec=dashboard_site&id_dashboard_site=1&vue=distribues');
dit('la vue « installés » écarte les plugins livrés avec SPIP',
	installes > 0 && installes < tous, installes + ' sur ' + tous);

// Sans rien demander, on arrive sur ce que l'hébergeur du site a installé :
// c'est la seule vue où un bouton de mise à jour a un sens.
const defaut = await compte('/ecrire/?exec=dashboard_site&id_dashboard_site=1');
dit('« installés » est la vue par défaut', defaut === installes && defaut < tous,
	defaut + ' lignes, contre ' + installes + ' pour « installés » et ' + tous + ' pour « tous »');
dit('la vue par défaut est celle qui est exposée',
	(await page.locator('.dashboard-filtres li').first().innerText()).trim()
		=== (await page.locator('.dashboard-filtres li span, .dashboard-filtres li strong').first().innerText()).trim(),
	(await page.locator('.dashboard-filtres li span, .dashboard-filtres li strong').allInnerTexts()).join(' | '));
dit('la vue « livrés avec SPIP » écarte les autres',
	livres > 0 && livres < tous, livres + ' sur ' + tous);
dit('les deux vues se partagent la liste', installes + livres === tous,
	installes + ' + ' + livres + ' = ' + tous);

console.log('\n### Onglets « Plugins » et « PHP »');
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const panneauPlugins = page.locator('#panneau-plugins');
const panneauPhp = page.locator('#panneau-php');
// Trois onglets, quatre quand le site géré a le plugin SPIP WAF : celui-là
// n'apparaît que là où il a un sens.
const ongletsAttendus = 3 + (await page.locator('#onglet-waf').count());
dit('les onglets attendus sont présents',
	(await page.locator('[data-dashboard-onglets] [role="tab"]').count()) === ongletsAttendus,
	(await page.locator('[data-dashboard-onglets] [role="tab"]').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim()).join(' | '));
dit('« Plugins » ouvert par défaut', (await panneauPlugins.isVisible()) && !(await panneauPhp.isVisible()));

// Le parc est à jour à ce stade : la pastille d'alerte a disparu. Une pastille
// à zéro serait du bruit, et l'œil finirait par ne plus la voir du tout.
dit('un parc à jour n’affiche pas de pastille d’alerte',
	(await page.locator('#onglet-plugins .dashboard-compteur-maj').count()) === 0
		&& (await page.locator('#onglet-plugins .dashboard-compteur').count()) === 1,
	(await page.locator('#onglet-plugins').innerText()).replace(/\s+/g, ' ').trim());

await page.locator('#onglet-php').click();
await page.waitForTimeout(200);
dit('le clic bascule sur « PHP »', !(await panneauPlugins.isVisible()) && (await panneauPhp.isVisible()));
dit('onglet « PHP » marqué sélectionné', (await page.locator('#onglet-php').getAttribute('aria-selected')) === 'true');

const nbPhp = await page.locator('#panneau-php tbody tr').count();
dit('extensions PHP listées', nbPhp > 0, nbPhp + ' ligne(s)');
const compteurPhp = (await page.locator('#onglet-php .dashboard-compteur').innerText()).trim();
dit('compteur cohérent avec le tableau', compteurPhp === String(nbPhp), compteurPhp + ' vs ' + nbPhp);

const origines = await page.locator('#panneau-php tbody tr td:last-child').evaluateAll(
	(l) => [...new Set(l.map((c) => c.innerText.replace(/\s+/g, ' ').trim()))]);
dit('chaque ligne porte une origine', origines.length > 0 && !origines.includes(''), origines.slice(0, 3).join(' / '));

// La flèche gauche revient sur l'onglet précédent : la navigation au clavier
// fait partie du contrat d'un jeu d'onglets.
await page.locator('#onglet-php').press('ArrowLeft');
await page.waitForTimeout(200);
dit('flèche gauche : retour à « Plugins »', (await panneauPlugins.isVisible()) && !(await panneauPhp.isVisible()));

// Et vers la droite, jusqu'au troisième onglet.
await page.locator('#onglet-plugins').press('ArrowRight');
await page.locator('#onglet-php').press('ArrowRight');
await page.waitForTimeout(200);
dit('flèche droite : jusqu’à « Serveur »',
	(await page.locator('#panneau-serveur').isVisible()) && !(await panneauPhp.isVisible()));
// Le dernier onglet dépend du site : « Serveur », ou « SPIP WAF » s'il l'a.
let dernier = '#onglet-serveur';
if (await page.locator('#onglet-waf').count()) {
	await page.locator('#onglet-serveur').press('ArrowRight');
	await page.waitForTimeout(200);
	dernier = '#onglet-waf';
	dit('flèche droite : jusqu’à « SPIP WAF »', await page.locator('#panneau-waf').isVisible());
}
await page.locator(dernier).press('ArrowRight');
await page.waitForTimeout(200);
dit('la navigation au clavier boucle', await panneauPlugins.isVisible());
dit('aucune extension PHP dans l’onglet « Plugins »',
	!/\bphp:/i.test(await panneauPlugins.innerText()));

/**
 * Une balise laissée non compilée arrive dans l'URL sous la forme %23NOM, et
 * l'opération reçoit un nom de balise en guise d'identifiant. Le symptôme est
 * muet : la page revient avec « Site inconnu ». Le piège se tend tout seul —
 * une balise à accolades imbriquée dans les arguments d'une autre suffit — donc
 * on inspecte toutes les URL d'action plutôt qu'un bouton à la fois.
 */
async function urlsDActions(page, nom, url) {
	await aller(page, url);
	const liens = await page.locator('form.bouton_action_post').evaluateAll(
		(f) => f.map((form) => form.getAttribute('action') || ''));
	// Les URL de retour portent une ancre en minuscules (`%23plugins`) : ce
	// n'est pas une balise non compilée. Une balise, elle, est en capitales.
	const brutes = liens.filter((h) => /%23[A-Z_]{3,}|#[A-Z_]{3,}/.test(h));
	dit(`${nom} : aucune balise non compilée dans les URL d’action`, brutes.length === 0,
		brutes.map((h) => (h.match(/%23[A-Z_:]+|#[A-Z_]{3,}/) || [''])[0]).join(', '));
	const args = liens.map((h) => decodeURIComponent((h.match(/[?&]arg=([^&]*)/) || ['', ''])[1]))
		.filter((a) => /^(core_maj|plugin_maj|plugin_maj_tous|sync|purger|sauvegarde)\b/.test(a));
	const malFormes = args.filter((a) => !/^[a-z_]+\/\d+(\/|$)/.test(a));
	dit(`${nom} : chaque URL d’action porte un identifiant numérique`, malFormes.length === 0, malFormes.join(', '));
	return liens;
}

/**
 * Attend qu'un chantier arrive à son terme.
 *
 * C'est le pilote JavaScript de la page qui le fait avancer, un aller-retour à
 * la fois. Après le remplacement du noyau, la page elle-même ne peut plus se
 * rendre — SPIP bloque son espace privé tant que le schéma n'est pas migré —
 * mais les actions, elles, continuent de passer : le chantier va au bout.
 */
async function attendreChantier(page, secondes = 180) {
	const limite = Date.now() + secondes * 1000;
	let dernier = '';
	while (Date.now() < limite) {
		if ((await page.locator('[data-dashboard-chantier]').count()) === 0) {
			return { fini: true, dernier };
		}
		dernier = (await page.locator('.dashboard-chantier-rang').innerText().catch(() => '')).trim();
		await page.waitForTimeout(500);
	}

	return { fini: false, dernier };
}

console.log('\n### Onglet « Serveur »');

// L'onglet est refusé tant que le site géré ne l'a pas explicitement autorisé :
// c'est la plus indiscrète des permissions, et elle s'accorde à part.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const appelsServeur = [];
page.on('response', (r) => {
	if (/action=dashboard_serveur/.test(r.url())) { appelsServeur.push(r.status()); }
});
dit('onglet « Serveur » présent', (await page.locator('#onglet-serveur').count()) > 0);
dit('rien n’est demandé au site avant d’ouvrir l’onglet', appelsServeur.length === 0, appelsServeur.join(','));

await page.locator('#onglet-serveur').click();
await page.waitForTimeout(2500);
const refus = await page.locator('[data-serveur-bloc="resume"]').innerText();
dit('consultation refusée tant qu’elle n’est pas autorisée', /désactivée|autoris/i.test(refus), refus.trim().slice(0, 90));

await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
await page.check('[name="op_serveur"]').catch(() => {});
await page.locator('form input[type=submit]').last().click();
await page.waitForTimeout(700);
dit('consultation autorisée sur le site géré',
	await page.locator('[name="op_serveur"]').isChecked().catch(() => false));

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await page.locator('#onglet-serveur').click();
await page.waitForTimeout(3000);

const resume = await page.locator('[data-serveur-bloc="resume"]').innerText();
dit('résumé : version de PHP', /PHP\s*\d+\.\d+/.test(resume), resume.split('\n')[0]);
dit('résumé : base de données', /sqlite|mysql|maria/i.test(resume));
dit('résumé : poids de la base', /Poids de la base\s*[\d.]+\s*(o|Ko|Mo|Go)/.test(resume),
	(resume.match(/Poids de la base[^\n]*/) || [''])[0]);
dit('résumé : extensions PHP listées', /\d+ extensions PHP chargées/.test(resume),
	(resume.match(/\d+ extensions PHP chargées/) || [''])[0]);

// Parcours d'une table : pagination, tri, filtre.
const bloc = page.locator('[data-serveur-bloc="tables"]');
const choix = bloc.locator('select').first();
dit('les tables du site sont listées', (await choix.locator('option').count()) > 10,
	(await choix.locator('option').count()) + ' entrées');
await choix.selectOption('spip_meta');
await page.waitForTimeout(1500);
// La pagination reprend le balisage de SPIP : `nav.pagination`, une liste
// `.pagination-items` et des `.pagination-item`. C'est ce qui lui vaut d'hériter
// des styles du privé au lieu d'écrire du blanc sur du blanc.
const pagination = bloc.locator('nav.pagination');
const total = Number(((await pagination.innerText()).match(/sur (\d+)/) || [0, 0])[1]);
dit('le contenu d’une table s’affiche', (await bloc.locator('tbody tr').count()) > 0,
	(await bloc.locator('tbody tr').count()) + ' lignes sur ' + total);
dit('la pagination reprend le balisage de SPIP',
	(await pagination.locator('ul.pagination-items li.pagination-item').count()) >= 2,
	(await pagination.locator('li.pagination-item').count()) + ' éléments');
// Le même type que les boucles paginées de la page : précédent, les numéros de
// page, suivant. Cette liste-ci ne vient d'aucune boucle, elle est bâtie en
// JavaScript — raison de plus pour qu'elle en reprenne le balisage exactement.
dit('la pagination du parcours de table porte des numéros de page',
	(await pagination.locator('ul.pagination_page_precedent_suivant').count()) === 1
		&& (await pagination.locator('li.pagination-item.on.active').innerText()).trim() === '1',
	(await pagination.locator('ul.pagination-items').innerText()).replace(/\s+/g, ' ').trim());

await bloc.locator('thead th button').first().click();
await page.waitForTimeout(1200);
dit('le tri s’applique sur une colonne', /[↑↓]/.test(await bloc.locator('thead th').first().innerText()));

if (total > 50) {
	await pagination.locator('.pagination-item.next a').click();
	await page.waitForTimeout(1200);
	dit('la pagination avance',
		/^51/.test((await pagination.innerText()).trim()),
		(await pagination.innerText()).replace(/\s+/g, ' ').trim());
}

await bloc.locator('select').nth(1).selectOption('nom');
await bloc.locator('input[type=search]').fill('version');
await page.waitForTimeout(1500);
const filtre = Number(((await pagination.innerText()).match(/sur (\d+)/) || [0, 0])[1]);
dit('le filtre restreint la sélection', filtre > 0 && filtre < total, filtre + ' sur ' + total);

// Le point qui compte : rien de secret ne doit atteindre l'écran.
await choix.selectOption('spip_auteurs');
await page.waitForTimeout(1500);
const entetes = await bloc.locator('thead th').allInnerTexts();
dit('les colonnes sensibles sont annoncées comme masquées',
	entetes.filter((h) => /masquée/.test(h)).length >= 3,
	entetes.filter((h) => /masquée/.test(h)).map((h) => h.split('(')[0].trim()).join(', '));
const corpsAuteurs = await bloc.locator('tbody').innerText();
dit('aucune empreinte de mot de passe à l’écran', !/\$2y\$|\$argon|\$1\$/.test(corpsAuteurs));
dit('les colonnes utiles restent lisibles', /admin/.test(corpsAuteurs));

await choix.selectOption('spip_meta');
await page.waitForTimeout(1500);
await bloc.locator('select').nth(1).selectOption('nom');
await bloc.locator('input[type=search]').fill('dashagent');
await page.waitForTimeout(1500);
dit('le secret partagé de l’agent ne s’affiche pas',
	!/c2:/.test(await bloc.locator('tbody').innerText()),
	(await bloc.locator('tbody').innerText()).replace(/\s+/g, ' ').trim().slice(0, 70));

// Fichiers de configuration.
const fichiers = page.locator('[data-serveur-bloc="fichiers"] details');
dit('quatre fichiers proposés', (await fichiers.count()) === 4);
const options = fichiers.filter({ hasText: 'mes_options' }).first();
await options.locator('summary').click();
await page.waitForTimeout(1500);
const texteOptions = await options.innerText();
dit('le contenu de mes_options.php s’affiche', /_DASHAGENT_ARCHIVES_HTTP/.test(texteOptions),
	texteOptions.replace(/\s+/g, ' ').slice(0, 90));

// Comparaison des deux htaccess. Ce qui se vérifie ici n'est pas qu'un bloc
// s'affiche — il s'affiche même vide — mais que le texte assemblé porte bien
// les deux fichiers *et* le contexte du serveur : sans ce dernier, la
// comparaison se ferait à l'aveugle, et c'est précisément ce qui manquait.
dit('résumé : le serveur web est nommé', /Serveur web/.test(resume),
	(resume.match(/Serveur web[^\n]*/) || [''])[0]);

const livre = fichiers.filter({ hasText: 'htaccess.txt' }).first();
await livre.locator('summary').click();
await page.waitForTimeout(1500);
const texteLivre = await livre.innerText();
dit('le htaccess.txt livré par SPIP s’affiche', /RewriteEngine/.test(texteLivre),
	texteLivre.replace(/\s+/g, ' ').slice(0, 90));

await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
await page.locator('[data-serveur-bloc="fichiers"] button').first().click();
await page.waitForTimeout(3000);

// Le presse-papiers d'abord ; à défaut, le champ de repli que le code propose
// quand la copie automatique est refusée. Les deux chemins mènent au même texte.
let copie = '';
try {
	copie = await page.evaluate(() => navigator.clipboard.readText());
} catch (e) {
	copie = '';
}
if (!copie) {
	copie = await page.locator('[data-serveur-bloc="fichiers"] textarea').first()
		.inputValue().catch(() => '');
}

dit('le bloc de comparaison porte le .htaccess en service',
	/=+ \.htaccess en service/.test(copie), copie.slice(0, 80).replace(/\n/g, ' | '));
dit('le bloc porte le htaccess.txt étiqueté de sa version de SPIP',
	/=+ htaccess\.txt livré par SPIP \d+\.\d+/.test(copie),
	(copie.match(/=+ htaccess\.txt[^\n]*/) || [''])[0]);
dit('le bloc porte le contexte du serveur web', /# Serveur web : \S/.test(copie),
	(copie.match(/# Serveur web :[^\n]*/) || [''])[0]);
// Sous `php -S`, PHP n'est pas chargé comme module d'Apache : la liste des
// modules doit donc être annoncée **inconnue**, et surtout pas vide — une liste
// vide se lirait « aucun module chargé ». C'est le contrôle qui distingue les
// deux, et il tomberait si on rendait un tableau vide.
dit('les modules du serveur sont dits inconnus, non vides',
	/# Modules du serveur : inconnus/.test(copie),
	(copie.match(/# Modules du serveur :[^\n]*/) || [''])[0]);
dit('le bloc contient bien les directives des deux fichiers',
	/RewriteEngine/.test(copie), String(copie.length) + ' caractères');

// phpinfo, dans son cadre isolé.
await page.locator('[data-serveur-bloc="phpinfo"] summary').click();
await page.waitForTimeout(3000);
const cadre = page.locator('iframe.dashboard-serveur-phpinfo');
dit('phpinfo s’affiche dans un cadre isolé', (await cadre.count()) === 1);
if (await cadre.count()) {
	const dedans = page.frameLocator('iframe.dashboard-serveur-phpinfo');
	const texte = await dedans.locator('body').innerText();
	dit('phpinfo porte bien ses sections', (await dedans.locator('h2').count()) > 10,
		(await dedans.locator('h2').count()) + ' sections');
	dit('les variables d’environnement sensibles sont masquées',
		!/proxy-injected|sk-live|ghp_[A-Za-z0-9]/.test(texte),
		(texte.match(/[^\n]*(proxy-injected|sk-live|ghp_)[^\n]*/) || [''])[0].slice(0, 70));
}

console.log('\n### URL des boutons d’action');
await urlsDActions(page, 'parc', '/ecrire/?exec=dashboard');
await urlsDActions(page, 'fiche du site', '/ecrire/?exec=dashboard_site&id_dashboard_site=1');

console.log('\n### Mise à jour du core SPIP');
const coreCible = process.env.CORE_CIBLE || '4.4.99';
// Relevée par `executer.sh` sur l'archive installée, avant toute mise à jour.
const coreDepart = process.env.CORE_DEPART || '';

// Le dépôt d'archives de core est local et en http : le tableau de bord ne
// l'accepte qu'avec l'autorisation explicite déjà cochée, et l'agent qu'avec
// _DASHAGENT_ARCHIVES_HTTP dans son mes_options.php. Deux accords distincts.
// Sur le site géré, la mise à jour du core est refusée par défaut : c'est une
// case à cocher à part, et le test la coche comme le ferait l'administrateur.
await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
await page.check('[name="op_core_maj"]').catch(() => {});
await page.locator('form input[type=submit]').last().click();
await page.waitForTimeout(700);
dit('mise à jour du core autorisée sur le site géré',
	await page.locator('[name="op_core_maj"]').isChecked().catch(() => false));

await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_archives_spip"]', base + '/core-archives/');
// L'annuaire local, aux deux formats. On ne renseigne **pas** les versions
// imposées : elles écraseraient la fiche de l'annuaire, donc son empreinte
// SHA-256 et son adresse absolue — et c'est précisément ce chemin qu'on veut
// éprouver. La version cible vient donc de l'annuaire, comme en production.
await page.fill('[name="url_versions_spip"]', base + '/versions-api');
await page.fill('[name="versions_manuelles"]', '');
// Zéro seconde de validité : une sauvegarde neuve est exigée, ce qui vérifie
// que la règle « une sauvegarde avant toute mise à jour » n'a pas d'échappatoire.
await page.fill('[name="fraicheur_sauvegarde"]', '0');
await page.locator('form input[type=submit]').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(500);
dit('dépôt d’archives de core configuré', (await page.locator('body').innerText()).includes('enregistrée'));

// L'annuaire est lu, et ce qu'il porte arrive jusqu'à la base. Sans l'empreinte,
// `dashagent_core_maj()` ne vérifie rien : le contrôle existe depuis le premier
// jour et n'avait jamais servi, faute de source qui publie un SHA-256.
// La configuration d'un plugin est **sérialisée** dans sa meta, pas en JSON :
// `ecrire_config()` du core passe par serialize(). La relire en JSON rendait un
// tableau vide, et les contrôles ci-dessous auraient échoué en accusant
// l'annuaire alors qu'il avait parfaitement été lu.
const fiches = JSON.parse(execFileSync('php', ['-r',
	`$db=new SQLite3(getenv("BDD"));`
	+ `$c=unserialize($db->querySingle('SELECT valeur FROM spip_meta WHERE nom=\"dashboard\"'));`
	+ `echo json_encode($c['cache_api']['versions'] ?? []);`,
], { env: { ...process.env, BDD: bdd } }).toString() || '{}');
dit('l’annuaire local a été lu et mémorisé', Object.keys(fiches).length >= 2,
	Object.keys(fiches).join(', '));
dit('la branche que le format 3 ignore est venue du format 2', !!fiches['4.1.20'],
	Object.keys(fiches).join(', '));
dit('l’empreinte SHA-256 de l’archive est connue',
	/^[0-9a-f]{64}$/.test((fiches[coreCible] || {}).sha256 || ''),
	JSON.stringify(fiches[coreCible] || {}));
dit('l’adresse de l’archive est celle que l’annuaire publie',
	((fiches[coreCible] || {}).url || '').endsWith(`/SPIP-v${coreCible}.zip`),
	(fiches[coreCible] || {}).url || '');

// Le retard de core est décidé à la synchronisation : il faut la rejouer pour
// que la nouvelle version cible soit prise en compte.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await bouton(page, 'Synchroniser');
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await urlsDActions(page, 'fiche du site, mise à jour du core proposée',
	'/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const boutonCore = page.locator('#core form.bouton_action_post button').first();
dit('mise à jour du core proposée', (await boutonCore.count()) > 0);

// État d'avant, pour prouver ensuite que ce sont bien les fichiers de l'archive
// qui sont arrivés, et que rien d'autre n'a bougé.
const gardes = ['config', 'IMG', 'local', 'squelettes', 'plugins'];
const avant = Object.fromEntries(gardes.map((g) => [g, lu(`${g}/temoin-dashboard.txt`)]));
dit('témoins en place avant la mise à jour', Object.values(avant).every((v) => v !== null),
	JSON.stringify(Object.entries(avant).filter(([, v]) => v === null).map(([k]) => k)));
dit('témoin du core absent avant', lu('ecrire/temoin-core.txt') === null);

const sauvegardesAvant = JSON.parse(sql('SELECT count(*) AS n FROM spip_dashboard_sauvegardes'))[0].n;

page.once('dialog', (d) => d.accept());
await boutonCore.click();
await page.waitForLoadState('domcontentloaded').catch(() => {});

// Le pilote de la page peut mener un chantier court en une poignée de secondes :
// l'encadré est relevé tout de suite, avant qu'il n'ait eu le temps de partir.
const encadreVu = (await page.locator('[data-dashboard-chantier]').count()) > 0;
await page.waitForTimeout(1500);

dit('lancement sans erreur', (await erreurs(page)).length === 0, (await erreurs(page)).join(' ; '));

// Aucune notification de départ dans l'URL : elle s'y figerait sur l'étape du
// moment et survivrait à la fin du chantier — « étape 2/5 » sur une opération
// achevée se lit comme un blocage. C'est l'encadré qui rend compte pendant, et
// le bilan après.
dit('aucune notification de départ ne se fige dans l’URL',
	!/dashboard_message=/.test(page.url()), page.url());
dit('un encadré de chantier est affiché', encadreVu);

// Le pilote de la page mène l'opération à son terme, étape par étape.
const issue = await attendreChantier(page);
dit('le chantier arrive à son terme', issue.fini, 'dernière étape vue : ' + issue.dernier);
await page.waitForTimeout(1500);

const chantier = JSON.parse(sql(
	"SELECT statut, etape, tentatives, message FROM spip_dashboard_chantiers WHERE operation = 'core_maj' ORDER BY id_dashboard_chantier DESC LIMIT 1"
))[0] || {};
dit('le chantier est enregistré comme réussi', chantier.statut === 'ok', JSON.stringify(chantier));

// Le bilan prend le relais de l'encadré : sans lui, la page ne montrerait plus
// rien une fois l'opération finie, et c'est pourtant là que se dit l'essentiel —
// par exemple qu'une base attend encore sa migration.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const bilan = page.locator('#bilan');
dit('le compte rendu du chantier terminé est affiché', (await bilan.count()) === 1);
dit('le bilan dit ce que le chantier a conclu',
	(await bilan.innerText()).includes(String(chantier.message).slice(0, 40)),
	(await bilan.innerText()).replace(/\s+/g, ' ').trim().slice(0, 120));
dit('aucun encadré d’avancement ne subsiste',
	(await page.locator('[data-dashboard-chantier]').count()) === 0);
// Le journal porte deux lignes pour l'opération : le remplacement lui-même, qui
// nomme la transition, et la conclusion du chantier.
const lignesCore = JSON.parse(sql(
	"SELECT message FROM spip_dashboard_journal WHERE operation = 'core_maj' ORDER BY id_dashboard_journal"
)).map((l) => String(l.message));
// La version de départ ne s'écrit pas ici : c'est celle de l'archive donnée au
// harnais, et un numéro figé ne tient que jusqu'à la publication suivante de
// SPIP. Mesuré : écrit « 4.4.23 », ce contrôle échouait sur une archive 4.4.29
// en annonçant une transition pourtant juste.
//
// Elle vient de l'environnement, relevée par `executer.sh` **avant** la mise à
// jour — et surtout pas de la ligne de journal qu'on vérifie : extraire le
// numéro de la ligne puis vérifier qu'il y figure ne prouve rien, et une
// transition « 9.9.9 → 4.4.99 » passerait au vert.
dit(`le journal porte la transition ${coreDepart || '<départ inconnu>'} → ${coreCible}`,
	coreDepart !== '' && lignesCore.some((m) => new RegExp(
		`${coreDepart.replace(/\./g, '\\.')}\\s*→\\s*${coreCible.replace(/\./g, '\\.')}`
	).test(m)),
	lignesCore.join(' | '));
dit('le journal porte la conclusion du chantier',
	lignesCore.some((m) => /terminé/.test(m)), lignesCore.join(' | '));
// La preuve que l'empreinte a servi. Sans elle, la mise à jour se serait
// déroulée exactement de la même façon : `dashagent_core_maj()` n'exige rien, il
// vérifie ce qu'on lui donne. Un « ça a marché » ne dit donc rien du contrôle —
// il faut que le journal l'atteste.
dit('l’empreinte de l’archive a bien été vérifiée',
	lignesCore.some((m) => /empreinte vérifiée/.test(m)), lignesCore.join(' | '));

const sauvegardesApres = JSON.parse(sql('SELECT count(*) AS n FROM spip_dashboard_sauvegardes'))[0].n;
dit('une sauvegarde neuve a précédé la mise à jour', Number(sauvegardesApres) > Number(sauvegardesAvant),
	sauvegardesAvant + ' → ' + sauvegardesApres);

dit('fichiers de l’archive réellement déployés', (lu('ecrire/temoin-core.txt') || '').includes(coreCible),
	String(lu('ecrire/temoin-core.txt')));
dit('version de branche remplacée sur le disque',
	new RegExp(`spip_version_branche\\s*=\\s*['"]${coreCible.replace(/\./g, '\\.')}`).test(lu('ecrire/inc_version.php') || ''));

const rollback = readdirSync(site).filter((n) => /^ecrire\.dashagent-\d{14}$/.test(n));
dit('ancien core conservé pour rollback', rollback.length === 1, rollback.join(', '));

for (const g of gardes) {
	dit(`${g}/ préservé`, lu(`${g}/temoin-dashboard.txt`) === avant[g]);
}
dit('plugin mis à jour non écrasé', (lu('plugins/auto/zzztest/v1.0.1/paquet.xml') || '').includes('1.0.1'));
dit('secret de l’agent préservé', (lu('config/mes_options.php') || '').includes('_DASHAGENT_ARCHIVES_HTTP'));

// Le site tourne désormais sur les fichiers déployés : s'il ne répondait plus,
// la mise à jour aurait « réussi » en cassant le site.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
dit('l’espace privé répond encore après le remplacement', (await erreurs(page)).length === 0,
	(await erreurs(page)).join(' ; '));
// « la page contient 4.4.99 » ne prouverait rien : le badge « 4.4.23 → 4.4.99 »
// l'affiche aussi quand rien ne s'est passé. C'est la version enregistrée qui
// compte, et la disparition de la proposition de mise à jour.
const apres = JSON.parse(sql('SELECT version_spip, core_maj, core_etat, core_provenance, base_maj'
	+ ' FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
dit('version du site mise à jour dans le parc', apres.version_spip === coreCible, JSON.stringify(apres));
dit('plus de retard de core signalé', apres.core_maj === 'non', apres.core_maj);
dit('l’état du core dit « à jour », pas « inconnu »', apres.core_etat === 'a_jour', apres.core_etat);
dit('l’avis vient de la tour, qui a lu l’annuaire', apres.core_provenance === 'tour', apres.core_provenance);

console.log('\n### Les quatre états du core, à l’écran');

// Les trois états qui n'existaient pas se rendent sur la même page que le
// premier, et c'est là que les pièges du compilateur mordent : un crochet
// littéral dans un bloc optionnel, deux balises dans le même bloc, un argument
// composite. Rien de tout cela ne lève d'erreur — la page s'affiche, et seul le
// bloc manque. On pose donc chaque état en base et on relit la page.
const etats = [
	{
		etat: 'bloque', cible: '4.4.30', majeure: '',
		attendu: ['impossible', '4.4.30'],
		badge: 'PHP à mettre à jour',
	},
	{
		etat: 'inconnu', cible: '', majeure: '',
		attendu: ['inconnue'],
		badge: 'version inconnue',
	},
	{
		etat: 'a_jour', cible: '', majeure: '4.5.0',
		attendu: ['4.5.0'],
		badge: null,
	},
];

for (const cas of etats) {
	sqlEcrire(`UPDATE spip_dashboard_sites SET core_etat = '${cas.etat}', core_cible = '${cas.cible}',`
		+ ` core_majeure = '${cas.majeure}' WHERE id_dashboard_site = 1`);

	const fiche = await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
	dit(`état « ${cas.etat} » : la fiche ne tombe pas`, (await erreurs(page)).length === 0,
		(await erreurs(page)).join(' ; '));
	for (const mot of cas.attendu) {
		dit(`état « ${cas.etat} » : la fiche dit « ${mot} »`, fiche.includes(mot),
			fiche.slice(0, 300));
	}
	// Le contrôle qui discrimine : aucun bouton de mise à jour du core. Un état
	// qui en armerait un enverrait le webmestre lancer une opération vouée à
	// casser le site, ou fondée sur une version qu'on ne connaît pas.
	dit(`état « ${cas.etat} » : aucun bouton de mise à jour du core`,
		(await page.locator('form[action*="core_maj"]').count()) === 0);

	const parc = await aller(page, '/ecrire/?exec=dashboard');
	dit(`état « ${cas.etat} » : la vue d’ensemble ne tombe pas`, (await erreurs(page)).length === 0,
		(await erreurs(page)).join(' ; '));
	if (cas.badge) {
		dit(`état « ${cas.etat} » : le badge du parc le dit`, parc.includes(cas.badge),
			parc.slice(0, 400));
	}
}

// Le compte du parc ne range plus « bloqué » et « inconnu » avec les sites
// sains : c'est ce qui a fait passer un parc entier pour à jour pendant que sa
// seule source de versions répondait 500.
// Le contrôle qui discrimine est l'inverse de « la ligne est là » : une ligne
// présente en permanence passerait au vert sans rien prouver. C'est son absence
// sur un parc sain, puis son apparition, qui montre qu'elle est calculée.
const ligne = async () => {
	await aller(page, '/ecrire/?exec=dashboard');
	const items = await page.locator('ul.dashboard-synthese li').allInnerTexts();
	return items.filter((t) => /bloqué/i.test(t));
};

sqlEcrire("UPDATE spip_dashboard_sites SET core_etat = 'a_jour', core_cible = '' WHERE id_dashboard_site = 1");
dit('parc sain : aucune ligne de blocage dans la synthèse',
	(await ligne()).length === 0, JSON.stringify(await ligne()));

sqlEcrire("UPDATE spip_dashboard_sites SET core_etat = 'bloque', core_cible = '4.4.30' WHERE id_dashboard_site = 1");
const lignes = await ligne();
dit('un site bloqué fait apparaître la ligne, avec son compte',
	lignes.length === 1 && lignes[0].includes('1'), JSON.stringify(lignes));
const synthese = JSON.parse(sql(
	"SELECT COUNT(*) AS n FROM spip_dashboard_sites WHERE statut = 'publie' AND core_etat = 'a_jour'"))[0];
dit('un site bloqué n’est pas compté « à jour »', Number(synthese.n) === 0, synthese.n);

// Remise en état : la suite du parcours attend un site à jour.
sqlEcrire("UPDATE spip_dashboard_sites SET core_etat = 'a_jour', core_cible = '', core_majeure = '' WHERE id_dashboard_site = 1");

// Et l'annuaire vidé rend la tour muette, sans la faire mentir. Le réglage est
// vidable exprès : `dashboard_config()` rendrait son défaut sur une chaîne vide,
// et le champ serait impossible à éteindre.
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_versions_spip"]', '');
await page.locator('form input[type=submit]').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(500);
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await bouton(page, 'Synchroniser');
const muet = JSON.parse(sql('SELECT core_etat, core_cible FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
dit('annuaire vidé : la tour dit qu’elle ne sait pas', muet.core_etat === 'inconnu',
	JSON.stringify(muet));
dit('et n’annonce aucune cible', muet.core_cible === '', muet.core_cible);

// On le remet, pour ne pas laisser le parcours sur un réglage éteint.
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_versions_spip"]', base + '/versions-api');
await page.locator('form input[type=submit]').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(500);

console.log('\n### Migration du schéma de base');
const baseCible = process.env.BASE_CIBLE || '2026090100';

// Remplacer les fichiers du noyau ne suffit pas : l'archive annonce un schéma
// plus récent, et SPIP bloque l'espace privé du site tant qu'il n'est pas migré.
// C'est l'étape « base » du chantier qui l'a joué, sans intervention humaine.
dit('la version de schéma attendue a bien changé',
	new RegExp(`spip_version_base\\s*=\\s*${baseCible}`).test(lu('ecrire/inc_version.php') || ''));
dit('le schéma enregistré en base a suivi',
	JSON.parse(sql("SELECT valeur FROM spip_meta WHERE nom = 'version_installee'"))[0]?.valeur === baseCible,
	JSON.parse(sql("SELECT valeur FROM spip_meta WHERE nom = 'version_installee'"))[0]?.valeur);

// Le palier ajouté à l'archive crée une colonne : c'est la preuve que la
// migration a réellement joué, et pas seulement écrit un numéro de version.
const colonnes = JSON.parse(sql("SELECT name FROM pragma_table_info('spip_jobs')")).map((c) => c.name);
dit('le palier de migration a bien été appliqué', colonnes.includes('temoin_dashboard'), colonnes.join(', '));

dit('plus de migration de base en attente', apres.base_maj === 'non', apres.base_maj);
dit('l’espace privé du site n’est plus bloqué',
	!/procédure de mise à jour doit être lancée/.test(await page.locator('body').innerText()));
dit('plus de mise à jour de core proposée',
	(await page.locator('#core').count()) === 0);

console.log('\n### Un site géré ne doit pas pouvoir écrire de code chez nous');

// Le tableau de bord affiche l'inventaire d'un site dans son espace privé, à un
// webmestre qui détient les secrets de tout le parc. L'échappement de SPIP ne
// couvre pas ce cas : interdire_scripts() laisse passer <svg onload> — vérifié
// sur SPIP 4.4.23. Un site compromis qui répondrait cela comme numéro de version
// prendrait donc la tour de contrôle, et avec elle le parc entier.
//
// La charge est écrite directement en base, donc *après* le filtre d'entrée :
// ce qui est éprouvé ici est le rendu, seul rempart pour les inventaires relevés
// avant le correctif.
const charge = '<svg onload="window.__xss=(window.__xss||0)+1">';
const injections = [
	['version de SPIP',        `UPDATE spip_dashboard_sites SET version_spip='${charge}' WHERE id_dashboard_site=1`],
	['version de PHP',         `UPDATE spip_dashboard_sites SET php_version='${charge}' WHERE id_dashboard_site=1`],
	['version de la base',     `UPDATE spip_dashboard_sites SET sql_version='${charge}' WHERE id_dashboard_site=1`],
	['version de l’agent',     `UPDATE spip_dashboard_sites SET agent_version='${charge}' WHERE id_dashboard_site=1`],
	['message d’erreur',       `UPDATE spip_dashboard_sites SET erreur='${charge}', etat='erreur' WHERE id_dashboard_site=1`],
	['nom d’un plugin',        `UPDATE spip_dashboard_plugins SET nom='${charge}' WHERE id_dashboard_site=1`],
	['version d’un plugin',    `UPDATE spip_dashboard_plugins SET version='${charge}' WHERE id_dashboard_site=1`],
	['version disponible',     `UPDATE spip_dashboard_plugins SET version_disponible='${charge}' WHERE id_dashboard_site=1`],
	['préfixe d’un plugin',    `UPDATE spip_dashboard_plugins SET prefixe='${charge}' WHERE id_dashboard_site=1`],
	['journal du parc',        `UPDATE spip_dashboard_journal SET message='${charge}'`],
];

for (const [quoi, requete] of injections) {
	sqlEcrire(requete);
	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1', 'networkidle');
	const execute = await page.evaluate(() => { const n = window.__xss || 0; window.__xss = 0; return n; });
	const vif = (await page.content()).includes('<svg onload=');
	const ok = (execute === 0 && !vif);
	dit(`inerte : ${quoi}`, ok, ok ? '' : (execute ? 'script exécuté' : 'rendu en HTML vif'));
}

// L'inventaire est aussi affiché par des filtres qui le tirent du JSON mémorisé.
const infos = JSON.parse(JSON.parse(sql('SELECT infos FROM spip_dashboard_sites WHERE id_dashboard_site=1'))[0].infos);
infos.serveur = infos.serveur || {};
infos.serveur.memory_limit = charge;
if (Array.isArray(infos.procures) && infos.procures[0]) { infos.procures[0].nom = charge; }
sqlEcrire(`UPDATE spip_dashboard_sites SET infos='${JSON.stringify(infos).replace(/'/g, "''")}' WHERE id_dashboard_site=1`);
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1', 'networkidle');
dit('inerte : inventaire mémorisé',
	(await page.evaluate(() => window.__xss || 0)) === 0 && !(await page.content()).includes('<svg onload='));

// Et la vue d'ensemble, qui affiche les mêmes champs pour tout le parc.
await aller(page, '/ecrire/?exec=dashboard', 'networkidle');
dit('inerte : vue d’ensemble du parc',
	(await page.evaluate(() => window.__xss || 0)) === 0 && !(await page.content()).includes('<svg onload='));

// Le filtre d'entrée, maintenant : une synchronisation réelle doit rendre inerte
// ce que l'agent a répondu, sans que le rendu ait à s'en occuper.
await bouton(page, 'Synchroniser');
const apresSync = JSON.parse(sql('SELECT version_spip, infos FROM spip_dashboard_sites WHERE id_dashboard_site=1'))[0];
dit('la synchronisation a rétabli un inventaire propre',
	!/[<>]/.test(apresSync.version_spip) && !/<svg/.test(apresSync.infos), apresSync.version_spip);

// Le lien public d'un site, dans le tableau du parc : ses parenthèses sortaient
// telles quelles, et le navigateur relisait « (https://…) » comme une adresse
// relative — le lien ramenait sur l'espace privé du parc.
await aller(page, '/ecrire/?exec=dashboard');
const lienPublic = page.locator('a.dashboard-lien-public').first();
if (await lienPublic.count()) {
	const href = (await lienPublic.getAttribute('href')) || '';
	dit('le lien public du parc est une vraie adresse',
		/^https?:\/\//.test(href) && !/[()]/.test(href), href || 'vide');
}

console.log('\n### Le catalogue de la tour, confronté à celui du site');

/* La tour tient son propre catalogue et l'oppose à ce que rapporte chaque site.
   Ici les deux vivent dans le même SPIP, donc ils s'accordent naturellement :
   pour éprouver la confrontation, il faut **fabriquer le désaccord**, en posant
   dans le catalogue de la tour une version que le site ne connaît pas.

   Le contrôle qui compte est le dernier : une version réservée à une autre
   branche de SPIP ne doit **pas** être annoncée. Sans ce filtrage, on
   proposerait une mise à jour que le site refuserait — exactement le travers
   que toute cette fonction corrige. */
{
	await bouton(page, 'Synchroniser');

	/* On vise un plugin que la tour connaît **réellement**, sans rien
	   fabriquer : c'est ce qui prouve que la confrontation tourne en marche
	   normale, et pas seulement quand le contrôle lui pose le décor. Un
	   plugin dont ni la tour ni le site ne savent rien rendrait une
	   provenance vide, ce qui ne prouverait pas grand-chose. */
	const avant = JSON.parse(sql(
		"SELECT prefixe, version, version_retenue, provenance FROM spip_dashboard_plugins"
		+ " WHERE id_dashboard_site=1 AND distribue='non' AND provenance='tour' LIMIT 1"));

	if (!avant.length) {
		dit('un plugin confronté au catalogue de la tour', false, 'aucun');
	} else {
		const cible = avant[0];
		dit('la confrontation tourne sans qu’on la provoque',
			cible.provenance === 'tour', cible.provenance || 'vide');

		/* SVP stocke ses versions normalisées : « 001.000.039 ». Les afficher
		   telles quelles est ce que le parcours a attrapé. */
		dit('la version retenue est lisible',
			!/^0\d\d\./.test(cible.version_retenue), cible.version_retenue);

		const branche = (JSON.parse(sql(
			'SELECT version_spip FROM spip_dashboard_sites WHERE id_dashboard_site=1'
		))[0].version_spip || '').split('.').slice(0, 2).join('.');
		dit('la branche SPIP du site est connue', /^\d+\.\d+$/.test(branche), branche);

		// Un dépôt et un paquet fabriqués pour l'occasion, dans le catalogue de
		// la tour seulement. Le site géré, lui, n'en sait rien.
		sqlEcrire("INSERT INTO spip_depots (titre, xml_paquets, type) VALUES"
			+ " ('Essai tour', 'https://essai.invalid/depot/plugins.xml', 'http')");
		const idDepot = JSON.parse(sql(
			"SELECT id_depot FROM spip_depots WHERE titre='Essai tour'"))[0].id_depot;

		const poser = (version, branches) => {
			sqlEcrire(`DELETE FROM spip_paquets WHERE id_depot=${idDepot}`);
			sqlEcrire("INSERT INTO spip_paquets (id_depot, prefixe, version, branches_spip, etat)"
				+ ` VALUES (${idDepot}, '${cible.prefixe}', '${version}', '${branches}', 'stable')`);
		};

		// 1. Une version compatible, plus récente : la tour doit trancher.
		poser('99.9.9', branche);
		await bouton(page, 'Synchroniser');
		let apres = JSON.parse(sql(
			`SELECT version_retenue, provenance, maj_disponible FROM spip_dashboard_plugins`
			+ ` WHERE id_dashboard_site=1 AND prefixe='${cible.prefixe}'`))[0];
		dit('la tour impose sa version', apres.version_retenue === '99.9.9', apres.version_retenue);
		dit('et la provenance le dit', apres.provenance === 'tour', apres.provenance);
		dit('la mise à jour est annoncée', apres.maj_disponible === 'oui', apres.maj_disponible);

		// 2. La même version, mais réservée à une autre branche de SPIP. Elle
		//    ne doit plus être annoncée : le site ne saurait pas l'installer.
		poser('99.9.9', '3.2');
		await bouton(page, 'Synchroniser');
		apres = JSON.parse(sql(
			`SELECT version_retenue, maj_disponible FROM spip_dashboard_plugins`
			+ ` WHERE id_dashboard_site=1 AND prefixe='${cible.prefixe}'`))[0];
		dit('une version d’une autre branche n’est pas annoncée',
			apres.version_retenue !== '99.9.9', apres.version_retenue);

		// 3. Le dépôt d'un site que la tour ne déclare pas doit être listé,
		//    et le badge de provenance apparaître sur la fiche.
		sqlEcrire(`DELETE FROM spip_paquets WHERE id_depot=${idDepot}`);
		sqlEcrire(`DELETE FROM spip_depots WHERE id_depot=${idDepot}`);
		await bouton(page, 'Synchroniser');

		const corps = await aller(page, '/ecrire/?exec=dashboard');
		dit('la vue d’ensemble reste saine après confrontation',
			!/Erreur|zbug|Argument manquant/i.test(corps), corps.slice(0, 160));
	}
}

console.log('\n### Onglet SPIP WAF');

// Le plugin n'est pas livré avec ce dépôt : la section ne tourne que si le banc
// l'a installé (WAF_ZIP=… tests/integration/executer.sh …).
const wafInstalle = JSON.parse(sql(
	"SELECT name FROM sqlite_master WHERE type='table' AND name='spip_waf_events'")).length > 0;

if (!wafInstalle) {
	console.log('  (sauté) plugin SPIP WAF absent du banc — relancer avec WAF_ZIP=/chemin/waf-vX.Y.Z.zip');
} else {
	/* De quoi faire parler la tendance : des blocages étalés sur plusieurs jours,
	   avec un jour creux au milieu. Sans cela, la série tiendrait sur une seule
	   colonne et ne dirait rien de ce que le graphique doit montrer. */
	for (const [jours, ip, type, motif] of [
		[9, '203.0.113.21', 'BLOCKED', 'SQLI'], [9, '203.0.113.22', 'BLOCKED', 'XSS'],
		[6, '198.51.100.31', 'BLOCKED', 'SQLI'],
		// Rien le 5e jour : le trou doit ressortir à zéro, pas disparaître.
		[4, '198.51.100.32', 'BLOCKED', 'XSS'], [4, '198.51.100.33', 'BLOCKED', 'SQLI'],
		[4, '198.51.100.34', 'BAN', 'BANNED_IP'],
		[2, '192.0.2.44', 'BLOCKED', 'LOGIN_FAIL'],
	]) {
		sqlEcrire(`INSERT INTO spip_waf_events (date_event, ip, type, reason, trigger_info, method, uri, ua, extra)`
			+ ` VALUES (datetime('now','-${jours} days'), '${ip}', '${type}', '${motif}', '', 'GET',`
			+ ` '/spip.php?page=x', 'curl/8.5', '')`);
	}

	// De quoi faire parler le tableau : des blocages, une adresse bannie.
	for (const [heure, ip, type, motif] of [
		[1, '203.0.113.5', 'BLOCKED', 'SQLI'], [2, '203.0.113.5', 'BLOCKED', 'XSS'],
		[3, '198.51.100.9', 'BLOCKED', 'BLOCKLISTED_IP'], [4, '203.0.113.5', 'BAN', 'BANNED_IP'],
		[5, '192.0.2.7', 'BLOCKED', 'LOGIN_FAIL'],
	]) {
		sqlEcrire(`INSERT INTO spip_waf_events (date_event, ip, type, reason, trigger_info, method, uri, ua, extra)`
			+ ` VALUES (datetime('now','-${heure} hours'), '${ip}', '${type}', '${motif}', '', 'GET',`
			+ ` '/spip.php?page=x&q=${'A'.repeat(40)}', 'curl/8.5', '')`);
	}

	await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
	await page.check('[name="op_waf"]').catch(() => {});
	await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
	await page.waitForTimeout(600);

	// L'inventaire doit d'abord apprendre que le site a ce plugin : c'est lui qui
	// décide de l'apparition de l'onglet.
	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
	await bouton(page, 'Synchroniser');
	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');

	dit('l’onglet SPIP WAF apparaît sur un site qui a le plugin',
		(await page.locator('#onglet-waf').count()) === 1);
	// Les tableaux du graphique ne comptent pas : ils sont bâtis depuis notre
	// propre base, remplie à la synchronisation précédente, sans rien demander au
	// site géré. Ce qu'on veut établir ici, c'est qu'aucun chiffre **du pare-feu
	// distant** n'est allé se chercher avant que l'onglet ne soit ouvert.
	const tablesDistantes = await page.evaluate(() =>
		Array.from(document.querySelectorAll('#panneau-waf table'))
			.filter((t) => !t.closest('[data-dashboard-waf-graphe]')).length);
	dit('rien n’est demandé au site avant d’ouvrir l’onglet',
		/Le site sera interrogé|attente|Interrogation/i.test(await page.locator('#panneau-waf').innerText())
			|| tablesDistantes === 0);

	await page.locator('#onglet-waf').click();
	await page.waitForTimeout(4000);
	const waf = page.locator('#panneau-waf');
	const texteWaf = await waf.innerText();
	dit('les chiffres du pare-feu sont affichés', /Requêtes bloquées/.test(texteWaf),
		texteWaf.replace(/\s+/g, ' ').slice(0, 90));
	dit('les motifs de blocage sont listés', /SQLI|LOGIN_FAIL/.test(texteWaf));
	dit('les bannissements sont listés', /BANNED_IP/.test(texteWaf));
	dit('le journal est paginé comme le reste du privé',
		(await waf.locator('ul.pagination_page_precedent_suivant').count()) === 1);

	// La règle du dépôt : ce qui vient d'un site géré n'est jamais du balisage.
	// Une URI d'attaque contient volontiers du HTML — elle doit rester du texte.
	sqlEcrire("INSERT INTO spip_waf_events (date_event, ip, type, reason, trigger_info, method, uri, ua, extra)"
		+ " VALUES (datetime('now'), '203.0.113.99', 'BLOCKED', 'XSS', '', 'GET',"
		+ " '/spip.php?q=<svg onload=\"window.__xss=1\">', '<svg onload=\"window.__xss=1\">', '')");
	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
	await page.locator('#onglet-waf').click();
	await page.waitForTimeout(4000);
	dit('une charge utile enregistrée par le pare-feu reste inerte',
		(await page.evaluate(() => window.__xss || 0)) === 0
			&& !(await waf.innerHTML()).includes('<svg onload='),
		(await waf.innerText()).includes('svg onload') ? 'rendue en texte' : 'absente');

	/* La tendance. Elle vient de notre base, remplie à la synchronisation : une
	   synchro est donc nécessaire avant qu'il y ait quoi que ce soit à tracer. */
	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
	await page.locator('form.bouton_action_post button', { hasText: 'Synchroniser' }).first().click();
	await page.waitForLoadState('domcontentloaded');
	await page.waitForTimeout(2000);

	const jours = JSON.parse(sql('SELECT COUNT(*) AS n FROM spip_dashboard_waf_jours'))[0].n;
	dit('la synchronisation range l’activité du WAF jour par jour', Number(jours) > 0, `${jours} journée(s)`);

	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
	await page.locator('#onglet-waf').click();
	await page.waitForTimeout(1500);

	const graphe = page.locator('[data-dashboard-waf-graphe]').first();
	dit('le bloc de tendance est présent sur la fiche', (await graphe.count()) === 1);

	if (await graphe.count()) {
		// Deux graphiques distincts, jamais un double axe : « requêtes » et
		// « adresses » n'ont pas le même ordre de grandeur.
		dit('deux graphiques, pas un seul à double axe',
			(await graphe.locator('canvas').count()) === 2);

		// Chart.js a réellement dessiné : un canvas non peint reste vide.
		const peint = await page.evaluate(() => {
			const c = document.querySelector('[data-dashboard-waf-graphe] canvas');
			if (!c || !c.width) { return false; }
			const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
			for (let i = 3; i < d.length; i += 4) { if (d[i] !== 0) { return true; } }
			return false;
		});
		dit('les courbes sont effectivement tracées', peint);

		// La série porte la fenêtre large ; le sélecteur y découpe sans requête.
		const points = await page.evaluate(() => {
			const j = document.querySelector('[data-dashboard-waf-graphe] script[type="application/json"]');
			return JSON.parse(j.textContent).points.length;
		});
		dit('la page reçoit la fenêtre large en une fois', points === 90, `${points} points`);

		const trous = await page.evaluate(() => {
			const j = document.querySelector('[data-dashboard-waf-graphe] script[type="application/json"]');
			const p = JSON.parse(j.textContent).points;
			for (let i = 1; i < p.length; i++) {
				const attendu = new Date(Date.parse(p[i - 1].jour) + 86400000).toISOString().slice(0, 10);
				if (p[i].jour !== attendu) { return p[i].jour; }
			}
			return '';
		});
		dit('la série n’a aucun trou de jour', trous === '', trous || 'continue');

		// Le sélecteur change la fenêtre sans recharger la page.
		await graphe.locator('[data-fenetre="7"]').click();
		await page.waitForTimeout(400);
		dit('le sélecteur retient la fenêtre choisie',
			(await graphe.locator('[data-fenetre="7"]').getAttribute('aria-pressed')) === 'true');

		// Le tableau qui double les courbes, pour qui ne les voit pas.
		await graphe.locator('details summary').click();
		await page.waitForTimeout(300);
		const lignes = await graphe.locator('details tbody tr').count();
		dit('un tableau double les courbes, réduit à la fenêtre choisie', lignes === 7, `${lignes} ligne(s)`);
	}

	// Et la tendance du parc, sur la vue d'ensemble.
	await aller(page, '/ecrire/?exec=dashboard');
	await page.waitForTimeout(1200);
	const grapheParc = page.locator('#waf [data-dashboard-waf-graphe]');
	dit('la vue d’ensemble porte la tendance du parc', (await grapheParc.count()) === 1);
	if (await grapheParc.count()) {
		dit('elle aussi en deux graphiques', (await grapheParc.locator('canvas').count()) === 2);

		/* Les mêmes contrôles que sur la fiche d'un site, et pour cause : ce
		   graphique-ci n'avait que sa présence de vérifiée, et il a tracé deux
		   courbes vides pendant une version entière. La cause était dans la
		   fenêtre — `#VAL|dashboard_waf_serie_parc` compile en
		   `dashboard_waf_serie_parc('')`, la chaîne vide valait zéro, et la
		   série se réduisait au jour même. Un encadré présent, un JSON présent,
		   et rien à voir. */
		const pointsParc = await page.evaluate(() => {
			const j = document.querySelector('#waf [data-dashboard-waf-graphe] script[type="application/json"]');
			return j ? JSON.parse(j.textContent).points.length : 0;
		});
		dit('la tendance du parc porte la fenêtre entière', pointsParc === 90, `${pointsParc} points`);

		const nonNulsParc = await page.evaluate(() => {
			const j = document.querySelector('#waf [data-dashboard-waf-graphe] script[type="application/json"]');
			return j ? JSON.parse(j.textContent).points.filter((p) => p.requetes > 0).length : 0;
		});
		dit('elle porte des chiffres, pas seulement des zéros', nonNulsParc > 0, `${nonNulsParc} journée(s)`);

		const peintParc = await page.evaluate(() => {
			const c = document.querySelector('#waf [data-dashboard-waf-graphe] canvas');
			if (!c || !c.width) { return false; }
			const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
			for (let i = 3; i < d.length; i += 4) { if (d[i] !== 0) { return true; } }
			return false;
		});
		dit('les courbes du parc sont effectivement tracées', peintParc);
	}

	// Chart.js est servi par le plugin, jamais par un CDN.
	const sources = await page.evaluate(() =>
		Array.from(document.querySelectorAll('script[src]')).map((s) => s.getAttribute('src')));
	dit('aucun script n’est chargé depuis un hôte extérieur',
		!sources.some((u) => /^https?:\/\//.test(u) && !u.includes('127.0.0.1')),
		sources.filter((u) => /^https?:/.test(u)).join(' ') || 'tous locaux');
}

console.log('\n### Actions groupées sur la vue d’ensemble');

await aller(page, '/ecrire/?exec=dashboard');

const cases = page.locator('[data-parc-site]');
dit('chaque site du tableau porte une case à cocher', (await cases.count()) >= 1,
	`${await cases.count()} case(s)`);

// La case ne fait que désigner : c'est la file d'adresses signées qui dit ce
// qu'un site peut recevoir. Lui coller l'adresse aurait fait de la case un
// droit.
const portee = await page.evaluate(() => {
	const c = document.querySelector('[data-parc-site]');
	return c ? Array.from(c.attributes).map((a) => a.name).join(' ') : '';
});
dit('une case ne porte aucune adresse d’action', !/url|href|action=/.test(portee), portee);

/* Les deux ensembles se comparent l'un à l'autre plutôt qu'à une liste écrite
   ici : une opération ajoutée sans sa file ne doit pas demander qu'on pense à
   modifier ce fichier — c'est justement le défaut qu'on cherche. Le plancher
   garde le contrôle de son sujet : deux ensembles vides sont égaux. */
const filesVues = await page.evaluate(() =>
	Array.from(document.querySelectorAll('[data-parc-file]'))
		.map((u) => u.getAttribute('data-parc-file')).sort().join(','));
const boutonsVus = await page.evaluate(() =>
	Array.from(new Set(Array.from(document.querySelectorAll('[data-parc-action]'))
		.map((b) => b.getAttribute('data-parc-action')))).sort().join(','));
/* L'inclusion, pas l'égalité : les files sont rendues sans condition, tandis
   que certains boutons ne paraissent que s'il y a du travail — celui de
   l'agent disparaît quand tout le parc est à jour. Une file sans bouton est
   donc normale ; un bouton sans file est le défaut qu'on cherche, et c'est le
   sens que `test_structure.php` vérifie déjà statiquement. */
const orphelins = boutonsVus.split(',').filter(Boolean)
	.filter((op) => !filesVues.split(',').includes(op));
dit('chaque bouton de parc a sa file d’adresses dans la page',
	orphelins.length === 0, `sans file : ${orphelins.join(',') || 'aucun'} — files ${filesVues} / boutons ${boutonsVus}`);
dit('le parc propose bien ses cinq opérations',
	filesVues.split(',').filter(Boolean).length >= 5, filesVues);

const signees = await page.evaluate(() => {
	const liens = Array.from(document.querySelectorAll('[data-parc-file] a'));
	return liens.length && liens.every((a) => /action=dashboard_parc/.test(a.getAttribute('href'))
		&& /hash=/.test(a.getAttribute('href')));
});
dit('chaque adresse de file est signée pour son action', signees);

// Le décompte suit la sélection, et « tout cocher » ne coche que la page.
dit('rien n’est sélectionné au départ',
	/^0 /.test((await page.locator('[data-parc-compte]').innerText()).trim()),
	(await page.locator('[data-parc-compte]').innerText()).trim());
dit('les boutons de sélection sont inertes sans sélection',
	await page.locator('[data-parc-action="sync"][data-parc-selection]').isDisabled());

await page.locator('[data-parc-tout]').check();
await page.waitForTimeout(200);
const nbCases = await cases.count();
dit('« tout cocher » coche la page affichée',
	(await page.locator('[data-parc-compte]').innerText()).trim().startsWith(String(nbCases)),
	(await page.locator('[data-parc-compte]').innerText()).trim());
dit('les boutons de sélection s’activent',
	!(await page.locator('[data-parc-action="sync"][data-parc-selection]').isDisabled()));

// Synchroniser la sélection : ce qui prouve que l'opération a bien atteint le
// site géré, c'est la date d'inventaire qui bouge.
sqlEcrire("UPDATE spip_dashboard_sites SET date_sync_ok = '2020-01-01 00:00:00'");
await page.locator('[data-parc-action="sync"]').click();
await page.waitForFunction(() => /Termin/.test(
	(document.querySelector('.dashboard-parc-groupe [data-parc-avancement]') || {}).textContent || ''),
	null, { timeout: 120000 }).catch(() => {});
await page.waitForTimeout(3000);
const syncApres = JSON.parse(sql('SELECT date_sync_ok FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0].date_sync_ok;
dit('la synchronisation groupée a bien atteint le site', syncApres > '2020-01-01 00:00:00', syncApres);

// Vider les caches de la sélection : on pose un fichier de cache et on regarde
// s'il disparaît. Le même contrôle que la purge d'un seul site, en groupe.
const temoinCache = site + '/tmp/cache/zz-parc-temoin.txt';
writeFileSync(temoinCache, 'temoin');
await aller(page, '/ecrire/?exec=dashboard');
await page.locator('[data-parc-tout]').check();
await page.waitForTimeout(200);
await page.locator('[data-parc-action="purger"]').click();
await page.waitForFunction(() => /Termin/.test(
	(document.querySelector('.dashboard-parc-groupe [data-parc-avancement]') || {}).textContent || ''),
	null, { timeout: 120000 }).catch(() => {});
await page.waitForTimeout(3000);
dit('la purge groupée a bien vidé le cache du site', !existsSync(temoinCache));

console.log('\n### La vue d’ensemble : version de l’agent, et dépôts groupés');

await aller(page, '/ecrire/?exec=dashboard');

/* La version de l'agent, sous le nom du site : c'est la question qu'on se pose
   en premier quand le parc se comporte mal — lequel répond encore avec un agent
   d'avant le correctif ? Elle vient du site géré, relevée à la synchronisation. */
const ligneAgent = (await page.locator('.dashboard-parc .dashboard-agent').first().innerText().catch(() => '')) || '';
dit('la vue d’ensemble donne la version de l’agent',
	/\d+\.\d+\.\d+/.test(ligneAgent), ligneAgent.replace(/\s+/g, ' ').trim());
dit('et c’est bien celle qu’annonce la base',
	ligneAgent.includes(JSON.parse(sql('SELECT agent_version FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0].agent_version || 'x'),
	ligneAgent.replace(/\s+/g, ' ').trim());

/* La relecture des dépôts a rejoint la barre d'actions groupées : deux boutons
   pour une seule opération, que `data-parc-selection` départage. */
const depotsParc = page.locator('.dashboard-parc-groupe [data-parc-action="depots"]:not([data-parc-selection])');
const depotsSelection = page.locator('.dashboard-parc-groupe [data-parc-action="depots"][data-parc-selection="oui"]');
dit('les deux boutons de relecture sont dans la barre d’actions',
	(await depotsParc.count()) === 1 && (await depotsSelection.count()) === 1,
	(await depotsParc.count()) + ' + ' + (await depotsSelection.count()));
dit('l’encadré des dépôts n’en porte plus',
	(await page.locator('#depots [data-parc-action]').count()) === 0);

/* Sans sélection, le bouton qui vise la sélection ne fait rien : le pilote le
   désactive, plutôt que de laisser cliquer dans le vide. */
dit('sans sélection, la relecture ciblée est désactivée',
	await depotsSelection.isDisabled());
await page.locator('[data-parc-site="1"]').check();
await page.waitForTimeout(300);
dit('un site coché la rend cliquable', !(await depotsSelection.isDisabled()));

sqlEcrire("UPDATE spip_depots SET maj = datetime('now', '-3 days')");
await aller(page, '/ecrire/?exec=dashboard');
await page.locator('[data-parc-site="1"]').check();
await page.locator('.dashboard-parc-groupe [data-parc-action="depots"][data-parc-selection="oui"]').click();
await page.waitForFunction(() => /Termin|suivant|relu/.test(
	(document.querySelector('.dashboard-parc-groupe [data-parc-avancement]') || {}).textContent || ''), null, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(2500);
dit('la relecture ciblée date le dépôt du site coché',
	JSON.parse(sql("SELECT maj FROM spip_depots ORDER BY maj DESC LIMIT 1"))[0].maj
		> JSON.parse(sql("SELECT datetime('now', '-1 hours') AS t"))[0].t,
	JSON.parse(sql('SELECT maj FROM spip_depots ORDER BY maj DESC LIMIT 1'))[0].maj);

console.log('\n### Navigation : fil d’Ariane et retour au parc');

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
const ariane = (await page.locator('#chemin').first().innerText().catch(() => '')) || '';
dit('le fil d’Ariane remonte au parc, pas à une page inexistante',
	ariane.includes('Parc de sites SPIP') && !ariane.includes('Sites gérés'),
	ariane.replace(/\s+/g, ' ').trim().slice(0, 120));
dit('et son lien mène bien à la vue d’ensemble',
	(await page.locator('#chemin a').first().getAttribute('href').catch(() => '') || '')
		.includes('exec=dashboard'),
	await page.locator('#chemin a').first().getAttribute('href').catch(() => ''));

dit('le retour au parc porte son icône',
	(await page.locator('.dashboard-retour .dashboard-retour-icone').count()) === 1);

console.log('\n### Gestion des plugins : le bouton « Configurer »');

/* SPIP ne propose ce bouton que si l'exec `configurer_<prefixe>` existe — le
   préfixe du plugin, pas celui de nos fonctions. Nos pages s'appelaient
   `configurer_dashboard` et `configurer_dashagent` : le bouton n'apparaissait
   nulle part, et rien ne le disait. */
await aller(page, '/ecrire/?exec=admin_plugin');
const liens = await page.locator('a[href*="configurer_tourdecontrole"]').count();
dit('la page Gestion des plugins propose les deux boutons « Configurer »',
	liens >= 2, liens + ' lien(s)');

console.log('\n### Mise à jour de l’agent sur tout le parc');

/* Le dépôt local publie une version de l'agent supérieure d'un cran. Le code
   est le même à l'identique : ce qu'on éprouve ici, c'est qu'un plugin puisse
   se remplacer lui-même pendant qu'il répond — le site se tait alors au beau
   milieu de l'opération, et ce silence ne prouve rien. */
const agentCible = process.env.AGENT_CIBLE || '';

/* La nouvelle version paraît maintenant : on sert le catalogue qui l'annonce,
   on vieillit le dépôt, et on fait relire le parc. C'est la chaîne réelle —
   SVP relit le catalogue, l'inventaire le reprend, et la vue d'ensemble s'en
   aperçoit. Publier dès le départ aurait faussé tout ce qui précède, où le
   parcours vérifie qu'un parc à jour n'annonce plus rien. */
writeFileSync(site + '/zzztest-archives/paquets.xml',
	readFileSync(site + '/zzztest-archives/paquets-agent.xml', 'utf8'));
sqlEcrire("UPDATE spip_depots SET maj = datetime('now', '-3 days')");
await aller(page, '/ecrire/?exec=dashboard');
await page.locator('[data-parc-action="depots"]:not([data-parc-selection])').click();
await page.waitForFunction(() => /Termin|suivant/.test(
	(document.querySelector('#depots [data-parc-avancement]') || {}).textContent || ''),
	null, { timeout: 120000 }).catch(() => {});
await page.waitForTimeout(3000);

const agentAvant = JSON.parse(sql(
	"SELECT version, version_disponible FROM spip_dashboard_plugins"
	+ " WHERE prefixe = 'TOURDECONTROLE_AGENT'"))[0] || {};
dit('la parution est arrivée jusqu’à l’inventaire',
	agentAvant.version_disponible === agentCible,
	`${agentAvant.version || '?'} → ${agentAvant.version_disponible || '(aucune)'}`);

await aller(page, '/ecrire/?exec=dashboard');
const boutonAgent = page.locator('[data-parc-action="agent_maj"]');
dit('un bouton propose de mettre à jour l’agent du parc', (await boutonAgent.count()) === 1);

if (await boutonAgent.count()) {
	dit('le bouton porte le nombre de sites concernés',
		/\(1 site/.test(await boutonAgent.innerText()), (await boutonAgent.innerText()).trim());

	// Remplacer les fichiers d'un site sans prévenir n'est pas une interface :
	// la confirmation dit ce qui va se passer, sauvegarde comprise.
	const confirmation = await boutonAgent.getAttribute('data-parc-confirmer');
	dit('la confirmation annonce la sauvegarde et le silence',
		/sauvegard/i.test(confirmation) && /tair/i.test(confirmation), confirmation);

	const sauvegardesAvant = Number(JSON.parse(sql('SELECT COUNT(*) AS n FROM spip_dashboard_sauvegardes'))[0].n);

	// `once` et non `on` : un écouteur laissé en place répondrait aussi aux
	// confirmations des sections suivantes, qui ont les leurs — et Playwright
	// refuse qu'une même boîte soit acceptée deux fois.
	page.once('dialog', (d) => d.accept());
	await boutonAgent.click();
	// Le chantier fait bien plus d'allers-retours qu'une relecture de dépôts :
	// cinq étapes, dont une qui rejoue tant que SVP n'a pas fini.
	await page.waitForFunction(() => /Termin|suivant/.test(
		(document.querySelector('.dashboard-agent-parc [data-parc-avancement]') || {}).textContent || ''),
		null, { timeout: 600000 }).catch(() => {});
	await page.waitForTimeout(4000);

	const chantier = JSON.parse(sql(
		"SELECT operation, cible, statut, message FROM spip_dashboard_chantiers"
		+ " ORDER BY id_dashboard_chantier DESC LIMIT 1"))[0] || {};
	dit('un chantier de mise à jour a visé l’agent',
		chantier.operation === 'plugin_maj' && chantier.cible === 'TOURDECONTROLE_AGENT',
		`${chantier.operation || '?'} / ${chantier.cible || '?'}`);
	dit('le chantier est allé à son terme', chantier.statut === 'ok',
		`${chantier.statut || '?'} — ${(chantier.message || '').slice(0, 90)}`);

	// Toute mise à jour commence par une sauvegarde : celle de l'agent n'y
	// échappe pas, et c'est le seul filet quand le plugin qui répond est celui
	// qu'on remplace.
	dit('une sauvegarde a précédé le remplacement',
		Number(JSON.parse(sql('SELECT COUNT(*) AS n FROM spip_dashboard_sauvegardes'))[0].n) > sauvegardesAvant);

	// Sur le disque : SVP range le plugin sous plugins/auto/<prefixe>/v<version>,
	// à côté de l'ancien plutôt que par-dessus.
	dit('la nouvelle version est déployée à côté de l’ancienne',
		existsSync(`${site}/plugins/auto/tourdecontrole_agent/v${agentCible}`),
		`plugins/auto/tourdecontrole_agent/v${agentCible}`);
	dit('l’ancien dossier de l’agent est intact',
		readdirSync(`${site}/plugins`).some((d) => /^tourdecontrole_agent-/.test(d)),
		readdirSync(`${site}/plugins`).filter((d) => /^tourdecontrole_agent/.test(d)).join(' '));

	// Et surtout : l'agent répond encore. Un plugin qui se remplace lui-même
	// peut très bien avoir laissé le site sur le carreau.
	await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
	await bouton(page, 'Synchroniser');
	const apres = JSON.parse(sql(
		'SELECT etat, agent_version FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
	dit('l’agent répond encore après s’être remplacé', apres.etat === 'ok', apres.etat);

	/* Et il est toujours **actif** aux yeux de SPIP, sur un dossier qui existe.
	   En production, l'agent se retrouvait désactivé après sa propre mise à
	   jour : SVP efface le dossier de la version précédente, la meta le désigne
	   encore, et le recalcul écarte tout dossier absent — le plugin est
	   désactivé par son changement de nom. Un agent désactivé, c'est le site qui
	   sort du parc.
	   
	   Ce contrôle ne reproduit pas la condition de production à lui seul : ici
	   l'ancien dossier de l'agent survit (il sert de retour en arrière), donc la
	   meta ne peut pas désigner un dossier disparu. Il dit ce qu'on veut voir, et
	   le README nomme cet écart. */
	const actifsApres = (() => {
		const brut = JSON.parse(sql("SELECT valeur FROM spip_meta WHERE nom = 'plugin'"))[0] || {};
		const m = /"TOURDECONTROLE_AGENT"[^}]*?"dir";s:\d+:"([^"]*)"/.exec(String(brut.valeur || ''));
		return m ? m[1] : '';
	})();
	dit('l’agent est resté dans la liste des plugins actifs', actifsApres !== '', actifsApres || '(absent)');
	dit('et le dossier qu’elle désigne existe',
		actifsApres !== '' && existsSync(`${site}/plugins/${actifsApres}`),
		`plugins/${actifsApres}`);
	dit('le parc enregistre la nouvelle version de l’agent',
		apres.agent_version === agentCible, `${apres.agent_version} (attendu ${agentCible})`);

	// Un second passage ne doit rien refaire : plus de version supérieure, donc
	// plus de chantier — et surtout plus de sauvegarde sur chaque site du parc.
	await aller(page, '/ecrire/?exec=dashboard');
	dit('le bouton disparaît une fois le parc à jour',
		(await page.locator('[data-parc-action="agent_maj"]').count()) === 0);
}

console.log('\n### Script d’installation (spip_loader.php)');

// Le fichier est servi en .txt : le serveur de test exécuterait un .php au lieu
// d'en rendre la source, et l'agent recevrait « SPIP loader » au lieu du script.
// Le contrôle de contenu s'en aperçoit — c'est d'ailleurs lui qui l'a montré.
const loaderSource = site + '/core-archives/spip_loader.txt';
// Le vrai script est un stub de PHAR : en-tête PHP lisible, archive binaire à
// la suite, et des constantes de classe qui le datent. La copie de test reprend
// cet en-tête à l'identique — c'est lui que l'agent lit.
writeFileSync(loaderSource,
	"<?php\n\nnamespace Spip\\Loader;\n\nuse Phar;\n\nfinal class Stub\n{\n"
	+ "    public const VERSION = '8.0.5';\n\n"
	+ "    public const FULL_VERSION = '8.0.5';\n\n"
	+ "    public const DATE = '2026-09-04 06:44:10';\n\n"
	+ "    public const NAME = 'spip_loader.phar';\n}\n");

await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_spip_loader"]', base + '/core-archives/spip_loader.txt');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').first().click()]);
await page.waitForTimeout(600);

// L'opération est refusée tant que le site géré ne l'a pas accordée.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
dit('l’encadré du spip_loader est présent', (await page.locator('#loader').count()) === 1);
// Un lien de navigation vers le script du site, pas une action : un `a`, qui
// s'ouvre à côté. Son adresse se construit sur l'URL publique du site géré.
const lienLoader = page.locator('#loader a.btn[target="_blank"]');
dit('un lien mène au spip_loader du site',
	(await lienLoader.count()) === 1
		&& /\/spip_loader\.php$/.test((await lienLoader.getAttribute('href')) || ''),
	(await lienLoader.getAttribute('href')) || 'absent');
page.once('dialog', (d) => d.accept());
await page.locator('#loader form.bouton_action_post button').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(1500);
dit('le dépôt est refusé tant que le site ne l’autorise pas',
	/désactivée|autoris/i.test(await page.locator('body').innerText())
		&& !existsSync(site + '/spip_loader.php'),
	existsSync(site + '/spip_loader.php') ? 'fichier déposé malgré le refus' : 'refus');

// Accordée, l'opération dépose le fichier à la racine.
await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
await page.check('[name="op_loader"]').catch(() => {});
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(600);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await page.locator('[data-dashboard-loader-etat]').click();
await page.waitForTimeout(2000);
dit('l’état du spip_loader distant est lisible',
	/Présent/.test(await page.locator('#loader [data-loader-bloc="etat"]').innerText()),
	(await page.locator('#loader [data-loader-bloc="etat"]').innerText()).replace(/\s+/g, ' ').trim());

// Après le dépôt, l'état doit nommer la version et la date que le script annonce
// lui-même : la date du fichier ne dit que le jour où on l'a posé.


page.once('dialog', (d) => d.accept());
await page.locator('#loader form.bouton_action_post button').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2500);
dit('spip_loader.php est déposé à la racine du site', existsSync(site + '/spip_loader.php'));
dit('la version déposée est annoncée',
	/8\.0\.5/.test(await page.locator('body').innerText()),
	(await page.locator('.reponse_formulaire').first().innerText().catch(() => '—')).trim());
dit('le dépôt revient sous son encadré', page.url().includes('#loader'), page.url());

// Un second dépôt met l'ancien de côté plutôt que de l'effacer.
page.once('dialog', (d) => d.accept());
await page.locator('#loader form.bouton_action_post button').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2500);
await page.locator('[data-dashboard-loader-etat]').click();
await page.waitForTimeout(2000);
const etatLoader = (await page.locator('#loader [data-loader-bloc="etat"]').innerText()).replace(/\s+/g, ' ');
dit('la version annoncée par le script est lue', /8\.0\.5/.test(etatLoader), etatLoader.trim());
dit('la date de publication du script est lue', /2026-09-04/.test(etatLoader), etatLoader.trim());

dit('l’ancien spip_loader est conservé',
	readdirSync(site).some((n) => /^\.spip_loader\.php\.dashagent-\d{14}$/.test(n)),
	readdirSync(site).filter((n) => /spip_loader/.test(n)).join(', '));

// Et ce qui n'est pas un spip_loader ne s'installe pas.
writeFileSync(site + '/core-archives/faux.txt', "<?php\nunlink(__FILE__);\n");
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_spip_loader"]', base + '/core-archives/faux.txt');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').first().click()]);
await page.waitForTimeout(600);
const avantFaux = readFileSync(site + '/spip_loader.php', 'utf8');
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
page.once('dialog', (d) => d.accept());
await page.locator('#loader form.bouton_action_post button').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2000);
dit('un fichier qui n’est pas un spip_loader est refusé',
	readFileSync(site + '/spip_loader.php', 'utf8') === avantFaux
		&& /ressemble|PHP/i.test(await page.locator('body').innerText()),
	(await page.locator('.reponse_formulaire').first().innerText().catch(() => '—')).trim());

/* Le retrait du spip_loader : c'est le fichier le plus dangereux d'un site SPIP,
   et il n'a de raison d'être que le jour où l'on s'en sert. Supprimé pour les
   mêmes raisons que le spip_check, et retéléchargeable d'un clic. */
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_spip_loader"]', base + '/core-archives/spip_loader.txt');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').first().click()]);
await page.waitForTimeout(600);
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
page.once('dialog', (d) => d.accept());
await page.locator('#loader form.bouton_action_post').first().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2500);
dit('le spip_loader est de nouveau en place avant le test de retrait',
	existsSync(site + '/spip_loader.php'));

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
page.once('dialog', (d) => d.accept());
await page.locator('#loader form.bouton_action_post').last().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2000);
dit('spip_loader.php n’est plus à la racine', !existsSync(site + '/spip_loader.php'));
dit('le retrait du spip_loader revient sous son encadré', page.url().includes('#loader'), page.url());
dit('un retrait sans rien à retirer n’est pas une erreur (spip_loader)',
	await (async () => {
		page.once('dialog', (d) => d.accept());
		await page.locator('#loader form.bouton_action_post').last().locator('button').click();
		await page.waitForLoadState('domcontentloaded').catch(() => {});
		await page.waitForTimeout(1500);
		return /Aucun spip_loader/i.test(await page.locator('body').innerText());
	})(),
	(await page.locator('.reponse_formulaire').first().innerText().catch(() => '—')).trim());

/* Et le ménage : `glob('*.dashagent-…')` n'atteint pas un nom commençant par un
   point. Les anciens spip_loader écartés s'accumulaient donc indéfiniment à la
   racine, invisibles. Le balayage nomme désormais les deux orthographes. */
const entretien = readFileSync(
	site + '/' + readdirSync(site + '/plugins').filter((d) => /^tourdecontrole_agent-/.test(d))[0]
		.replace(/^/, 'plugins/') + '/genie/dashagent_entretien.php', 'utf8');
dit('le ménage de la racine nomme aussi les fichiers cachés',
	/glob\(\$racine \. '\.\*\.dashagent/.test(entretien));

console.log('\n### Contrôle d’intégrité (spip_check.php)');

/* Un livrable de test, servi en .txt pour la même raison que le spip_loader :
   le serveur exécuterait un .php au lieu d'en rendre la source.

   Sa forme reprend celle du vrai : les bibliothèques embarquées occupent tout
   le début du fichier, et les deux fonctions que le gabarit engendre viennent
   après. C'est ce qui oblige l'agent à relire la **queue** du fichier, et non
   son en-tête comme pour le spip_loader. Le remplissage le vérifie. */
const checkSource = site + '/core-archives/spip_check.txt';
writeFileSync(checkSource,
	"<?php\n\nnamespace Jfcherng\\Utility {\n\tclass MbString extends \\ArrayObject {}\n}\n\n"
	+ '/* ' + 'x'.repeat(300000) + " */\n\n"
	+ "function spipCheckToolVersion(): string {\n\treturn '2.4.0';\n}\n\n"
	+ "function spipCheckEdition(): string {\n\treturn 'complete';\n}\n");

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
dit('l’encadré de SPIP Check est présent', (await page.locator('#check').count()) === 1);

/* Le réglage porte une adresse par défaut, celle de la forge. On la vide le
   temps de vérifier le cas contraire : sans adresse, aucun bouton de dépôt —
   une fonction qui échouerait ne se propose pas. Ce cas se produit pour de bon
   dès qu'un parc préfère un miroir et efface la valeur avant de la remplacer. */
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
dit('le réglage porte l’adresse de la forge par défaut',
	/git\.spip\.net/.test(await page.inputValue('[name="url_spip_check"]')),
	await page.inputValue('[name="url_spip_check"]'));
await page.fill('[name="url_spip_check"]', '');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').first().click()]);
await page.waitForTimeout(600);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
dit('sans adresse réglée, aucun dépôt n’est proposé',
	(await page.locator('#check form.bouton_action_post').count()) === 0
		&& /adresse de téléchargement/i.test(await page.locator('#check').innerText()),
	(await page.locator('#check').innerText()).replace(/\s+/g, ' ').slice(0, 80));

await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_spip_check"]', base + '/core-archives/spip_check.txt');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').first().click()]);
await page.waitForTimeout(600);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
// Un lien de navigation vers l'outil chez le site géré, pas une action.
const lienCheck = page.locator('#check a.btn[target="_blank"]');
dit('un lien mène au spip_check du site',
	(await lienCheck.count()) === 1
		&& /\/spip_check\.php$/.test((await lienCheck.getAttribute('href')) || ''),
	(await lienCheck.getAttribute('href')) || 'absent');

// Refusé tant que le site géré ne l'a pas accordé — et sous une autorisation
// qui lui est propre : op_loader, déjà accordé plus haut, ne l'ouvre pas.
page.once('dialog', (d) => d.accept());
await page.locator('#check form.bouton_action_post button').first().click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(1500);
dit('le dépôt est refusé tant que le site ne l’autorise pas',
	/désactivée|autoris/i.test(await page.locator('body').innerText())
		&& !existsSync(site + '/spip_check.php'),
	existsSync(site + '/spip_check.php') ? 'fichier déposé malgré le refus' : 'refus');

await aller(page, '/ecrire/?exec=configurer_tourdecontrole_agent');
await page.check('[name="op_check"]').catch(() => {});
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(600);

await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await page.locator('[data-dashboard-check-etat]').click();
await page.waitForTimeout(2000);
const avantDepot = (await page.locator('#check [data-check-bloc="etat"]').innerText()).replace(/\s+/g, ' ');
dit('l’état annonce l’absence avant dépôt', /Présent\s*:\s*non/i.test(avantDepot), avantDepot.trim());

page.once('dialog', (d) => d.accept());
await page.locator('#check form.bouton_action_post').first().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2500);
dit('spip_check.php est déposé à la racine du site', existsSync(site + '/spip_check.php'));
dit('la version et l’édition déposées sont annoncées',
	/2\.4\.0/.test(await page.locator('body').innerText())
		&& /complete/.test(await page.locator('body').innerText()),
	(await page.locator('.reponse_formulaire').first().innerText().catch(() => '—')).trim());
dit('le dépôt revient sous son encadré', page.url().includes('#check'), page.url());

await page.locator('[data-dashboard-check-etat]').click();
await page.waitForTimeout(2000);
const etatCheck = (await page.locator('#check [data-check-bloc="etat"]').innerText()).replace(/\s+/g, ' ');
// La version est tout à la fin d'un fichier de 300 Ko : c'est la queue relue
// qui la trouve, pas l'en-tête.
dit('la version est lue dans la queue du fichier', /2\.4\.0/.test(etatCheck), etatCheck.trim());
dit('l’édition du livrable est lue', /complete/.test(etatCheck), etatCheck.trim());
// Sans fichier de configuration, SPIP Check n'ouvre son interface qu'à
// l'auteur nº 1 du site géré : le dire évite un clic pour rien.
dit('l’accès à l’outil est annoncé', /Acc[eè]s/i.test(etatCheck), etatCheck.trim());

// Un second dépôt met l'ancien de côté plutôt que de l'effacer.
page.once('dialog', (d) => d.accept());
await page.locator('#check form.bouton_action_post').first().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2500);
/* L'écart n'était qu'un filet le temps d'écrire : la nouvelle version en place,
   l'ancienne est effacée. Un script dont le nom commence par un point est
   précisément ce que SPIP Check signale comme dissimulation — lui laisser sa
   propre dépouille sous ce nom serait lui fabriquer son constat. */
dit('un second dépôt ne laisse pas d’ancien fichier caché',
	!readdirSync(site).some((n) => /^\.spip_check\.php\.dashagent-/.test(n)),
	readdirSync(site).filter((n) => /spip_check/.test(n)).join(', ') || 'seul le fichier en place');

// Ce qui n'est pas un spip_check ne s'installe pas — un spip_loader non plus,
// bien qu'il soit du PHP et qu'il parle de SPIP.
writeFileSync(site + '/core-archives/faux-check.txt',
	"<?php\n// spip_loader.php\n$spip_loader_version = '3.1.2';\necho 'SPIP';\n");
await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
await page.fill('[name="url_spip_check"]', base + '/core-archives/faux-check.txt');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').first().click()]);
await page.waitForTimeout(600);
const avantFauxCheck = readFileSync(site + '/spip_check.php', 'utf8');
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
page.once('dialog', (d) => d.accept());
await page.locator('#check form.bouton_action_post').first().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2000);
dit('un fichier qui n’est pas un spip_check est refusé',
	readFileSync(site + '/spip_check.php', 'utf8') === avantFauxCheck
		&& /ressemble|PHP/i.test(await page.locator('body').innerText()),
	(await page.locator('.reponse_formulaire').first().innerText().catch(() => '—')).trim());

/* Le retrait : cet outil n'a jamais eu vocation à rester. Supprimé, pas écarté
   sous un nom caché — il se retélécharge d'un clic, et un nom commençant par un
   point est ce qu'un contrôle d'intégrité signale comme dissimulation. */
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await page.locator('#check form.bouton_action_post').last().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(2000);
dit('spip_check.php n’est plus à la racine', !existsSync(site + '/spip_check.php'));
dit('il ne reste aucune dépouille cachée',
	!readdirSync(site).some((n) => /spip_check/.test(n)),
	readdirSync(site).filter((n) => /spip_check/.test(n)).join(', ') || 'aucune');

await page.locator('[data-dashboard-check-etat]').click();
await page.waitForTimeout(2000);
dit('l’état confirme l’absence après retrait',
	/Présent\s*:\s*non/i.test((await page.locator('#check [data-check-bloc="etat"]').innerText()).replace(/\s+/g, ' ')),
	(await page.locator('#check [data-check-bloc="etat"]').innerText()).replace(/\s+/g, ' ').trim());

// Un retrait sur un site qui n'a rien n'est pas une erreur.
await page.locator('#check form.bouton_action_post').last().locator('button').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(1500);
dit('un retrait sans rien à retirer n’est pas une erreur',
	/Aucun spip_check/i.test(await page.locator('body').innerText()),
	(await page.locator('.reponse_formulaire').first().innerText().catch(() => '—')).trim());

console.log('\n### Un site derrière un htpasswd');

/* Le cas réel : le serveur répond 401 **avant que PHP ne s'exécute**, donc la
   signature du protocole n'y peut rien — le code qui la vérifie n'est jamais
   atteint. `php -S` ne sait pas faire de htpasswd ; ce gardien le simule à
   l'identique du point de vue du client : refus sec avant tout traitement, et
   passage à l'agent une fois les identifiants reconnus.

   On lit `HTTP_AUTHORIZATION` plutôt que `PHP_AUTH_USER`, que le serveur
   intégré ne peuple pas toujours. */
writeFileSync(site + '/gardien.php',
	"<?php\n"
	+ "$entete = $_SERVER['HTTP_AUTHORIZATION'] ?? '';\n"
	+ "$attendu = 'Basic ' . base64_encode('jean:ouvre-toi');\n"
	+ "if ($entete !== $attendu) {\n"
	+ "\theader('WWW-Authenticate: Basic realm=\"prive\"');\n"
	+ "\thttp_response_code(401);\n"
	+ "\techo 'Authorization Required';\n"
	+ "\texit;\n"
	+ "}\n"
	+ "$_GET['action'] = 'dashagent';\n"
	+ "require __DIR__ . '/spip.php';\n");

// Le gardien répond bien 401 à qui ne s'annonce pas — sinon le test qui suit
// ne prouverait rien.
const sansAuth = await page.evaluate(async (u) => {
	const r = await fetch(u, { method: 'POST' });
	return r.status;
}, base + '/gardien.php?action=dashagent');
dit('le gardien refuse une requête sans identifiants', sansAuth === 401, String(sansAuth));

/* L'adresse garde son `action=dashagent` : le formulaire de la fiche refuse une
   url_agent qui ne le porte pas, et il a raison — c'est la garde qui attrape
   l'erreur classique, coller l'adresse du site au lieu de celle de l'agent. Le
   gardien, lui, ignore la requête et pose l'action lui-même. */
const urlGardien = base + '/gardien.php?action=dashagent';
sqlEcrire("UPDATE spip_dashboard_sites SET url_agent = '" + urlGardien + "' WHERE id_dashboard_site = 1");

// Sans identifiants enregistrés, la synchronisation échoue — et le message le
// dit, plutôt que de laisser croire à une panne de l'agent.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await bouton(page, 'Synchroniser');
const apres401 = JSON.parse(sql('SELECT etat, erreur FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
dit('sans identifiants, le site est en erreur', apres401.etat === 'erreur', apres401.etat);
dit('le 401 est rapporté tel quel', /401/.test(apres401.erreur), (apres401.erreur || '').slice(0, 80));

// On les renseigne par le formulaire, comme le ferait un humain.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1&modifier=oui');
dit('le formulaire garde l’adresse du gardien',
	(await page.inputValue('[name="url_agent"]')) === urlGardien,
	await page.inputValue('[name="url_agent"]'));
await page.fill('[name="auth_user"]', 'jean');
await page.fill('[name="auth_pass_clair"]', 'ouvre-toi');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(800);

const enBase = JSON.parse(sql('SELECT auth_user, auth_pass FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
dit('le nom d’utilisateur est enregistré en clair', enBase.auth_user === 'jean', enBase.auth_user);
// Le mot de passe porte sa marque de stockage — chiffré si le core fournit sa
// clef, marqué `p0:` sinon, jamais écrit nu.
dit('le mot de passe porte sa marque de stockage',
	/^(c2|p0):/.test(enBase.auth_pass || ''), (enBase.auth_pass || '').slice(0, 3));

// Et le franchissement réel de la porte.
sqlEcrire("UPDATE spip_dashboard_sites SET date_sync_ok = '2020-01-01 00:00:00'");
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await bouton(page, 'Synchroniser');
const apresAuth = JSON.parse(sql(
	'SELECT etat, date_sync_ok, version_spip FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
dit('avec les identifiants, la synchronisation passe le htpasswd',
	apresAuth.etat === 'ok' && apresAuth.date_sync_ok > '2020-01-01 00:00:00',
	`${apresAuth.etat} — ${apresAuth.date_sync_ok}`);
dit('et l’inventaire est bien celui du site', /^\d+\./.test(apresAuth.version_spip || ''), apresAuth.version_spip);

// Le formulaire ne réaffiche jamais le mot de passe.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1&modifier=oui');
dit('le mot de passe n’est jamais réinjecté dans le formulaire',
	(await page.inputValue('[name="auth_pass_clair"]')) === ''
		&& !(await page.locator('body').innerHTML()).includes('ouvre-toi'));
// Et un enregistrement sans toucher au champ le conserve.
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(800);
dit('un enregistrement sans rien saisir conserve le mot de passe',
	(JSON.parse(sql('SELECT auth_pass FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0].auth_pass || '') !== '');

// Le retrait des identifiants referme la porte.
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1&modifier=oui');
await page.check('[name="auth_retirer"]');
await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator('form input[type=submit]').last().click()]);
await page.waitForTimeout(800);
const retire = JSON.parse(sql('SELECT auth_user, auth_pass FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0];
dit('le retrait efface les deux champs',
	(retire.auth_user || '') === '' && (retire.auth_pass || '') === '',
	`user=${retire.auth_user || '(vide)'} pass=${(retire.auth_pass || '(vide)').slice(0, 3)}`);
// Et la porte se referme pour de bon : sans identifiants, le gardien refuse.
sqlEcrire("UPDATE spip_dashboard_sites SET url_agent = '" + urlGardien + "' WHERE id_dashboard_site = 1");
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
await bouton(page, 'Synchroniser');
dit('après retrait, le site redevient injoignable',
	JSON.parse(sql('SELECT etat FROM spip_dashboard_sites WHERE id_dashboard_site = 1'))[0].etat === 'erreur');

// On remet le site sur son agent direct : la suite du parcours n'a pas à
// traverser le gardien.
sqlEcrire("UPDATE spip_dashboard_sites SET url_agent = '" + base + "/spip.php?action=dashagent' WHERE id_dashboard_site = 1");

console.log('\n### Restauration du dump');
try {
	const verdict = execFileSync('php', ['-r', `
		$dir = getenv('SITE') . '/tmp/dashboard/sauvegardes';
		$f = null;
		foreach (glob($dir . '/*/*.sql.gz') ?: [] as $c) { $f = $c; }
		if (!$f) { echo 'AUCUN_FICHIER'; exit; }
		/* Pas gzdecode() : il ne rend que le premier membre, et une sauvegarde
		   découpée en porte un par tranche. La base restaurée serait amputée
		   sans qu'aucune erreur ne le dise. */
		$brut = file_get_contents($f);
		$sql = ''; $depart = 0;
		while ($depart < strlen($brut)) {
			$ctx = inflate_init(ZLIB_ENCODING_GZIP);
			$morceau = @inflate_add($ctx, substr($brut, $depart));
			if ($morceau === false) { echo 'REFUS_ZLIB'; exit; }
			$sql .= $morceau;
			$lu = (int) inflate_get_read_len($ctx);
			if ($lu <= 0) { break; }
			$depart += $lu;
		}
		$cible = getenv('TRAVAIL') . '/restauration.sqlite';
		@unlink($cible);
		$db = new SQLite3($cible);
		if (!$db->exec($sql)) { echo 'ERREUR:' . $db->lastErrorMsg(); exit; }
		$n = $db->querySingle('SELECT COUNT(*) FROM sqlite_master WHERE type="table"');
		echo 'OK:' . $n;
	`], { env: { ...process.env, SITE: site } }).toString();
	dit('dump rejouable dans une base neuve', verdict.startsWith('OK:'), verdict);
} catch (e) {
	dit('dump rejouable dans une base neuve', false, e.message.slice(0, 120));
}

console.log('\n### Le pavé de mise à jour du core, en haut de la fiche');

/* Il vivait en bas de page, sous SPIP Check, et *à l'intérieur* de
   l'autorisation « operer ». On vérifie ici sa position dans le document : un
   encadré présent mais relégué en bas est exactement le défaut qu'on corrige,
   et aucune assertion de présence ne l'aurait vu. */
await aller(page, '/ecrire/?exec=dashboard_site&id_dashboard_site=1');
{
	const ordre = await page.evaluate(() => {
		const blocs = Array.from(document.querySelectorAll('.dashboard-fiche'));
		return blocs.map((b) => b.id || '');
	});
	const rangCore = ordre.indexOf('core');
	const rangEtat = ordre.indexOf('etat');
	if (rangCore === -1) {
		/* Le site de test est à jour : l'encadré ne s'affiche pas, et c'est
		   correct. On le dit plutôt que de faire passer le contrôle pour
		   concluant — un test qui perd son sujet ne le dit jamais. */
		dit('pavé core absent car le site est à jour (contrôle non concluant)', rangEtat !== -1,
			ordre.join(' < '));
	} else {
		dit('le pavé core précède l’encadré d’état', rangCore < rangEtat, ordre.join(' < '));
	}
}

console.log('\n### Mettre à jour SPIP sur la sélection');

await aller(page, '/ecrire/?exec=dashboard');
{
	const bouton = await page.locator('[data-parc-action="core_maj"]').count();
	dit('le bouton de mise à jour du core est dans la barre groupée', bouton === 1, bouton + ' bouton(s)');

	const danger = await page.locator('[data-parc-action="core_maj"].btn_danger').count();
	dit('il porte la classe de danger', danger === 1);

	const confirme = await page.getAttribute('[data-parc-action="core_maj"]', 'data-parc-confirmer');
	dit('il demande confirmation avec le décompte', !!confirme && confirme.includes('@nb@'), String(confirme));

	/* Pas de jumeau « tout le parc » : c'est une décision, et elle doit tenir
	   dans le temps. Un bouton sans data-parc-selection viserait tout le parc. */
	const sansSelection = await page.locator('[data-parc-action="core_maj"]:not([data-parc-selection="oui"])').count();
	dit('aucun bouton « core sur tout le parc »', sansSelection === 0);

	const file = await page.locator('[data-parc-file="core_maj"] li[data-site]').count();
	dit('la file d’adresses signées du core est peuplée', file >= 1, file + ' site(s)');

	/* La règle qui tient tout : aucune adresse n'est fabriquée en JavaScript,
	   et chaque adresse est signée pour son couple opération/site. */
	const href = await page.getAttribute('[data-parc-file="core_maj"] li[data-site] a', 'href');
	dit('l’adresse est signée pour core_maj', !!href && href.includes('core_maj') && /arg=|hash=/.test(href),
		String(href).slice(0, 120));
}

console.log('\n### Alertes : réglages et notifications');

await aller(page, '/ecrire/?exec=configurer_tourdecontrole');
{
	dit('le formulaire porte la bascule des alertes',
		(await page.locator('[name="alerte_active"]').count()) === 1);
	dit('il porte la liste des destinataires',
		(await page.locator('[name="alerte_destinataires"]').count()) === 1);

	/* La clef VAPID doit être fabriquée et servie au navigateur : sans elle,
	   `pushManager.subscribe()` ne peut rien faire. Soixante-cinq octets une
	   fois décodée — c'est la forme non compressée d'un point P-256. */
	const clef = await page.getAttribute('[data-dashboard-alertes]', 'data-clef');
	dit('la clef publique VAPID est servie au navigateur', !!clef && clef.length > 80, String(clef).slice(0, 20) + '…');
	if (clef) {
		const octets = Buffer.from(clef.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
		dit('elle fait 65 octets et commence par 0x04', octets.length === 65 && octets[0] === 4,
			octets.length + ' octets, premier = ' + octets[0]);
	}

	const portee = await page.getAttribute('[data-dashboard-alertes]', 'data-portee');
	dit('la portée du service worker est l’espace privé, pas la racine',
		!!portee && portee.endsWith('/') && portee !== '/', String(portee));

	const abonner = await page.getAttribute('[data-dashboard-alertes]', 'data-abonner');
	dit('l’adresse d’abonnement est signée', !!abonner && /arg=|hash=/.test(abonner), String(abonner).slice(0, 120));
}

/* Le service worker doit être servi par son adresse stable, avec le bon type
   MIME : un navigateur refuse d'enregistrer un service worker servi en
   text/html, et le message d'erreur ne dit pas pourquoi. */
{
	const reponse = await page.request.get(base + '/spip.php?action=dashboard_sw');
	dit('le service worker répond 200', reponse.status() === 200, String(reponse.status()));
	const type = reponse.headers()['content-type'] || '';
	dit('il est servi comme du JavaScript', type.includes('javascript'), type);
	const corps = await reponse.text();
	dit('il écoute bien l’événement push', corps.includes("addEventListener('push'"));
	dit('il n’intercepte pas le réseau', !corps.includes("addEventListener('fetch'"));
}

console.log('\n### Alertes : ce que dirait le parc');

/* L'alerte se calcule sur l'état réel du site de test. On ne vérifie pas son
   contenu — il dépend du parcours — mais qu'elle se calcule sans erreur et
   que l'empreinte est stable : c'est elle qui décide des envois. */
try {
	/* Surtout pas de `define('_ECRIRE_INC_VERSION')` avant l'amorçage : c'est
	   la constante par laquelle SPIP reconnaît qu'il est déjà chargé, et la
	   poser d'avance fait que `inc_version.php` ne charge rien du tout —
	   `include_spip()` reste alors indéfinie. Le premier essai s'y est laissé
	   prendre, et l'exception a emporté la fin du parcours. */
	const verdict = execFileSync('php', ['-r', `
		chdir(getenv('SITE'));
		require_once 'vendor/autoload.php';
		include_once SpipLeague\\Component\\Kernel\\param('spip.dirs.core') . 'inc_version.php';
		/* Un amorçage nu ne charge pas la couche SQL : sous le web et dans un
		   génie, SPIP s'en charge, ici il faut le dire. */
		include_spip('base/abstract_sql');
		include_spip('inc/dashboard_alertes');
		$etat = dashboard_alerte_etat();
		$a = dashboard_alerte_empreinte($etat);
		$b = dashboard_alerte_empreinte(dashboard_alerte_etat());
		$m = dashboard_alerte_texte($etat, 'https://exemple.org/ecrire/?exec=dashboard');
		echo 'VERDICT:' . ($a === $b ? 'STABLE' : 'INSTABLE') . ':' . strlen($a) . ':' . strlen($m['sujet']);
	`], { env: { ...process.env, SITE: site } }).toString();
	const ligne = (verdict.match(/VERDICT:(\S+)/) || [])[1] || '';
	const [stable, taille, sujet] = ligne.split(':');
	dit('l’alerte se calcule sur le parc réel', stable === 'STABLE', verdict.slice(-200));
	dit('l’empreinte est un sha256', Number(taille) === 64, String(taille));
	dit('le sujet du message n’est pas vide', Number(sujet) > 0, String(sujet));
} catch (e) {
	/* Une section qui explose ne doit pas emporter celles d'après : le
	   parcours perdrait le reste de ses contrôles pour un seul défaut. */
	dit('l’alerte se calcule sur le parc réel', false, String(e.message).slice(0, 200));
}

/* L'envoi passe par la fonction surchargeable de SPIP, et non par `mail()` :
   c'est ce qui laisse un plugin comme Facteur prendre la main pour envoyer en
   SMTP. Le contrôle relit d'où vient la fonction réellement résolue — écrire
   `charger_fonction()` ne prouve pas qu'elle trouve quelque chose. */
try {
	const resolu = execFileSync('php', ['-r', `
		chdir(getenv('SITE'));
		require_once 'vendor/autoload.php';
		include_once SpipLeague\\Component\\Kernel\\param('spip.dirs.core') . 'inc_version.php';
		include_spip('base/abstract_sql');
		include_spip('inc/envoyer_mail');
		$f = charger_fonction('envoyer_mail', 'inc', true);
		if (!$f) { echo 'MAIL:AUCUNE'; exit; }
		$r = new ReflectionFunction($f);
		echo 'MAIL:' . $f . ':' . basename(dirname($r->getFileName())) . '/' . basename($r->getFileName());
	`], { env: { ...process.env, SITE: site } }).toString();
	const ligne = (resolu.match(/MAIL:(\S+)/) || [])[1] || '';
	dit('l’envoi de courriel passe par la fonction surchargeable de SPIP',
		ligne.startsWith('inc_envoyer_mail'), ligne || resolu.slice(-160));
	dit('elle vient bien du core et non d’une définition à nous',
		ligne.includes('inc/envoyer_mail.php'), ligne);
} catch (e) {
	dit('l’envoi de courriel passe par la fonction surchargeable de SPIP', false,
		String(e.message).slice(0, 200));
}

console.log('\n### Le cron en ligne de commande');

/* Le script d'OVH, sur le site réel. Deux choses seulement, mais ce sont
   celles qui ont cassé au premier essai : il se termine, et il refuse d'être
   atteint par le web. */
try {
	/* Le fichier est pris dans le plugin **tel que le site l'a installé**, par
	   glob sur le préfixe : un chemin qui figerait la version casserait au
	   prochain numéro. */
	const dossierTour = readdirSync(`${site}/plugins`).find((d) => d.startsWith('tourdecontrole-'));
	const cron = `${site}/cron-spip.php`;
	copyFileSync(`${site}/plugins/${dossierTour}/outils/cron.php`, cron);

	const debut = Date.now();
	let sortie = '';
	try {
		/* Le compte rendu part sur la sortie d'erreur, et c'est voulu : la
		   sortie standard d'une tâche planifiée est postée par courriel, et un
		   passage qui n'a rien à dire ne doit rien produire. Capturer stdout
		   seul — ce que fait `execFileSync` — ne ramenait donc rien du tout. */
		sortie = execFileSync('sh', ['-c',
			`php ${JSON.stringify(cron)} --duree=10 --tours=5 --verbeux 2>&1`],
			{ cwd: site, timeout: 60000 }).toString();
	} catch (e) {
		sortie = String(e.stdout || '') + String(e.stderr || '');
	}
	const duree = (Date.now() - debut) / 1000;
	dit('le cron se termine dans son budget', duree < 30, duree.toFixed(1) + ' s');
	dit('il rend compte de ses tours', /tour \d|rien à faire/.test(sortie), sortie.slice(0, 200));

	/* Il vit dans l'espace web : atteint par un navigateur, il ne doit rien
	   faire. C'est la seule protection entre une adresse publique et
	   l'exécution des tâches de fond. */
	const parLeWeb = await page.request.get(base + '/cron-spip.php');
	dit('atteint par le web, il refuse', parLeWeb.status() === 404, String(parLeWeb.status()));
	unlinkSync(cron);
} catch (e) {
	dit('le cron se termine dans son budget', false, String(e.message).slice(0, 200));
}


console.log('\n### Journal du parc');

/* Rien de ce qui suit n'est prouvé par l'analyse statique : le critère `?IN`
   veut un tableau — une chaîne « 3,7 » y compterait pour un seul identifiant
   sans que rien ne le dise —, le `?` d'un critère se place avant l'opérateur,
   et `form_hidden` est ce qui empêche un formulaire GET de perdre son `exec`.
   Seul le rendu tranche. */
{
	await ouvrir(page, 'la page du journal du parc s’ouvre', '/ecrire/?exec=dashboard_journal');

	const corps = await page.locator('body').innerText();
	dit('elle ne porte pas d’erreur de compilation',
		!/Argument manquant|zbug|erreur_squelette|Boucle .* inconnue/i.test(corps),
		corps.slice(0, 200));

	/* Le formulaire de filtres, et ses cinq champs. */
	for (const champ of ['id_dashboard_site[]', 'statut', 'operation', 'jours', 'id_auteur']) {
		dit(`le filtre « ${champ} » est présent`,
			(await page.locator(`[name="${champ}"]`).count()) === 1);
	}

	/* `form_hidden` : sans lui, un formulaire GET perd la chaîne de requête de
	   son action, donc `exec`, et l'envoi retombe sur l'accueil du privé. */
	const cache = await page.locator('form.formulaire_spip input[type=hidden][name="exec"]').count();
	dit('le formulaire garde son exec en champ caché', cache === 1, `${cache} champ(s)`);

	const lignes = await page.locator('#journal table.spip tbody tr').count();
	dit('le journal du parc liste des opérations', lignes >= 1, `${lignes} ligne(s)`);

	dit('la rétention est annoncée',
		/conserv/i.test(corps) && /\d+\s*jours/.test(corps));

	/* Le fil d'Ariane doit remonter au parc, et non à la page inexistante que
	   fabrique l'échafaudage de SPIP depuis le nom de la table. */
	const chemin = await page.locator('.chemin, #chemin, nav.chemin').first().innerText().catch(() => '');
	dit('le fil d’Ariane remonte au parc', /parc|dashboard|contr/i.test(chemin), chemin.slice(0, 80));
}

console.log('\n### Journal du parc : chaque filtre porte vraiment');

/* Un filtre ignoré ne se voit pas : la page s'affiche, la liste aussi. Pire,
   un contrôle « ce filtre rend des lignes » passe au vert alors que le filtre
   est mort — il rend *toutes* les lignes.

   La seule direction qui discrimine est l'inverse : une valeur qui ne peut
   rien désigner doit rendre **zéro** ligne. Un filtre mort en rendrait
   cinquante. C'est ainsi qu'on a découvert que le `?` de `{champ ?IN …}` teste
   la variable d'environnement portant le nom du **champ**, et non la valeur
   qu'on lui passe : avec une URL en `sites[]`, la condition cherchait
   `id_dashboard_site`, ne le trouvait pas, et retirait le filtre. Trois
   filtres sur cinq étaient morts ainsi. */
{
	sqlEcrire(`INSERT INTO spip_dashboard_journal (id_dashboard_site, id_auteur, operation, statut, message, detail, duree, date)
	           VALUES (1, 1, 'sync', 'erreur', 'panne de démonstration', '', 12, datetime('now'))`);

	const compter = async (params) => {
		await aller(page, '/ecrire/?exec=dashboard_journal' + params);
		return page.locator('#journal table.spip tbody tr').count();
	};

	const tout = await compter('');
	dit('sans filtre, le journal liste des opérations', tout >= 2, `${tout} ligne(s)`);

	/* Pour chacun des cinq filtres : une valeur impossible doit tout écarter.
	   C'est le contrôle qui a manqué, et celui qui coûte le moins cher. */
	const impossibles = [
		['site inconnu', '&id_dashboard_site[]=99999'],
		['statut inventé', '&statut=nimportequoi'],
		['opération inconnue', '&operation=nimportequoi'],
		['auteur inconnu', '&id_auteur=99999'],
	];
	for (const [quoi, params] of impossibles) {
		const n = await compter(params);
		dit(`un ${quoi} ne rend aucune ligne`, n === 0, `${n} ligne(s) sur ${tout}`);
	}

	/* Et dans l'autre sens : une valeur qui existe doit rendre quelque chose,
	   sans quoi le filtre serait simplement cassé dans l'autre direction. */
	const possibles = [
		['site connu', '&id_dashboard_site[]=1'],
		['statut erreur', '&statut=erreur'],
		['opération sync', '&operation=sync'],
	];
	for (const [quoi, params] of possibles) {
		const n = await compter(params);
		dit(`un ${quoi} rend des lignes`, n >= 1, `${n} ligne(s)`);
	}

	/* Le statut doit en outre *réduire* : s'il rend autant que sans filtre,
	   c'est qu'il ne porte pas. Le journal contient des lignes « ok » et la
	   ligne en erreur qu'on vient d'insérer. */
	const erreursSeules = await compter('&statut=erreur');
	dit('filtrer sur les erreurs réduit la liste', erreursSeules < tout,
		`${erreursSeules} sur ${tout}`);

	/* La période : le critère est inconditionnel, donc son plancher doit
	   mordre. Une fenêtre d'un jour garde ce qu'on vient d'insérer ; la même
	   requête ne doit pas rendre davantage que sans filtre. */
	const recent = await compter('&jours=1');
	dit('la fenêtre d’un jour rend des lignes', recent >= 1, `${recent} ligne(s)`);
	dit('et n’en invente pas', recent <= tout, `${recent} sur ${tout}`);

	/* Deux filtres à la fois : ils doivent se cumuler, pas s'annuler. */
	const croise = await compter('&statut=erreur&id_dashboard_site[]=99999');
	dit('deux filtres se cumulent', croise === 0, `${croise} ligne(s)`);
}

console.log('\n### Page unifiée des mises à jour de plugins');

/* Le site du banc porte le plugin zzztest, déjà mis à jour plus haut. On lui
   repose un retard en base plutôt que de refaire toute la mécanique de dépôt :
   ce qu'on éprouve ici est la page, la sélection et le verdict, pas SVP. */
sqlEcrire("UPDATE spip_dashboard_plugins SET maj_disponible = 'oui', distribue = 'non',"
	+ " version = '1.0.0', version_disponible = '1.0.1', version_retenue = '1.0.1'"
	+ " WHERE prefixe = 'ZZZTEST' AND id_dashboard_site = 1");

const pagePlugins = await aller(page, '/ecrire/?exec=dashboard_plugins');
dit('la page des mises à jour répond', (await erreurs(page)).length === 0,
	(await erreurs(page)).join(' ; '));

/* Le contrôle qui attrape le piège du bloc optionnel : un crochet littéral dans
   son contenu fait rendre tout le bloc en clair, commentaires de squelette
   compris. La page nomme son champ `maj[]`, donc elle en porte. Aucune erreur
   n'est levée — seule la prose technique à l'écran le dirait. */
dit('aucun commentaire de squelette n’a fui dans la page',
	!pagePlugins.includes('bloc optionnel') && !pagePlugins.includes('#REM'),
	pagePlugins.slice(0, 300));
dit('le champ de sélection est bien un champ, pas du texte',
	(await page.locator('input[name="maj[]"]').count()) >= 1,
	String(await page.locator('input[name="maj[]"]').count()));
dit('le site est nommé', pagePlugins.includes('Site de test'));

/* Le bouton est inerte sans sélection : un bouton qui ne fait rien sans le dire
   est un défaut à lui seul. */
dit('le bouton de validation est désactivé sans sélection',
	await page.locator('[data-lot-valider]').isDisabled());

const caseMaj = page.locator('input[name="maj[]"]').first();
await caseMaj.check();
await page.waitForTimeout(300);
dit('cocher une mise à jour active le bouton',
	!(await page.locator('[data-lot-valider]').isDisabled()));
dit('le décompte de la sélection s’affiche',
	(await page.locator('.dashboard-lot-compte').innerText()).includes('1'),
	await page.locator('.dashboard-lot-compte').innerText());

/* La case d'un site suit ses plugins, et vice-versa. */
await page.locator('[data-lot-site]').first().check();
await page.waitForTimeout(200);
dit('cocher le site coche ses plugins', await caseMaj.isChecked());

await page.locator('[data-lot-valider]').click();
await page.waitForLoadState('domcontentloaded').catch(() => {});
await page.waitForTimeout(1000);

const urlLot = page.url();
dit('la validation renvoie vers un lot', /[?&]lot=[0-9a-f]{16}/.test(urlLot), urlLot);
const lot = (urlLot.match(/[?&]lot=([0-9a-f]{16})/) || [])[1] || '';

const chantierLot = JSON.parse(sql(
	"SELECT operation, lot, reste, statut FROM spip_dashboard_chantiers"
	+ " WHERE lot != '' ORDER BY id_dashboard_chantier DESC LIMIT 1"))[0] || {};
dit('un chantier du bon type a été ouvert', chantierLot.operation === 'plugin_maj_choix',
	JSON.stringify(chantierLot));
dit('il porte le lot de l’adresse', chantierLot.lot === lot, `${chantierLot.lot} / ${lot}`);

/* Le contrôle qui compte, et il est écrit à l'envers : la file du chantier doit
   porter **exactement** ce qui a été coché. Si la garde sautait, l'étape la
   reconstituerait depuis l'inventaire et deux cases cochées deviendraient autant
   de mises à jour que le site a de plugins en retard — chacune réussissant, donc
   rien pour le signaler. */
dit('la file reçue est exactement la sélection', chantierLot.reste === 'ZZZTEST',
	chantierLot.reste);

/* Le navigateur pousse le lot. Au terme, la page se recharge et le verdict est
   calculé sur l'inventaire d'après — le succès se constate, il ne se déduit pas
   de ce qu'a répondu l'appel. */
await page.waitForFunction(
	() => document.querySelector('#suite') !== null,
	null,
	{ timeout: 240000 }
).catch(() => {});
await page.waitForTimeout(1500);

const apresLot = await aller(page, `/ecrire/?exec=dashboard_plugins&lot=${lot}`);
dit('l’écran de résultat répond', (await erreurs(page)).length === 0,
	(await erreurs(page)).join(' ; '));
dit('le lot est achevé', (await page.locator('#suite').count()) === 1, apresLot.slice(0, 400));
dit('le retour à la vue d’ensemble est proposé',
	(await page.locator('#suite a.btn').first().getAttribute('href') || '').includes('exec=dashboard'));

const finLot = JSON.parse(sql(
	`SELECT statut, message FROM spip_dashboard_chantiers WHERE lot = '${lot}'`))[0] || {};
/* Les statuts terminaux du moteur sont « ok » et « erreur ». J'avais écrit
   « fini » ici comme dans le code, et les deux erreurs s'annulaient : le contrôle
   passait au vert sur un défaut réel. La liste est celle de
   `dashboard_chantier_fini()`, à qui le vocabulaire appartient. */
dit('le chantier du lot est terminé', ['ok', 'erreur'].includes(finLot.statut),
	JSON.stringify(finLot));
dit('et il est terminé sans erreur', finLot.statut === 'ok', JSON.stringify(finLot));

/* Le verdict se lit sur l'inventaire : plus de retard sur ce plugin. */
const inventaireApres = JSON.parse(sql(
	"SELECT maj_disponible FROM spip_dashboard_plugins WHERE prefixe = 'ZZZTEST' AND id_dashboard_site = 1"))[0] || {};
dit('l’inventaire ne déclare plus le plugin en retard',
	inventaireApres.maj_disponible === 'non', JSON.stringify(inventaireApres));
dit('et la page le dit réussi', apresLot.includes('ZZZTEST'), apresLot.slice(0, 400));

/* Un lot forgé ne donne rien : le jeton désigne, il n'autorise pas, et un jeton
   qui ne correspond à rien doit rendre la page de sélection, pas une erreur. */
const faux = await aller(page, '/ecrire/?exec=dashboard_plugins&lot=' + 'f'.repeat(16));
dit('un lot inconnu ne fait pas tomber la page', (await erreurs(page)).length === 0,
	(await erreurs(page)).join(' ; '));
dit('un jeton mal formé est ignoré',
	(await aller(page, '/ecrire/?exec=dashboard_plugins&lot=pas-un-jeton')).length > 0
	&& (await erreurs(page)).length === 0, (await erreurs(page)).join(' ; '));

/* Le fil d'Ariane, comme pour le journal : sans squelette à nous, SPIP fabrique
   un lien de remontée vers une page qui n'existe pas. */
await aller(page, '/ecrire/?exec=dashboard_plugins');
// `#chemin` : c'est là que SPIP rend son fil d'Ariane. Le sélecteur que j'avais
// écrit ne désignait rien, et le contrôle échouait sur un squelette correct.
const arianePlugins = await page.locator('.chemin, #chemin, nav.chemin').first()
	.innerText().catch(() => '');
dit('le fil d’Ariane remonte au parc', arianePlugins.includes('Parc de sites SPIP'),
	arianePlugins.replace(/\s+/g, ' '));

/* Et le lien depuis la vue d'ensemble. */
const parcLien = await aller(page, '/ecrire/?exec=dashboard');
dit('la vue d’ensemble mène à la page des mises à jour',
	(await page.locator('a[href*="exec=dashboard_plugins"]').count()) >= 1,
	parcLien.slice(0, 200));

/* La couverture du contrôle anti-fuite, dite en clair. Elle ne tient qu'à une
   chose : que les chargements de page passent par `aller()`. Un `page.goto()`
   direct ajouté plus tard sortirait du filet sans que rien ne le signale — le
   parcours resterait vert en ayant cessé de regarder une page. Le plancher est
   donc affirmé, comme n'importe quel autre contrôle. */
dit('le contrôle anti-fuite couvre tout le parcours', fuites >= 80, fuites + ' page(s) relue(s)');

console.log('\n' + (echecs ? `=== ${echecs} ÉCHEC(S) ===` : '=== PARCOURS COMPLET SANS ERREUR ==='));
await nav.close();
process.exit(echecs ? 1 : 0);

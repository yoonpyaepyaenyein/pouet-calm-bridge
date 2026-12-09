import assert from 'node:assert/strict';
import test from 'node:test';
import {
	checkUrl,
	extractArticle,
	isPrivateAddress,
	readArticle,
	readLinkedArticles,
} from '../lib/article.js';
import { formatConversation } from '../lib/conversation.js';

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const privateDns = async () => [{ address: '10.0.0.5', family: 4 }];

const PARAGRAPH =
	'Dans les administrations, personne n’est idiot, personne n’est méchant, tout est conforme, et pourtant rien ne marche.';
const ARTICLE_HTML = `<html><head>
<meta property="og:site_name" content="La Grande Conversation">
<script>var tracking = "ignore me, I am a script and not the article";</script>
</head><body>
<nav><p>Accueil — Rubriques — Abonnez-vous à notre newsletter aujourd’hui</p></nav>
<article>
<h1>Pourquoi l’État numérique échoue malgré des équipes compétentes</h1>
<p>${PARAGRAPH}</p>
<p>Les équipes autonomes responsables de produits numériques restent minoritaires dans le secteur public.</p>
<p>Court.</p>
</article>
<footer><p>Mentions légales et conditions générales d’utilisation du site</p></footer>
</body></html>`;

const htmlResponse = (html, { status = 200, type = 'text/html; charset=utf-8', headers = {} } = {}) =>
	new Response(html, { status, headers: { 'content-type': type, ...headers } });

test('internal and reserved addresses are never fetched', () => {
	for (const address of [
		'127.0.0.1',
		'10.1.2.3',
		'172.16.0.1',
		'172.31.255.255',
		'192.168.1.1',
		'169.254.169.254', // cloud metadata
		'100.64.0.1',
		'0.0.0.0',
		'::1',
		'fd00::1',
		'fe80::1',
		'::ffff:127.0.0.1',
		'not an ip',
	]) {
		assert.equal(isPrivateAddress(address), true, address);
	}
	for (const address of ['93.184.216.34', '172.32.0.1', '2606:4700::1111']) {
		assert.equal(isPrivateAddress(address), false, address);
	}
});

test('only https on a public host name may be fetched', async () => {
	assert.ok(await checkUrl('https://www.lemonde.fr/a', publicDns));
	for (const url of [
		'http://www.lemonde.fr/a',
		'https://user:pw@www.lemonde.fr/a',
		'https://www.lemonde.fr:8443/a',
		'https://127.0.0.1/a',
		'https://[::1]/a',
		'https://localhost/a',
		'https://intranet/a',
		'file:///etc/passwd',
		'not a url',
	]) {
		assert.equal(await checkUrl(url, publicDns), null, url);
	}
	// A public-looking name that resolves inside the network is refused too.
	assert.equal(await checkUrl('https://evil.example/a', privateDns), null);
	assert.equal(
		await checkUrl('https://down.example/a', async () => {
			throw new Error('ENOTFOUND');
		}),
		null,
	);
});

test('the article text is its paragraphs, without menus, scripts or footers', () => {
	const text = extractArticle(ARTICLE_HTML);
	assert.match(text, /personne n’est idiot/);
	assert.match(text, /équipes autonomes/);
	assert.doesNotMatch(text, /tracking|Abonnez-vous|Mentions légales|Court\./);
});

test('a page with no real prose gives nothing', () => {
	assert.equal(extractArticle('<html><body><p>Hello</p></body></html>'), '');
});

test('long articles are cut at a sentence end', () => {
	const html = `<article>${'<p>Une phrase assez longue pour compter comme un paragraphe.</p>'.repeat(200)}</article>`;
	const text = extractArticle(html, 500);
	assert.ok(text.length <= 500);
	assert.ok(text.endsWith('.'));
});

test('an article is read with its publication name', async () => {
	const seen = [];
	const article = await readArticle('https://legrandcontinent.example/article', {
		resolve: publicDns,
		fetchImpl: async (url, options) => {
			seen.push({ url, options });
			return htmlResponse(ARTICLE_HTML);
		},
	});
	assert.equal(article.site, 'La Grande Conversation');
	assert.match(article.text, /personne n’est méchant/);
	// Redirects are followed by hand, so each hop is checked.
	assert.equal(seen[0].options.redirect, 'manual');
});

test('a redirect into the private network is not followed', async () => {
	const calls = [];
	const article = await readArticle('https://short.example/x', {
		resolve: async host =>
			host === 'internal.example' ? privateDns() : publicDns(),
		fetchImpl: async url => {
			calls.push(url);
			return htmlResponse('', {
				status: 302,
				headers: { location: 'https://internal.example/admin' },
			});
		},
	});
	assert.equal(article, null);
	assert.deepEqual(calls, ['https://short.example/x']);
});

test('a public redirect is followed, but only a few times', async () => {
	let hops = 0;
	const loop = await readArticle('https://a.example/0', {
		resolve: publicDns,
		fetchImpl: async () => {
			hops += 1;
			return htmlResponse('', { status: 301, headers: { location: `https://a.example/${hops}` } });
		},
	});
	assert.equal(loop, null);
	assert.equal(hops, 4);

	let step = 0;
	const article = await readArticle('https://lnk.example/x', {
		resolve: publicDns,
		fetchImpl: async () => {
			step += 1;
			return step === 1
				? htmlResponse('', { status: 301, headers: { location: 'https://news.example/a' } })
				: htmlResponse(ARTICLE_HTML);
		},
	});
	assert.match(article.text, /équipes autonomes/);
});

test('anything else that goes wrong gives the card instead, never an error', async () => {
	const cases = [
		async () => htmlResponse('nope', { status: 404 }),
		async () => htmlResponse('%PDF-1.4', { type: 'application/pdf' }),
		async () => {
			throw new Error('network down');
		},
	];
	for (const fetchImpl of cases) {
		assert.equal(
			await readArticle('https://news.example/a', { resolve: publicDns, fetchImpl }),
			null,
		);
	}
});

test('the shared article reaches the model inside the link it belongs to', async () => {
	const root = {
		id: '1',
		visibility: 'public',
		content: '<p>Pourquoi rien ne marche ?</p>',
		account: { display_name: 'Pierre' },
		card: { url: 'https://news.example/a', title: 'Titre', description: 'Desc' },
	};
	const reply = {
		id: '2',
		visibility: 'public',
		content: '<p>Vision caricaturale.</p>',
		account: { display_name: 'Emmanuel' },
	};
	const articles = await readLinkedArticles([root], {
		resolve: publicDns,
		fetchImpl: async () => htmlResponse(ARTICLE_HTML),
	});
	const { original, replies } = JSON.parse(
		formatConversation(root, [reply], { articles }).content,
	);
	assert.equal(original.link.site, 'La Grande Conversation');
	assert.match(original.link.article, /personne n’est idiot/);
	assert.equal(original.link.title, 'Titre');
	// The URL itself is still never passed on.
	assert.ok(!JSON.stringify(original).includes('news.example'));
	assert.equal(replies[0].author, 'Emmanuel');
});

test('a LinkedIn short link is followed to the article it leads to', async () => {
	const seen = [];
	const article = await readArticle('https://lnkd.in/eBDXwkk4', {
		resolve: publicDns,
		fetchImpl: async url => {
			seen.push(url);
			return url.startsWith('https://lnkd.in/')
				? htmlResponse(
						'<html><a href="https://www.linkedin.com">LinkedIn</a><a href="https://static.licdn.com/x">css</a><a href="https://www.linkedin.com/legal">Legal</a><a href="https://www.lagrandeconversation.com/societe/travail-reel-travail-prescrit/">Continue</a></html>',
				  )
				: htmlResponse(ARTICLE_HTML);
		},
	});
	assert.match(article.text, /personne n’est idiot/);
	assert.deepEqual(seen, [
		'https://lnkd.in/eBDXwkk4',
		'https://www.lagrandeconversation.com/societe/travail-reel-travail-prescrit/',
	]);
	// Any other page without prose is not followed anywhere.
	assert.equal(
		await readArticle('https://other.example/x', {
			resolve: publicDns,
			fetchImpl: async () => htmlResponse('<a href="https://news.example/a">x</a>'),
		}),
		null,
	);
});

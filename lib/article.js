import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { CONFIG } from './config.js';
import { cleanText } from './cleanText.js';

/**
 * Reads the text of an article someone shared in a thread.
 *
 * Ticket #29: the client's own test answered well with ChatGPT "because it has
 * read the article in the link", while the bot only had Mastodon's preview
 * card (a title and a line). So the bridge fetches the page itself and hands
 * the model the article's paragraphs.
 *
 * The address comes from a post, so anyone can choose it. The fetch is limited
 * to what a reader's browser could open: https on the default port, a public
 * address (never this machine, a private network or a cloud metadata service),
 * at most a few redirects, each checked again, a short time limit and a size
 * cap. Anything that goes wrong gives back null and the bot answers from the
 * card, as before. Paywalled pages give only what is free to read.
 */

const PRIVATE_V4 = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.168.0.0', 16],
	['198.18.0.0', 15],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
];

const v4ToInt = address =>
	address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);

const inRange = (address, [base, bits]) => {
	const block = 2 ** (32 - bits);
	return Math.floor(v4ToInt(address) / block) === Math.floor(v4ToInt(base) / block);
};

/** Whether an IP address is one a public web page cannot live at. */
export const isPrivateAddress = address => {
	const version = isIP(address);
	if (version === 4) return PRIVATE_V4.some(range => inRange(address, range));
	if (version === 6) {
		const lower = address.toLowerCase();
		const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped) return isPrivateAddress(mapped[1]);
		return (
			lower === '::' ||
			lower === '::1' ||
			/^f[cd]/.test(lower) || // unique local
			/^fe[89ab]/.test(lower) || // link local
			/^ff/.test(lower) // multicast
		);
	}
	return true;
};

/**
 * The URL if it may be fetched, otherwise null: https, no credentials, the
 * default port, a host name that is not a bare IP and that resolves only to
 * public addresses.
 */
export const checkUrl = async (value, resolve = lookup) => {
	let url;
	try {
		url = new URL(String(value));
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.username || url.password) return null;
	if (url.port && url.port !== '443') return null;
	if (String(value).length > 2048) return null;
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (isIP(host) || !host.includes('.') || /\.(?:local|internal|localhost)$/i.test(host)) {
		return null;
	}
	let addresses;
	try {
		addresses = await resolve(host, { all: true, verbatim: true });
	} catch {
		return null;
	}
	if (!addresses?.length) return null;
	if (addresses.some(entry => isPrivateAddress(entry.address))) return null;
	url.hash = '';
	return url;
};

/** The body as text, read only up to maxBytes, decoded with the page's charset. */
const readCapped = async (response, maxBytes) => {
	const reader = response.body?.getReader?.();
	if (!reader) return '';
	const chunks = [];
	let size = 0;
	while (size < maxBytes) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
	}
	reader.cancel().catch(() => {});
	const bytes = new Uint8Array(Math.min(size, maxBytes));
	let offset = 0;
	for (const chunk of chunks) {
		const room = bytes.length - offset;
		if (room <= 0) break;
		bytes.set(chunk.subarray(0, room), offset);
		offset += Math.min(chunk.byteLength, room);
	}
	const charset =
		String(response.headers.get('content-type') || '').match(/charset=([\w-]+)/i)?.[1] ||
		'utf-8';
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder('utf-8').decode(bytes);
	}
};

const metaContent = (html, property) => {
	const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const tag = html.match(
		new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*>`, 'i'),
	)?.[0];
	return tag?.match(/content=["']([^"']*)["']/i)?.[1] || '';
};

/**
 * The readable text of a page: its paragraphs and headings, taken from the
 * <article> (or <main>) when there is one, with menus, scripts and footers
 * dropped. Returns '' when the page holds no real prose.
 */
export const extractArticle = (html, maxCharacters = CONFIG.article.maxCharacters) => {
	let source = String(html || '')
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(
			/<(script|style|noscript|svg|nav|header|footer|aside|form|button|template|iframe)\b[\s\S]*?<\/\1>/gi,
			' ',
		);
	const pick = tag => {
		const matches = [...source.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi'))];
		return matches.sort((a, b) => b[1].length - a[1].length)[0]?.[1];
	};
	source = pick('article') || pick('main') || source;
	const blocks = [...source.matchAll(/<(p|h[1-3]|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
		.map(match => cleanText(match[2]).replace(/\s+/g, ' ').trim())
		// Short fragments are bylines, buttons and captions, not the article.
		.filter(text => text.length >= 40);
	const text = blocks.join('\n');
	if (text.length < 200) return '';
	if (text.length <= maxCharacters) return text;
	// Cut at a sentence end so the model never reads half a claim.
	const cut = text.slice(0, maxCharacters);
	const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'));
	return end > maxCharacters / 2 ? cut.slice(0, end + 1) : cut;
};

/** The article a LinkedIn short link leads to, read from its interstitial page. */
const linkedInTarget = (url, html) => {
	if (url.hostname !== 'lnkd.in') return null;
	const links = [...String(html).matchAll(/href=["'](https:\/\/[^"'\s<>]+)["']/gi)]
		.map(match => match[1].replace(/&amp;/g, '&'))
		.filter(link => {
			try {
				return !/(?:^|\.)(?:linkedin\.com|licdn\.com|lnkd\.in)$/i.test(new URL(link).hostname);
			} catch {
				return false;
			}
		});
	return links[0] || null;
};

/**
 * Fetches and extracts one article. Never throws: null means "use the card".
 * `fetchImpl` and `resolve` are only replaced in tests.
 */
export const readArticle = async (
	address,
	{ fetchImpl = fetch, resolve = lookup, signal } = {},
) => {
	const { timeoutMs, maxBytes, maxRedirects } = CONFIG.article;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const stop = () => controller.abort();
	signal?.addEventListener?.('abort', stop, { once: true });
	const combined = controller.signal;
	try {
		let url = await checkUrl(address, resolve);
		for (let hop = 0; url && hop <= maxRedirects; hop += 1) {
			const response = await fetchImpl(url.href, {
				redirect: 'manual',
				signal: combined,
				headers: {
					Accept: 'text/html,application/xhtml+xml',
					'Accept-Language': 'fr,en;q=0.8',
					'User-Agent': 'Mozilla/5.0 (compatible; CalmBridge/1.0)',
				},
			});
			if (response.status >= 300 && response.status < 400) {
				const next = response.headers.get('location');
				response.body?.cancel?.().catch(() => {});
				url = next ? await checkUrl(new URL(next, url).href, resolve) : null;
				continue;
			}
			if (!response.ok) return null;
			const type = String(response.headers.get('content-type') || '');
			if (!/text\/html|application\/xhtml/i.test(type)) return null;
			const html = await readCapped(response, maxBytes);
			// lnkd.in answers with a "you are leaving LinkedIn" page instead of a
			// redirect, so its one outside link is followed as one.
			if (url.hostname === 'lnkd.in') {
				const onward = hop < maxRedirects && linkedInTarget(url, html);
				url = onward ? await checkUrl(onward, resolve) : null;
				continue;
			}
			const text = extractArticle(html);
			if (!text) return null;
			const site = cleanText(metaContent(html, 'og:site_name')).slice(0, 60).trim();
			return { text, ...(site ? { site } : {}) };
		}
		return null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener?.('abort', stop);
	}
};

/**
 * Articles linked from the posts the bot is asked about (the original post and
 * the pressed one), read in parallel. Keyed by the card URL.
 */
export const readLinkedArticles = async (posts, options) => {
	const urls = [
		...new Set(
			posts
				.map(post => post?.card?.url)
				.filter(url => typeof url === 'string' && url),
		),
	].slice(0, CONFIG.article.maxArticles);
	const found = await Promise.all(urls.map(url => readArticle(url, options)));
	const articles = new Map();
	urls.forEach((url, index) => {
		if (found[index]) articles.set(url, found[index]);
	});
	return articles;
};

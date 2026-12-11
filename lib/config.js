// Every value the bridge needs comes from the environment, so no key, token or
// instance host is written down in this repository.

/**
 * Instances the bridge will talk to, with the bot token it posts as.
 *
 * CALM_INSTANCES is a comma separated list of ids, and each id has its own
 * host and bot token:
 *
 *   CALM_INSTANCES=pouet
 *   CALM_POUET_HOST=pouetfrance.social
 *   CALM_POUET_BOT_TOKEN=...
 *
 * Adding a second instance (ouest, humanite) is two more variables, no code.
 */
const instanceEnvKey = id => id.toUpperCase().replace(/[^A-Z0-9]/g, '_');

const normalizeHost = value =>
	String(value || '')
		.trim()
		.replace(/^https?:\/\//i, '')
		.replace(/\/+$/, '')
		.toLowerCase();

/**
 * What the bot calls itself in its prompt. Pouet keeps the name its approved
 * replies were written with; another app sets CALM_<ID>_BOT_NAME or gets a
 * neutral name, never Pouet's.
 */
const DEFAULT_BOT_NAMES = { pouet: 'PouetFrance IA' };

const readInstances = () => {
	const ids = String(process.env.CALM_INSTANCES || '')
		.split(',')
		.map(id => id.trim().toLowerCase())
		.filter(Boolean);
	const instances = new Map();
	for (const id of ids) {
		const key = instanceEnvKey(id);
		const host = normalizeHost(process.env[`CALM_${key}_HOST`]);
		const botToken = String(process.env[`CALM_${key}_BOT_TOKEN`] || '').trim();
		// The name the bot gives itself in its prompt, and the sites it may cite
		// (CALM_<ID>_FACTCHECK_DOMAINS). Both are optional: an instance that sets
		// neither uses the generic name and the built-in list.
		const botName = String(process.env[`CALM_${key}_BOT_NAME`] || '').trim();
		const factCheckDomains = String(
			process.env[`CALM_${key}_FACTCHECK_DOMAINS`] || '',
		).trim();
		// An instance without both values stays unusable rather than half working.
		if (host && botToken) {
			instances.set(id, {
				id,
				host,
				botToken,
				botName: botName || DEFAULT_BOT_NAMES[id] || 'Calm Bot',
				factCheckDomains: factCheckDomains || undefined,
			});
		}
	}
	return instances;
};

/**
 * The allowlist is the bridge's main protection: the app sends an instance id,
 * never a host, so a caller can never make the bridge call an arbitrary server.
 */
export const getInstance = id => {
	const instances = readInstances();
	return instances.get(String(id || '').trim().toLowerCase()) || null;
};

export const getInstanceIds = () => [...readInstances().keys()];

export const CONFIG = {
	// How long one thread stays locked while the bot is working. A crashed run
	// releases the lotus by itself instead of spinning forever.
	lockTtlSeconds: 180,
	// How long a calmed thread is remembered, so the lotus stays red. The bot may
	// still be asked again once the conversation has moved on; what prevents a
	// second reply is the last post being the bot's, not this key.
	doneTtlSeconds: 60 * 60 * 24 * 30,
	// How long the bot's own account id is remembered, so recognising its replies
	// costs one Mastodon call rather than one per press.
	botIdentityTtlSeconds: 60 * 60 * 24,
	// Status ids one state request may ask about (about two feed pages).
	maxStateIds: 60,
	// Posts of one thread remembered for the lotus. A longer thread only leaves
	// its later replies plain; the root still holds the lock.
	maxThreadIds: 200,
	// How long a token Mastodon accepted is trusted for state reads.
	sessionTtlSeconds: 300,
	// Replies sent to the model. The app used the same bound.
	maxReplies: 50,
	// Pictures shown to the model, from the original post and the pressed one.
	// The app's summary used the same bound.
	maxImages: 4,
	// Characters of conversation JSON sent to the model, not counting the text
	// of linked articles (see `article`).
	maxConversationCharacters: 16000,
	// The reply itself, before the mention and any source line: the client asked
	// for "moins de 300 signes" (ticket #29).
	maxReplyCharacters: 300,
	// Articles linked from the original and the pressed post are read so the
	// bot can say what each side gets right (lib/article.js). A slow or large
	// page is given up on and the bot answers from the link's preview card.
	article: {
		maxArticles: 2,
		timeoutMs: 6000,
		maxBytes: 2_000_000,
		maxRedirects: 3,
		maxCharacters: 6000,
	},
	mistral: {
		endpoint: 'https://api.mistral.ai/v1/chat/completions',
		model: process.env.MISTRAL_MODEL?.trim() || 'mistral-small-latest',
		temperature: 0.1,
		maxTokens: 250,
		timeoutMs: 30000,
		// A refused draft is retried once only if the first answer came back
		// within this time, so two calls still fit inside `respondWithinMs`.
		retryWithinMs: 15000,
		// A 429 is waited out once before the press fails: Retry-After when
		// Mistral sends one, otherwise rateLimitWaitMs, never more than
		// maxRateLimitWaitMs. The free tier allows 2 requests a minute per model
		// (x-ratelimit-limit-req-minute), so a shorter wait lands in the same
		// minute and is refused again. A slow press answers "loading" meanwhile
		// (see respondWithinMs), so the person who pressed does not wait on it.
		rateLimitWaitMs: 30000,
		maxRateLimitWaitMs: 40000,
	},
	// The optional fact-check step (lib/factcheck.js). Its total time is capped
	// so a slow search can never hold up the reply for long.
	factCheck: {
		// Mistral counts its rate limit per model, so the two small fact-check
		// calls use other models than the reply. A press then costs the reply
		// model one call whatever the mode, and the reply keeps its model.
		claimModel: process.env.FACTCHECK_CLAIM_MODEL?.trim() || 'ministral-8b-latest',
		lineModel: process.env.FACTCHECK_LINE_MODEL?.trim() || 'ministral-3b-latest',
		// A sentence in another language than the French snippet is a
		// translation too; the smallest model reversed its meaning in a dry run.
		// This shares the claim model's limit, so a second such press in the same
		// minute goes out without a source rather than failing.
		translatedLineModel:
			process.env.FACTCHECK_TRANSLATED_LINE_MODEL?.trim() || 'ministral-8b-latest',
		searchEndpoint: 'https://google.serper.dev/search',
		timeoutMs: 10000,
		maxSources: 2,
		// Articles about the thread's subject given to the reply (gatherSources).
		maxTopicSources: 3,
		// An article from more than this many calendar years ago is not cited:
		// it reads as news about the thread when it is not.
		maxSourceAgeYears: Number(process.env.FACTCHECK_MAX_SOURCE_AGE_YEARS) || 2,
		maxSnippetCharacters: 300,
		maxQueryCharacters: 120,
		// The sentence about a source: never longer than this, never shorter than
		// minLineCharacters (with less room the reply goes out without a source),
		// and never repeating more than maxCopiedWords words of the snippet in a
		// row. A fact is often stated in the same few words ("de la maternelle au
		// collège depuis 2018" is seven), so a short shared phrase is allowed; a
		// copied passage is not.
		maxLineCharacters: 200,
		minLineCharacters: 80,
		maxCopiedWords: 10,
		// The source sentence follows the reply within a second; a 429 there is
		// waited out once, at most twice this long.
		lineRateLimitWaitMs: 2000,
		// Results kept for review: Vercel's own logs on this plan last an hour.
		logEntries: 200,
		logTtlSeconds: 60 * 60 * 24 * 14,
	},
	// Mastodon's own limit is 500; the mention needs room inside it.
	maxStatusCharacters: 500,
	// How long a press waits for the bot before answering. The app gives up
	// after 60 seconds, so a run that is still going at this point answers
	// "loading" and finishes in the background; the app then follows the thread
	// until it turns red. Most runs end well before this and answer "done", with
	// any error shown to the person who pressed, as before.
	respondWithinMs: 50000,
	httpTimeoutMs: 15000,
};

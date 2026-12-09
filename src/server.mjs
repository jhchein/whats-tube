import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from './store.mjs';
import { createSources, MAX_DISCOVERY_PAGES } from './sources.mjs';

// Enough eligible titles that repeated "Andere drei" clicks and daily rotation still have variety.
const POOL_TARGET = 20;
import { AppError, requireInput } from './errors.mjs';
import { MOODS, NO_FILTERS, eligibleTitles, rankTitles, chooseThree, modelCandidates, describeSuggestion, favouriteSeeds, watchlist } from './recommender.mjs';
import { POT_MOODS, POT_NOGOS, POT_TIME_PRESETS, evaluatePotLocal, applyPotTuning } from './pot.mjs';
import { PROVIDERS, GENRES, FILTER_GENRES, CONTENT_FLAGS, FILTER_LANGUAGES, expandProviders } from './seed.mjs';
import { decisionConfigured } from './decision-auth.mjs';
import { SERIES_STATES, berlinDay } from './viewing.mjs';
import { parseAllowedHosts, hostMatcher, originAllowed } from './access.mjs';
import { startBackups } from './backup.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AZURE_FOUNDRY_HOSTS = ['.services.ai.azure.com', '.cognitiveservices.azure.com', '.openai.azure.com'];

function readSecret(env, name) {
  const direct = String(env[name] || '').trim();
  if (direct) return direct;
  const file = String(env[`${name}_FILE`] || '').trim();
  if (!file) return '';
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error(`${name}_FILE konnte nicht gelesen werden.`);
  }
}

export function readConfig(env = process.env) {
  const config = {
    tmdbToken: readSecret(env, 'TMDB_READ_TOKEN'),
    omdbKey: readSecret(env, 'OMDB_API_KEY'),
    decisionEndpoint: String(env.DECISION_ENDPOINT || '').trim(),
    decisionDeployment: String(env.DECISION_DEPLOYMENT || '').trim(),
    decisionKey: readSecret(env, 'DECISION_API_KEY'),
    decisionAuth: String(env.DECISION_AUTH || 'api-key').trim() || 'api-key',
    decisionAzureTenant: String(env.DECISION_AZURE_TENANT || '').trim().toLowerCase(),
    decisionAzureSubscription: String(env.DECISION_AZURE_SUBSCRIPTION || '').trim().toLowerCase(),
    allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS)
  };
  if (!['api-key', 'azure-cli'].includes(config.decisionAuth)) throw new Error('DECISION_AUTH muss api-key oder azure-cli sein.');
  if (config.decisionAzureTenant && !UUID.test(config.decisionAzureTenant)) {
    throw new Error('DECISION_AZURE_TENANT muss eine gueltige UUID sein.');
  }
  if (config.decisionAzureSubscription && !UUID.test(config.decisionAzureSubscription)) {
    throw new Error('DECISION_AZURE_SUBSCRIPTION muss eine gueltige UUID sein.');
  }
  if (config.decisionEndpoint) {
    let url;
    try { url = new URL(config.decisionEndpoint); } catch { throw new Error('DECISION_ENDPOINT muss eine gueltige HTTPS-URL sein.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith('/providers/microsoft/v1/systemone')) {
      throw new Error('DECISION_ENDPOINT muss eine HTTPS-URL mit dem Pfad /providers/microsoft/v1/systemone sein.');
    }
    if (config.decisionAuth === 'azure-cli' && !AZURE_FOUNDRY_HOSTS.some(suffix => url.hostname.toLowerCase().endsWith(suffix))) {
      throw new Error('DECISION_ENDPOINT muss fuer azure-cli auf einen Azure-AI-Host (*.services.ai.azure.com, *.cognitiveservices.azure.com oder *.openai.azure.com) zeigen.');
    }
  }
  return config;
}

async function body(req) {
  requireInput(req.headers['content-type']?.split(';')[0] === 'application/json', 'Bitte JSON als application/json senden.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) throw new AppError(413, 'Die Anfrage ist zu gross.');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError(400, 'Ungueltiges JSON.'); }
  requireInput(data !== null && typeof data === 'object' && !Array.isArray(data), 'Bitte ein JSON-Objekt senden.');
  return data;
}

export function createApp({ filename = join(root, 'data', 'whats-tube.sqlite'), config = readConfig(), fetcher = fetch, now = Date.now } = {}) {
  const store = openStore(filename);
  const sources = createSources(config, fetcher, undefined, { now });
  const integrations = {
    tmdb: Boolean(config.tmdbToken), omdb: Boolean(config.omdbKey),
    decision: decisionConfigured(config),
    decisionAuth: config.decisionAuth || 'api-key',
    decisionPartial: Boolean(config.decisionEndpoint || config.decisionDeployment || config.decisionKey || config.decisionAuth === 'azure-cli') &&
      !decisionConfigured(config)
  };
  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  const validateProviders = providers => {
    requireInput(Array.isArray(providers) && providers.every(id => PROVIDERS.some(provider => provider.id === id)), 'Ungueltige Streamingdienste.');
    return [...new Set(providers)];
  };
  const optionsFrom = data => {
    requireInput(Array.isArray(data.profileIds) && data.profileIds.length > 0 &&
      data.profileIds.every(id => typeof id === 'string') && new Set(data.profileIds).size === data.profileIds.length,
    'Bitte mindestens ein Profil auswaehlen, ohne Duplikate.');
    data.profileIds.forEach(id => store.profile(id));
    requireInput(Object.hasOwn(MOODS, data.mood), 'Ungueltige Tagesform.');
    requireInput(['any', 'movie', 'tv'].includes(data.kind), 'Ungueltiger Inhaltstyp.');
    requireInput(Number.isInteger(data.maxRuntime) && data.maxRuntime >= 0 && data.maxRuntime <= 600, 'Ungueltige Zeitgrenze.');
    requireInput(data.minYear === undefined || data.minYear === 0 || (Number.isInteger(data.minYear) && data.minYear >= 1900 && data.minYear <= 2100),
      'Ungueltiges Mindestjahr.');
    requireInput(typeof data.useModel === 'boolean', 'Bitte den Empfehlungsmodus angeben.');
    const keyList = (value, allowed, message) => {
      requireInput(value === undefined || (Array.isArray(value) && new Set(value).size === value.length &&
        value.every(key => allowed.includes(key))), message);
      return value || [];
    };
    const mustGenres = keyList(data.mustGenres, Object.keys(FILTER_GENRES), 'Ungueltige Genre-Auswahl.');
    const avoidGenres = keyList(data.avoidGenres, Object.keys(FILTER_GENRES), 'Ungueltige Genre-Auswahl.');
    requireInput(!mustGenres.some(genre => avoidGenres.includes(genre)), 'Ein Genre kann nicht zugleich verlangt und ausgeschlossen werden.');
    const avoidContent = keyList(data.avoidContent, Object.keys(CONTENT_FLAGS), 'Ungueltige Inhaltshinweise.');
    requireInput(data.minRating === undefined || (typeof data.minRating === 'number' && data.minRating >= 0 && data.minRating <= 10), 'Ungueltige Mindestbewertung.');
    requireInput(data.language === undefined || Object.hasOwn(FILTER_LANGUAGES, data.language), 'Ungueltige Sprache.');
    requireInput(data.maxCertification === undefined || [0, 6, 12, 16].includes(data.maxCertification), 'Ungueltige Altersfreigabe.');
    requireInput([data.endedOnly, data.showSeen].every(value => value === undefined || typeof value === 'boolean'), 'Ungueltiger Filter.');
    requireInput(data.excludeIds === undefined || (Array.isArray(data.excludeIds) && data.excludeIds.length <= 1000 &&
      data.excludeIds.every(id => typeof id === 'string' && id.length <= 100)), 'Ungueltige Ausschlussliste.');
    const operation = data.operation === undefined ? 'new' : data.operation;
    requireInput(['new', 'reconcile', 'refill'].includes(operation), 'Ungueltige Vorschlagsoperation.');
    const visible = data.visibleTitles === undefined ? [] : data.visibleTitles;
    requireInput(Array.isArray(visible) && visible.length <= 3 &&
      visible.every(item => item && typeof item.id === 'string' && item.id.length <= 100 &&
        (item.pinned === undefined || typeof item.pinned === 'boolean') &&
        (item.recommendationType === undefined || ['new', 'continue', 'rediscovery', 'caught_up', 'new_episodes'].includes(item.recommendationType)) &&
        (item.reasonCode === undefined || (typeof item.reasonCode === 'string' && item.reasonCode.length <= 40))) &&
      new Set(visible.map(item => item.id)).size === visible.length, 'Ungueltige sichtbare Auswahl.');
    visible.forEach(item => store.title(item.id));
    requireInput(data.pinId === undefined || (operation === 'new' && typeof data.pinId === 'string' && data.pinId.length <= 100),
      'Ungueltiger Merklisten-Titel.');
    if (data.pinId !== undefined) store.title(data.pinId);
    if (operation === 'refill') requireInput(Number.isInteger(data.count) && data.count >= 1 && data.count <= 3 - visible.length,
      'Nachfuellen ist nur fuer freie Kartenplaetze erlaubt.');
    return {
      profileIds: data.profileIds, mood: data.mood, kind: data.kind, maxRuntime: data.maxRuntime, minYear: data.minYear || 0,
      mustGenres, avoidGenres, avoidContent, minRating: data.minRating || 0, language: data.language || 'any',
      maxCertification: data.maxCertification || 0, endedOnly: data.endedOnly === true, showSeen: data.showSeen === true,
      providers: expandProviders(store.settings().providers), useModel: data.useModel, excludeIds: data.excludeIds || [],
      operation, visible, count: operation === 'refill' ? data.count : 3, pinId: data.pinId
    };
  };
  let busy = false;
  // OMDb ratings are optional. A rejected key or an exhausted quota must not block suggestions or saving a title,
  // and after a failure the app waits before it asks again, so a bad key does not burn the daily quota.
  const OMDB_PAUSE = 15 * 60000;
  let omdbPausedUntil = 0;
  const omdbPaused = () => integrations.omdb && now() < omdbPausedUntil;
  const withRatings = async (title, metrics) => {
    if (!integrations.omdb || omdbPaused()) return title;
    try {
      return await sources.enrichRatings(title, metrics);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      omdbPausedUntil = now() + OMDB_PAUSE;
      return title;
    }
  };
  const warnings = () => omdbPaused()
    ? ['OMDb meldet ein Problem mit dem Zugang (Schluessel oder Kontingent). Die Vorschlaege kommen ohne IMDb- und Rotten-Tomatoes-Werte. Neuer Versuch spaetestens in 15 Minuten.']
    : [];
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://image.tmdb.org; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const port = server.address()?.port;
      const hostAllowed = hostMatcher(port, config.allowedHosts);
      if (!hostAllowed(req.headers.host)) throw new AppError(403, 'Zugriff nur ueber erlaubte Adressen moeglich.');
      if (!originAllowed(req.headers.origin, hostAllowed) || req.headers['sec-fetch-site'] === 'cross-site') {
        throw new AppError(403, 'Seitenuebergreifende Anfragen sind nicht erlaubt.');
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      const route = url.pathname;
      if (req.method === 'GET' && route === '/healthz') return json(res, 200, { ok: true });
      if (req.method === 'GET' && route === '/api/state') {
        return json(res, 200, {
          profiles: store.profiles(), catalog: store.catalog(), reviews: store.reviews(),
          settings: store.settings(), providers: PROVIDERS, moods: MOODS, integrations,
          filters: {
            genres: FILTER_GENRES, content: Object.fromEntries(Object.entries(CONTENT_FLAGS).map(([key, flag]) => [key, flag.label]))
          },
          viewing: store.viewing(), feedback: store.feedback(), seriesStates: SERIES_STATES,
          recommendationRound: store.recommendationRound(), today: berlinDay(now()), reservations: store.reservations(),
          watchlist: watchlist(store.catalog(), store.reviews(), store.viewing(), store.feedback(), now()),
          pot: store.pot(), potMoods: POT_MOODS, potNogos: POT_NOGOS, potTimePresets: POT_TIME_PRESETS
        });
      }
      if (req.method === 'POST' && route === '/api/profiles') {
        return json(res, 201, store.saveProfile(await body(req)));
      }
      if (req.method === 'PUT' && route.startsWith('/api/profiles/')) {
        const id = decodeURIComponent(route.slice('/api/profiles/'.length));
        store.profile(id);
        return json(res, 200, store.saveProfile(await body(req), id));
      }
      if (req.method === 'PUT' && route === '/api/settings') {
        const data = await body(req);
        const current = store.settings();
        requireInput(data.providers !== undefined || data.useModel !== undefined, 'Keine gueltigen Einstellungen angegeben.');
        const next = { ...current };
        if (data.providers !== undefined) next.providers = validateProviders(data.providers);
        if (data.useModel !== undefined) {
          requireInput(typeof data.useModel === 'boolean', 'Ungueltige Modell-Einstellung.');
          next.useModel = data.useModel;
        }
        return json(res, 200, store.saveSettings(next));
      }
      if (req.method === 'GET' && route === '/api/pot/suggest') {
        const query = url.searchParams.get('q')?.trim() || '';
        requireInput(query.length >= 2 && query.length <= 100, 'Bitte 2 bis 100 Suchzeichen eingeben.');
        const lower = query.toLowerCase();
        const local = store.catalog()
          .filter(title => title.title.toLowerCase().includes(lower))
          .slice(0, 6)
          .map(title => ({
            id: title.id, tmdbId: title.tmdbId ?? null, kind: title.kind, title: title.title,
            year: title.year ?? null, runtime: title.runtime ?? null, poster: title.poster ?? null
          }));
        const remote = config.tmdbToken ? await sources.suggest(query) : [];
        const merged = new Map();
        for (const item of [...local, ...remote]) {
          if (!merged.has(item.id)) merged.set(item.id, item);
        }
        return json(res, 200, { titles: [...merged.values()].slice(0, 6), live: integrations.tmdb });
      }
      if (req.method === 'POST' && route === '/api/pot/items') {
        const data = await body(req);
        let titleId = null;
        if (typeof data.titleId === 'string' && data.titleId.length > 0) {
          store.title(data.titleId);
          titleId = data.titleId;
        } else if (typeof data.sourceId === 'string') {
          const match = /^tmdb:(movie|tv):(\d+)$/.exec(data.sourceId);
          requireInput(match && Number.isSafeInteger(Number(match[2])), 'Ungueltige TMDB-ID.');
          const existing = store.catalog().find(item => item.id === data.sourceId);
          if (existing && existing.source === 'tmdb' && existing.detailVersion === 5) {
            titleId = existing.id;
          } else {
            const saved = store.saveTitle(await withRatings(await sources.detail(match[1], Number(match[2]))));
            titleId = saved.id;
          }
        } else if (typeof data.title === 'string') {
          requireInput(data.title.trim().length > 0 && data.title.length <= 150, 'Bitte einen Titel mit maximal 150 Zeichen eingeben.');
          const kind = data.kind === undefined ? 'movie' : data.kind;
          requireInput(['movie', 'tv'].includes(kind), 'Ungueltiger Inhaltstyp.');
          const year = data.year === undefined ? null : data.year;
          const runtime = data.runtime === undefined ? null : data.runtime;
          requireInput(year === null || (Number.isInteger(year) && year >= 1880 && year <= 2200), 'Ungueltiges Erscheinungsjahr.');
          requireInput(runtime === null || (Number.isInteger(runtime) && runtime > 0 && runtime <= 1000), 'Ungueltige Dauer.');
          const overview = typeof data.overview === 'string' ? data.overview.slice(0, 3000).trim() : '';
          const allowedGenres = [...new Set(Object.values(GENRES))];
          const genres = Array.isArray(data.genres) ? data.genres : [];
          requireInput(genres.every(genre => allowedGenres.includes(genre)), 'Ungueltige Genres.');
          const saved = store.saveTitle({
            id: `local:${randomUUID()}`, title: data.title.trim(), kind, year, runtime, overview,
            genres: [...new Set(genres)], source: 'manual', ratings: {}, availability: null, poster: null, imdbId: null
          });
          titleId = saved.id;
        } else {
          requireInput(false, 'Bitte einen Titel fuer den Abend-Topf angeben.');
        }
        const pot = store.addPotItem({ titleId, boostProfileIds: data.boostProfileIds || [] }, now());
        return json(res, 201, { titleId, pot });
      }
      if (req.method === 'PATCH' && route.startsWith('/api/pot/items/')) {
        const titleId = decodeURIComponent(route.slice('/api/pot/items/'.length));
        const data = await body(req);
        return json(res, 200, { pot: store.updatePotItem(titleId, { boostProfileIds: data.boostProfileIds, status: data.status }, now()) });
      }
      if (req.method === 'DELETE' && route === '/api/pot/items') {
        const status = url.searchParams.get('status') || 'active';
        return json(res, 200, { pot: store.clearPot(status) });
      }
      if (req.method === 'DELETE' && route.startsWith('/api/pot/items/')) {
        const titleId = decodeURIComponent(route.slice('/api/pot/items/'.length));
        return json(res, 200, { pot: store.removePotItem(titleId) });
      }
      if (req.method === 'POST' && route === '/api/pot/evaluate') {
        const data = await body(req);
        requireInput(Array.isArray(data.profileIds) && data.profileIds.length > 0 &&
          data.profileIds.every(id => typeof id === 'string') && new Set(data.profileIds).size === data.profileIds.length,
        'Bitte mindestens ein Profil auswaehlen, ohne Duplikate.');
        data.profileIds.forEach(id => store.profile(id));
        const mood = data.mood === undefined ? 'any' : data.mood;
        requireInput(Object.hasOwn(POT_MOODS, mood), 'Ungueltige Stimmung.');
        const kind = data.kind === undefined ? 'any' : data.kind;
        requireInput(['any', 'movie', 'tv'].includes(kind), 'Ungueltiger Inhaltstyp.');
        const maxRuntime = data.maxRuntime === undefined ? 0 : data.maxRuntime;
        requireInput(Number.isInteger(maxRuntime) && maxRuntime >= 0 && maxRuntime <= 600, 'Ungueltige Zeitgrenze.');
        const nogos = data.nogos === undefined ? [] : data.nogos;
        requireInput(Array.isArray(nogos) && new Set(nogos).size === nogos.length &&
          nogos.every(key => Object.hasOwn(POT_NOGOS, key)), 'Ungueltige No-Go-Auswahl.');
        const note = data.note === undefined ? '' : data.note;
        requireInput(typeof note === 'string' && note.length <= 240, 'Zusatzwunsch darf maximal 240 Zeichen haben.');
        const useModel = data.useModel === undefined ? true : data.useModel;
        requireInput(typeof useModel === 'boolean', 'Ungueltiger Bewertungsmodus.');
        const pot = store.pot();
        requireInput(pot.active.length > 0, 'Der Abend-Topf ist leer. Wirf zuerst ein paar Titel hinein.');
        const started = performance.now();
        const metrics = { ratingsMs: 0, authMs: 0, modelMs: 0, totalMs: 0, modelRequests: 0, modelQuestions: 0 };
        if (integrations.omdb) {
          const ratingsStart = performance.now();
          for (const item of pot.active) {
            const title = store.title(item.titleId);
            const age = now() - Date.parse(title.ratingsCheckedAt);
            if (title.imdbId && (!Number.isFinite(age) || age < 0 || age >= 604800000)) {
              store.saveTitle(await withRatings(title, metrics));
            }
          }
          metrics.ratingsMs = performance.now() - ratingsStart;
        }
        const catalog = store.catalog();
        const reviews = store.reviews();
        const evalOptions = {
          profileIds: data.profileIds, mood, maxRuntime, kind, nogos, note: note.trim(),
          profiles: store.profiles(), viewing: store.viewing(), feedback: store.feedback(),
          reservations: store.reservations(), metrics
        };
        let evaluated = evaluatePotLocal(pot.active, catalog, reviews, evalOptions, now());
        let engine = 'local';
        let fallbackReason = null;
        if (integrations.decision && useModel && evaluated.some(item => item.hardBlocks.length === 0)) {
          try {
            evaluated = await sources.decisionPot(evaluated, catalog, reviews, evalOptions);
            engine = 'microsoft-decision-1';
          } catch (error) {
            if (!(error instanceof AppError)) throw error;
            fallbackReason = error.message;
          }
        }
        const tuning = { maxRuntime, kind, loadPreference: 'any', nogos, mood, hasNote: Boolean(note.trim()), excludedIds: [] };
        const result = applyPotTuning(evaluated, tuning, now());
        metrics.totalMs = performance.now() - started;
        return json(res, 200, {
          engine, fallbackReason, evaluated, result, tuning,
          timings: metrics, warnings: warnings()
        });
      }
      if (req.method === 'POST' && route === '/api/pot/pick') {
        const data = await body(req);
        const mood = data.mood === undefined ? 'any' : data.mood;
        requireInput(Object.hasOwn(POT_MOODS, mood), 'Ungueltige Stimmung.');
        const pot = store.pickFromPot({
          titleId: data.titleId, profileIds: data.profileIds, mood, leftoverNotes: data.leftoverNotes || {}
        }, now());
        return json(res, 200, { pot });
      }
      if (req.method === 'POST' && route === '/api/pot/pick/dismiss') {
        return json(res, 200, { pot: store.dismissPotPick() });
      }
      if (req.method === 'POST' && route === '/api/reviews') {
        store.saveReview(await body(req));
        return json(res, 200, { saved: true });
      }
      if (req.method === 'POST' && route === '/api/viewing') {
        store.saveViewing(await body(req), now());
        return json(res, 200, { saved: true });
      }
      if (req.method === 'POST' && route === '/api/viewing/latest') {
        const data = await body(req);
        requireInput(typeof data.profileId === 'string' && typeof data.titleId === 'string', 'Profil und Titel fehlen.');
        store.profile(data.profileId);
        const title = store.title(data.titleId);
        requireInput(title.kind === 'tv' && Number.isSafeInteger(title.tmdbId) && title.tmdbId > 0,
          'Diese Aktion braucht eine Serie mit TMDB-Zuordnung.');
        const episode = await sources.latestPublishedEpisode(title.tmdbId);
        store.saveLatest(data.profileId, data.titleId, episode, now());
        return json(res, 200, { saved: true, episode });
      }
      if (req.method === 'POST' && route === '/api/feedback') {
        store.react(await body(req), now());
        return json(res, 200, { saved: true });
      }
      if (req.method === 'DELETE' && route === '/api/reviews') {
        const data = await body(req);
        requireInput(typeof data.profileId === 'string' && typeof data.titleId === 'string', 'Profil und Titel fehlen.');
        store.deleteReview(data.profileId, data.titleId);
        return json(res, 200, { deleted: true });
      }
      if (req.method === 'GET' && route === '/api/search') {
        const query = url.searchParams.get('q')?.trim() || '';
        requireInput(query.length >= 2 && query.length <= 100, 'Bitte 2 bis 100 Suchzeichen eingeben.');
        const titles = config.tmdbToken
          ? await sources.search(query)
          : store.catalog().filter(title => title.title.toLowerCase().includes(query.toLowerCase()));
        return json(res, 200, { titles, live: integrations.tmdb });
      }
      if (req.method === 'POST' && route === '/api/catalog') {
        const data = await body(req);
        let title;
        if (typeof data.sourceId === 'string') {
          const match = /^tmdb:(movie|tv):(\d+)$/.exec(data.sourceId);
          requireInput(match && Number.isSafeInteger(Number(match[2])), 'Ungueltige TMDB-ID.');
          title = await withRatings(await sources.detail(match[1], Number(match[2])));
        } else {
          requireInput(typeof data.title === 'string' && data.title.trim().length > 0 && data.title.length <= 150, 'Bitte einen Titel mit maximal 150 Zeichen eingeben.');
          requireInput(['movie', 'tv'].includes(data.kind), 'Ungueltiger Inhaltstyp.');
          requireInput(data.year === null || (Number.isInteger(data.year) && data.year >= 1880 && data.year <= 2200), 'Ungueltiges Erscheinungsjahr.');
          requireInput(data.runtime === null || (Number.isInteger(data.runtime) && data.runtime > 0 && data.runtime <= 1000), 'Ungueltige Dauer.');
          requireInput(typeof data.overview === 'string' && data.overview.length <= 3000, 'Beschreibung darf maximal 3000 Zeichen haben.');
          const genres = [...new Set(Object.values(GENRES))];
          requireInput(Array.isArray(data.genres) && data.genres.every(genre => genres.includes(genre)), 'Ungueltige Genres.');
          title = {
            id: `local:${randomUUID()}`, title: data.title.trim(), kind: data.kind, year: data.year,
            runtime: data.runtime, overview: data.overview.trim(), genres: [...new Set(data.genres)],
            source: 'manual', ratings: {}, availability: null, poster: null, imdbId: null
          };
        }
        return json(res, 201, store.saveTitle(title));
      }
      if (req.method === 'POST' && route === '/api/recommendations') {
        const options = optionsFrom(await body(req));
        const started = performance.now();
        const metrics = {
          catalogMs: 0, ratingsMs: 0, authMs: 0, modelMs: 0, totalMs: 0,
          catalogRequests: 0, ratingRequests: 0, modelRequests: 0, modelQuestions: 0,
          discoveryCacheHits: 0, detailCacheHits: 0
        };
        options.metrics = metrics;
        options.viewing = store.viewing();
        options.feedback = store.feedback();
        options.reservations = store.reservations();
        options.round = store.recommendationRound() + (options.operation === 'new' ? 1 : 0);
        const reconcile = () => {
          const catalog = store.catalog();
          const reviews = store.reviews();
          const current = {
            ...options, operation: 'reconcile', excludeIds: [],
            preservedRediscoveryIds: options.visible.filter(item => item.recommendationType === 'rediscovery').map(item => item.id)
          };
          // A title picked from the Merkliste stays visible even when the tonight filters would not have chosen it.
          const unfiltered = { ...current, mood: 'any', kind: 'any', maxRuntime: 0, minYear: 0, providers: [], ...NO_FILTERS };
          return options.visible.flatMap(item => {
            const title = store.title(item.id);
            if (!eligibleTitles([title], reviews, item.pinned ? unfiltered : current, now()).length) return [];
            const updated = { ...title, ...describeSuggestion(title, catalog, reviews, current, now()) };
            if (item.reasonCode) {
              updated.reasonCode = item.reasonCode;
              updated.reason = Object.hasOwn(updated.reasonOptions, item.reasonCode)
                ? updated.reasonOptions[item.reasonCode]
                : 'Die Grundlage dieses Hinweises hat sich durch Feedback geaendert. Die Karte bleibt eine Option der bestehenden Auswahl.';
            }
            return [updated];
          });
        };
        if (options.operation === 'reconcile') return json(res, 200, { titles: reconcile(), round: options.round });
        if (options.pinId && !eligibleTitles([store.title(options.pinId)], store.reviews(), {
          ...options, operation: 'reconcile', mood: 'any', kind: 'any', maxRuntime: 0, minYear: 0, providers: [], ...NO_FILTERS, excludeIds: [],
          preservedRediscoveryIds: [options.pinId]
        }, now()).length) {
          throw new AppError(409, 'Dieser Titel laesst sich gerade nicht vorschlagen, zum Beispiel wegen "Nicht mehr", "Eher nicht", "Heute Abend nicht", einer Reservierung oder weil er schon gesehen ist.');
        }
        if (busy) throw new AppError(409, 'Eine Empfehlung wird bereits berechnet. Bitte kurz warten.');
        if (options.useModel && !integrations.decision) throw new AppError(409, 'Microsoft Decision ist noch nicht konfiguriert.');
        busy = true;
        try {
          if (options.operation === 'refill') {
            options.excludeIds = [...new Set([...options.excludeIds, ...options.visible.map(item => item.id)])];
          }
          const catalogStart = performance.now();
          if (integrations.tmdb) {
            // Read deeper TMDB pages only when the hard filters leave too few titles for this request.
            const needed = Math.max(options.count + 3, POOL_TARGET);
            options.seeds = favouriteSeeds(store.catalog(), store.reviews(), options, now());
            let previous = -1;
            for (let pages = 1; pages <= MAX_DISCOVERY_PAGES; pages += 1) {
              const found = await sources.discover({ ...options, pages }, store.catalog());
              for (const title of found) store.saveTitle(title);
              if (eligibleTitles(store.catalog(), store.reviews(), options, now()).length >= needed || found.length === previous) break;
              previous = found.length;
            }
            const tracked = store.catalog().filter(title => {
              const age = now() - Date.parse(title.metadataCheckedAt);
              const stale = !Number.isFinite(age) || age < 0 || age >= 86400000;
              return title.tmdbId && stale && (title.id === options.pinId || (title.kind === 'tv' &&
                options.viewing.some(item => options.profileIds.includes(item.profileId) && item.titleId === title.id &&
                  !item.blocked && item.state !== 'unknown')));
            });
            for (const title of tracked) store.saveTitle(await sources.detail(title.kind, title.tmdbId, metrics));
          }
          metrics.catalogMs = performance.now() - catalogStart;
          let catalog = store.catalog();
          const reviews = store.reviews();
          const candidates = eligibleTitles(catalog, reviews, options, now());
          let ranked = rankTitles(candidates, catalog, reviews, options, now());
          const ratingsStart = performance.now();
          if (integrations.omdb) {
            const enrich = [...new Set([...(options.pinId ? [options.pinId] : []), ...ranked.slice(0, options.useModel ? 12 : 6).map(title => title.id)])];
            for (const id of enrich) {
              const title = store.title(id);
              const age = now() - Date.parse(title.ratingsCheckedAt);
              if (!Number.isFinite(age) || age < 0 || age >= 604800000) store.saveTitle(await withRatings(title, metrics));
            }
            metrics.ratingsMs = performance.now() - ratingsStart;
            catalog = store.catalog();
            ranked = rankTitles(eligibleTitles(catalog, reviews, options, now()), catalog, reviews, options, now());
          }
          if (options.useModel && ranked.length) ranked = await sources.decision(modelCandidates(ranked), catalog, reviews, options);
          if (JSON.stringify(options.viewing) !== JSON.stringify(store.viewing()) ||
            JSON.stringify(options.feedback) !== JSON.stringify(store.feedback()) ||
            JSON.stringify(options.reservations) !== JSON.stringify(store.reservations()) ||
            JSON.stringify(reviews) !== JSON.stringify(store.reviews())) {
            throw new AppError(409, 'Serienstand oder Vorschlagsreaktionen wurden waehrend der Berechnung geaendert. Bitte die Auswahl neu berechnen.');
          }
          const regular = chooseThree(ranked.filter(title => title.id !== options.pinId), { reserveWatchlist: options.operation === 'new' && !options.pinId });
          const pinned = options.pinId
            ? { ...rankTitles([store.title(options.pinId)], store.catalog(), reviews, options, now())[0], pinned: true,
              lane: options.profileIds.length > 1 ? 'Von eurer Merkliste' : 'Von deiner Merkliste' }
            : null;
          const titles = (pinned ? [pinned, ...regular] : regular).slice(0, options.count);
          const validVisibleIds = options.operation === 'refill' ? new Set(reconcile().map(title => title.id)) : null;
          if (options.operation === 'new') store.recordRecommendations(titles, options.profileIds, now());
          metrics.totalMs = performance.now() - started;
          return json(res, 200, {
            titles, total: candidates.length, round: options.round, timings: metrics, engine: options.useModel ? 'microsoft-decision-1' : 'local',
            warnings: warnings(),
            invalidVisibleIds: validVisibleIds ? options.visible.filter(item => !validVisibleIds.has(item.id)).map(item => item.id) : [],
            message: candidates.length ? null : options.excludeIds.length
              ? 'Ihr habt alle aktuell passenden Titel gesehen. Von vorn beginnen oder Filter aendern.'
              : options.providers.length
              ? 'Keine passenden, aktuell bestaetigten Abo-Titel. Dienste oder Zeitfilter aendern. Ohne TMDB-Zugang gibt es keinen Live-Abo-Abgleich.'
              : 'Keine passenden Titel fuer diese Filter. Filter lockern oder Titel ergaenzen. Wiederentdeckungen werden nur in jeder fuenften Auswahl beruecksichtigt.'
          });
        } finally { busy = false; }
      }
      if (req.method === 'GET') {
        const files = {
          '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
          '/styles.css': ['styles.css', 'text/css'], '/favicon.svg': ['favicon.svg', 'image/svg+xml']
        };
        const file = files[route];
        if (file) {
          const content = await readFile(join(root, 'public', file[0]));
          res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8`, 'Cache-Control': 'no-cache' });
          return res.end(content);
        }
      }
      throw new AppError(404, 'Nicht gefunden.');
    } catch (error) {
      const status = error instanceof AppError ? error.status : 500;
      if (status >= 500) console.error(`[whats-tube] Anfrage fehlgeschlagen: HTTP ${status}.`);
      json(res, status, { error: status === 500 ? 'Interner Fehler. Serverkonsole pruefen.' : error.message });
    }
  });
  return { server, store };
}

export function startFromEnvironment(env = process.env) {
  const port = Number(env.PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT muss zwischen 1 und 65535 liegen.');
  const host = env.HOST || '127.0.0.1';
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) throw new Error('HOST darf nur Adresszeichen enthalten, zum Beispiel 0.0.0.0.');
  const { server, store } = createApp({ filename: env.DATA_FILE || join(root, 'data', 'whats-tube.sqlite'), config: readConfig(env) });
  const stopBackups = env.BACKUP_DIR ? startBackups(store, env.BACKUP_DIR) : () => {};
  server.on('error', error => {
    console.error(`[whats-tube] Serverstart fehlgeschlagen: ${error.code || 'unbekannt'}.`);
    stopBackups();
    store.close();
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`whats-tube: http://${host}:${port}`));
  const stop = () => {
    stopBackups();
    server.close(() => { store.close(); process.exitCode = 0; });
    server.closeIdleConnections?.();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startFromEnvironment();

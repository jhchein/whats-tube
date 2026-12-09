import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, readConfig } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { eligibleTitles, rankTitles, groupScore, agePenalty, favouriteSeeds } from '../src/recommender.mjs';
import { createSources } from '../src/sources.mjs';

const emptyConfig = { tmdbToken: '', omdbKey: '', decisionEndpoint: '', decisionDeployment: '', decisionKey: '' };
const fakeDecisionConfig = {
  ...emptyConfig, decisionEndpoint: 'https://fixture.invalid/providers/microsoft/v1/systemone',
  decisionDeployment: 'test-deployment', decisionKey: 'fixture-only-not-a-real-key'
};

async function appFor(t, overrides = {}) {
  const app = createApp({ filename: ':memory:', config: emptyConfig, ...overrides });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
    app.store.close();
  });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const request = async (path, method = 'GET', data, headers = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method, headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    const body = await response.json();
    return { status: response.status, body, headers: response.headers };
  };
  return { ...app, origin, request };
}

function options(profiles, overrides = {}) {
  return {
    profileIds: profiles.map(profile => profile.id), mood: 'any', kind: 'any', maxRuntime: 0,
    providers: [], useModel: false, excludeIds: [], ...overrides
  };
}

function title(id, genres, extra = {}) {
  return { id, title: id, kind: 'movie', genres, overview: '', runtime: 90, ratings: {}, availability: null, ...extra };
}

test('decimal reviews validate, edit and delete without duplicating history', async t => {
  const { request, store } = await appFor(t);
  const profileId = store.profiles()[0].id;
  const titleId = store.catalog()[0].id;
  const review = { profileId, titleId, rating: 8.7, status: 'watched', note: 'Good pacing.' };
  assert.equal((await request('/api/reviews', 'POST', review)).status, 200);
  assert.equal(store.reviews()[0].rating, 8.7);
  for (const rating of [0.9, 10.1, 8.75, '8.7']) {
    assert.equal((await request('/api/reviews', 'POST', { ...review, rating })).status, 400);
  }
  assert.equal((await request('/api/reviews', 'POST', { ...review, rating: 1.0 })).status, 200);
  assert.equal(store.reviews().length, 1);
  assert.equal(store.reviews()[0].rating, 1);
  assert.equal((await request('/api/reviews', 'POST', { ...review, status: 'abandoned', rating: null })).status, 200);
  assert.equal(store.reviews()[0].rating, null);
  assert.equal((await request('/api/reviews', 'POST', { rating: 8 })).status, 400);
  assert.equal((await request('/api/reviews', 'POST', { ...review, note: 'x'.repeat(1001) })).status, 400);
  assert.equal((await request('/api/reviews', 'DELETE', { profileId, titleId })).status, 200);
  assert.equal(store.reviews().length, 0);
});

test('profiles can expand the viewer toggle, rename and reject duplicate names', async t => {
  const { request, store } = await appFor(t);
  const created = await request('/api/profiles', 'POST', { name: 'Gast' });
  assert.equal(created.status, 201);
  assert.equal((await request('/api/profiles', 'POST', { name: 'gast' })).status, 400);
  assert.equal((await request(`/api/profiles/${created.body.id}`, 'PUT', { name: 'Besuch' })).status, 200);
  const result = await request('/api/recommendations', 'POST', options(store.profiles()));
  assert.equal(result.status, 200);
  assert.equal(result.body.titles.length, 3);
  assert.equal(result.body.titles[0].viewerScores.length, 3);
  assert.equal((await request('/api/recommendations', 'POST', options([]))).status, 400);
});

test('seen titles are excluded for selected viewers, not for unrelated solo viewers', async t => {
  const { request, store } = await appFor(t);
  const profiles = store.profiles();
  const watched = store.catalog()[0];
  store.saveReview({ profileId: profiles[0].id, titleId: watched.id, rating: 9, status: 'watched', note: '' });
  const all = store.catalog();
  assert(!eligibleTitles(all, store.reviews(), options(profiles)).some(item => item.id === watched.id));
  assert(eligibleTitles(all, store.reviews(), options([profiles[1]])).some(item => item.id === watched.id));
  const result = await request('/api/recommendations', 'POST', options(profiles, { kind: 'tv', maxRuntime: 35 }));
  assert.equal(result.status, 200);
  assert(result.body.titles.length > 0);
  assert(result.body.titles.every(item => item.kind === 'tv' && item.runtime <= 35));
});

test('content feedback changes solo ordering while group ranking penalizes disagreement', () => {
  const catalog = [
    title('h-action', ['action']), title('h-comedy', ['comedy']), title('h-drama', ['drama']),
    title('new-action', ['action']), title('new-comedy', ['comedy']), title('new-drama', ['drama'])
  ];
  const profiles = [{ id: 'one' }, { id: 'two' }];
  const reviews = [
    { profileId: 'one', titleId: 'h-action', rating: 10 }, { profileId: 'two', titleId: 'h-action', rating: 1 },
    { profileId: 'one', titleId: 'h-comedy', rating: 1 }, { profileId: 'two', titleId: 'h-comedy', rating: 10 },
    { profileId: 'one', titleId: 'h-drama', rating: 7 }, { profileId: 'two', titleId: 'h-drama', rating: 7 }
  ];
  const candidates = catalog.slice(3);
  assert.equal(rankTitles(candidates, catalog, reviews, options([profiles[0]]))[0].id, 'new-action');
  assert.equal(rankTitles(candidates, catalog, reviews, options([profiles[1]]))[0].id, 'new-comedy');
  assert.equal(rankTitles(candidates, catalog, reviews, options(profiles))[0].id, 'new-drama');
  assert(groupScore([10, 2]) < groupScore([6, 6]));
  const relaxed = rankTitles(candidates, catalog, [], options(profiles, { mood: 'relaxed' }));
  assert.equal(relaxed[0].id, 'new-comedy');
});

test('provider and runtime filters require fresh DE subscription evidence and respect exact boundaries', () => {
  const now = Date.parse('2026-11-11T12:00:00Z');
  const availability = { region: 'DE', checkedAt: new Date(now - 1000).toISOString(), providers: [{ id: 8 }] };
  const catalog = [
    title('exact-runtime', [], { runtime: 90, availability }),
    title('too-long', [], { runtime: 91, availability }),
    title('unknown-runtime', [], { runtime: null, availability }),
    title('unknown-provider', []),
    title('stale', [], { availability: { ...availability, checkedAt: new Date(now - 86400000).toISOString() } }),
    title('wrong-region', [], { availability: { ...availability, region: 'US' } }),
    title('wrong-provider', [], { availability: { ...availability, providers: [{ id: 119 }] } })
  ];
  assert.deepEqual(eligibleTitles(catalog, [], options([{ id: 'one' }], { providers: [8], maxRuntime: 90 }), now).map(item => item.id), ['exact-runtime']);
});

test('Christmas edition admits only movies with a confirmed Christmas keyword', () => {
  const catalog = [
    title('christmas', ['comedy'], { christmas: true }),
    title('other-movie', ['comedy'], { christmas: false }),
    title('unknown', ['family']),
    title('holiday-series', ['family'], { kind: 'tv', christmas: true })
  ];
  assert.deepEqual(eligibleTitles(catalog, [], options([{ id: 'one' }], { mood: 'christmas' })).map(item => item.id), ['christmas']);
  assert.equal(eligibleTitles(catalog, [], options([{ id: 'one' }])).length, 4);
});

test('light mood boosts comedy and drama without requiring a match', () => {
  const catalog = [title('light-drama', ['comedy', 'drama']), title('other', ['crime'])];
  const input = options([{ id: 'one' }], { mood: 'light' });
  assert.equal(eligibleTitles(catalog, [], input).length, 2);
  const ranked = rankTitles(catalog, catalog, [], input);
  assert.equal(ranked[0].id, 'light-drama');
  assert(Math.abs(ranked[0].sortScore - ranked[1].sortScore - 0.9) < 0.001);
});

test('Christmas discovery requests and verifies the TMDB keyword', async () => {
  const calls = [];
  const fetcher = async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (parsed.pathname.includes('/discover/')) return Response.json({ results: [{ id: 501 }, { id: 502 }] });
    const id = Number(parsed.pathname.split('/').at(-1));
    return Response.json({
      title: `Film ${id}`, overview: 'A story', genres: [{ id: 35 }], runtime: 95,
      keywords: { keywords: id === 501 ? [{ id: 207317 }] : [] },
      'watch/providers': { results: { DE: { flatrate: [] } } }
    });
  };
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher);
  const input = options([{ id: 'one' }], { mood: 'christmas' });
  const found = await sources.discover(input);
  assert(calls.filter(call => call.pathname.includes('/discover/')).every(call =>
    call.pathname.endsWith('/movie') && call.searchParams.get('with_keywords') === '207317'));
  assert(calls.some(call => call.searchParams.get('append_to_response')?.includes('keywords')));
  assert.deepEqual(eligibleTitles(found, [], input).map(item => item.id), ['tmdb:movie:501']);
  const before = calls.length;
  assert.deepEqual(await sources.discover({ ...input, kind: 'tv' }), []);
  assert.equal(calls.length, before);
  const noKeywordCache = found.map(({ christmas, ...item }) => item);
  await sources.discover(input, noKeywordCache);
  assert.equal(calls.length, before + 2, 'cached titles without keywords are refreshed');
});

test('Christmas discovery fails explicitly when TMDB omits keyword details', async () => {
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url =>
    new URL(url).pathname.includes('/discover/')
      ? Response.json({ results: [{ id: 501 }] })
      : Response.json({ title: 'Film', overview: 'A story', genres: [], 'watch/providers': { results: {} } }));
  await assert.rejects(sources.discover(options([{ id: 'one' }], { mood: 'christmas' })), /Stichwoerter/);
});

test('hard filters keep out titles that miss or cannot confirm the wanted value', () => {
  const catalog = [
    title('gentle', ['comedy', 'family'], { ratings: { tmdb: 7.2 }, originalLanguage: 'de', certification: 6, contentFlags: [] }),
    title('violent', ['comedy', 'crime'], { ratings: { imdb: 8.1 }, originalLanguage: 'en', certification: 16, contentFlags: ['violence'] }),
    title('unknown', ['comedy'], { ratings: {}, originalLanguage: 'en' }),
    title('running', ['drama'], { kind: 'tv', status: 'Returning Series', ratings: { tmdb: 8 }, originalLanguage: 'en', certification: 12 }),
    title('ended', ['drama'], { kind: 'tv', status: 'Ended', ratings: { tmdb: 8 }, originalLanguage: 'en', certification: 12 })
  ];
  const ids = overrides => eligibleTitles(catalog, [], options([{ id: 'one' }], overrides)).map(item => item.id);
  assert.equal(ids({}).length, 5);
  assert.deepEqual(ids({ mustGenres: ['comedy'], avoidGenres: ['crime'] }), ['gentle', 'unknown']);
  assert.deepEqual(ids({ minRating: 7.5 }), ['violent', 'running', 'ended']);
  assert.deepEqual(ids({ language: 'de' }), ['gentle']);
  assert.deepEqual(ids({ language: 'de-en' }), ['gentle', 'violent', 'unknown', 'running', 'ended']);
  assert.deepEqual(ids({ maxCertification: 12 }), ['gentle', 'running', 'ended']);
  assert.deepEqual(ids({ avoidContent: ['violence'] }), ['gentle', 'unknown', 'running', 'ended'], 'unknown flags do not exclude');
  assert.deepEqual(ids({ endedOnly: true }), ['gentle', 'violent', 'unknown', 'ended'], 'movies are unaffected');
});

test('finished movies come back only when asked for, and then say so', () => {
  const seen = title('seen', ['comedy']);
  const reviews = [{ profileId: 'one', titleId: 'seen', rating: 8, status: 'watched', note: '' }];
  assert.equal(eligibleTitles([seen], reviews, options([{ id: 'one' }])).length, 0);
  assert.equal(eligibleTitles([seen], reviews, options([{ id: 'one' }], { showSeen: true })).length, 1);
});

test('filter fields are validated by the recommendation API', async t => {
  const { request, store } = await appFor(t);
  const profiles = store.profiles();
  const bad = [
    { mustGenres: ['nonsense'] }, { mustGenres: ['comedy', 'comedy'] }, { mustGenres: ['comedy'], avoidGenres: ['comedy'] },
    { avoidContent: ['feelings'] }, { minRating: 11 }, { minRating: '7' }, { language: 'fr' }, { maxCertification: 18 },
    { endedOnly: 'yes' }, { showSeen: 1 }
  ];
  for (const overrides of bad) {
    assert.equal((await request('/api/recommendations', 'POST', options(profiles, overrides))).status, 400, JSON.stringify(overrides));
  }
  const good = options(profiles, { mustGenres: ['comedy'], avoidGenres: ['horror'], avoidContent: ['violence'], minRating: 6.5,
    language: 'de-en', maxCertification: 12, endedOnly: true, showSeen: true });
  assert.equal((await request('/api/recommendations', 'POST', good)).status, 200);
  const state = await request('/api/state');
  assert.equal(state.body.filters.genres.horror, 'Horror');
  assert.equal(state.body.filters.content.violence, 'Gewalt');
});

test('discovery passes filters to TMDB and reads FSK, language and keyword flags from details', async () => {
  const calls = [];
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (parsed.pathname.includes('/discover/')) return Response.json({ results: [{ id: 9 }] });
    return Response.json({
      title: 'Gentle film', overview: 'A story', genres: [{ id: 35 }], runtime: 90, original_language: 'de',
      keywords: { keywords: [{ id: 312898 }, { id: 1 }] },
      release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] },
        { iso_3166_1: 'DE', release_dates: [{ certification: '' }, { certification: '6' }, { certification: '12' }] }] },
      'watch/providers': { results: { DE: { flatrate: [] } } }
    });
  });
  const input = options([{ id: 'one' }], {
    kind: 'any', mustGenres: ['comedy', 'family'], avoidGenres: ['horror'], avoidContent: ['violence'], minRating: 7,
    language: 'de', maxCertification: 12, endedOnly: true
  });
  const found = await sources.discover(input);
  const discover = calls.filter(call => call.pathname.includes('/discover/'));
  const movieCall = discover.find(call => call.pathname.endsWith('/movie'));
  assert.equal(movieCall.searchParams.get('with_genres'), '35,10751');
  assert.equal(movieCall.searchParams.get('without_genres'), '27');
  assert.equal(movieCall.searchParams.get('vote_average.gte'), '6.5');
  assert.equal(movieCall.searchParams.get('with_original_language'), 'de');
  assert.equal(movieCall.searchParams.get('certification_country'), 'DE');
  assert.equal(movieCall.searchParams.get('certification.lte'), '12');
  assert(movieCall.searchParams.get('without_keywords').split('|').includes('312898'));
  const tvCall = discover.find(call => call.pathname.endsWith('/tv'));
  assert.equal(tvCall.searchParams.get('with_status'), '3');
  assert.equal(tvCall.searchParams.get('with_genres'), null, 'family spans two TV genre ids, so it is only checked afterwards');
  assert.equal(tvCall.searchParams.has('certification.lte'), false);
  const movie = found.find(item => item.kind === 'movie');
  assert.deepEqual([movie.certification, movie.originalLanguage, movie.contentFlags], [12, 'de', ['violence']]);
  const before = calls.length;
  assert.deepEqual(await sources.discover({ ...input, kind: 'tv', mustGenres: ['action'] }), [], 'a genre TMDB lacks for TV skips TV');
  assert.equal(calls.length, before);
});

test('recommendation API supports 45 and 75 minute limits at exact boundaries', async t => {
  const { request, store } = await appFor(t);
  const profiles = store.profiles();
  for (const runtime of [45, 46, 75, 76]) store.saveTitle(title(`runtime-${runtime}`, [], { runtime }));
  for (const maxRuntime of [45, 75]) {
    const result = await request('/api/recommendations', 'POST', options(profiles, { maxRuntime, kind: 'movie' }));
    assert.equal(result.status, 200);
    assert(result.body.titles.some(item => item.id === `runtime-${maxRuntime}`));
    assert(result.body.titles.every(item => item.runtime <= maxRuntime));
  }
});

test('manual titles support real reviews and other-three exclusions', async t => {
  const { request, store } = await appFor(t);
  const created = await request('/api/catalog', 'POST', {
    title: 'A locally entered film', kind: 'movie', year: null, runtime: 89, overview: 'A quiet story.', genres: ['drama']
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.availability, null);
  const first = await request('/api/recommendations', 'POST', options(store.profiles()));
  const excluded = first.body.titles.map(item => item.id);
  const second = await request('/api/recommendations', 'POST', options(store.profiles(), { excludeIds: excluded }));
  assert.equal(second.status, 200);
  assert(second.body.titles.every(item => !excluded.includes(item.id)));
});

test('SQLite persists profiles, decimal history, provider settings and shared series across reopen', () => {
  const directory = mkdtempSync(join(tmpdir(), 'whats-tube-test-'));
  const filename = join(directory, 'test.sqlite');
  let store;
  try {
    store = openStore(filename);
    const profile = store.saveProfile({ name: 'Gast' });
    const title = store.catalog()[0];
    store.saveReview({ profileId: profile.id, titleId: title.id, rating: 9.1, status: 'watched', note: 'Keep this.' });
    store.saveSettings({ providers: [8, 119] });
    const shared = store.catalog().find(item => item.kind === 'tv');
    store.saveViewing({
      profileId: profile.id, titleId: shared.id, state: 'watching', season: null, episode: null, blocked: false,
      reservedProfileIds: store.profiles().slice(0, 2).map(item => item.id)
    });
    const reservations = store.reservations();
    store.saveTitle({ ...title, ratings: { imdb: 8.1 }, ratingsCheckedAt: '2026-11-11T12:00:00Z' });
    store.saveTitle({ ...title, ratings: { tmdb: 7.9 } });
    assert.equal(store.title(title.id).ratings.imdb, 8.1);
    store.close();
    store = openStore(filename);
    assert.equal(store.profiles().length, 3);
    assert.equal(store.reviews()[0].rating, 9.1);
    assert.deepEqual(store.settings().providers, [8, 119]);
    assert.equal(store.title(title.id).ratings.imdb, 8.1);
    assert.deepEqual(store.reservations(), reservations);
  } finally {
    store?.close();
    rmSync(directory, { recursive: true });
  }
});

test('TMDB uses DE flatrate discovery, excludes rental offers and keeps unknown TV duration unknown', async () => {
  const calls = [];
  const fetcher = async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (parsed.pathname.includes('/discover/')) return Response.json({ results: [{ id: 100 }] });
    return Response.json({
      name: 'Fixture show', title: 'Fixture movie', genres: [{ id: 18 }], runtime: 100, episode_run_time: [],
      vote_count: 100, vote_average: 7.5, first_air_date: '2024-01-01', external_ids: { imdb_id: 'tt1234567' },
      'watch/providers': { results: { DE: {
        flatrate: [{ provider_id: 8, provider_name: 'Netflix' }],
        rent: [{ provider_id: 119, provider_name: 'Prime Video' }], link: 'https://www.themoviedb.org/tv/100/watch'
      } } }
    });
  };
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher);
  const titles = await sources.discover(options([{ id: 'one' }], { kind: 'tv', providers: [8, 119] }));
  assert.equal(calls[0].searchParams.get('watch_region'), 'DE');
  assert.equal(calls[0].searchParams.get('with_watch_providers'), '8|119');
  assert.equal(calls[0].searchParams.get('with_watch_monetization_types'), 'flatrate');
  assert.equal(titles[0].runtime, null);
  assert.deepEqual(titles[0].availability.providers, [{ id: 8, name: 'Netflix' }]);
  assert.equal(titles[0].imdbId, 'tt1234567');
});

test('OMDb keeps IMDb and RT scales distinct and never fabricates absent ratings', async () => {
  const sources = createSources({ ...emptyConfig, omdbKey: 'fixture-only-key' }, async () => Response.json({
    Response: 'True', imdbRating: '8.4', Ratings: [{ Source: 'Rotten Tomatoes', Value: '91%' }]
  }));
  const enriched = await sources.enrichRatings({ ...title('fixture', []), imdbId: 'tt1234567' });
  assert.equal(enriched.ratings.imdb, 8.4);
  assert.equal(enriched.ratings.rottenTomatoes, 91);
  const missing = createSources({ ...emptyConfig, omdbKey: 'fixture-only-key' }, async () => Response.json({
    Response: 'True', imdbRating: 'N/A', Ratings: []
  }));
  const result = await missing.enrichRatings(enriched);
  assert.equal(result.ratings.imdb, null);
  assert.equal(result.ratings.rottenTomatoes, null);
});

test('catalog reuse keys discovery by provider set and kind, observes exact TTLs and never redates details', async () => {
  const start = Date.parse('2026-11-12T12:00:00Z');
  let now = start;
  const calls = [];
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    const parsed = new URL(url);
    calls.push(parsed.pathname);
    return Response.json(parsed.pathname.includes('/discover/')
      ? { results: [{ id: 501 }] }
      : { title: 'Fixture movie', name: 'Fixture series', overview: 'Known synopsis.', genres: [{ id: 18 }],
        'watch/providers': { results: { DE: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } } });
  }, undefined, { now: () => now });
  const input = options([{ id: 'one' }], { kind: 'movie', providers: [119, 8] });
  const counts = () => [calls.filter(path => path.includes('/discover/')).length, calls.filter(path => !path.includes('/discover/')).length];
  const original = await sources.discover(input);
  assert.deepEqual(counts(), [2, 1], 'a recent and a popular list, one shared detail');
  now += 3599999;
  const warm = await sources.discover({ ...input, providers: [8, 119] }, original);
  assert.deepEqual(counts(), [2, 1], 'provider order is not a cache miss');
  assert.equal(warm[0].metadataCheckedAt, original[0].metadataCheckedAt);
  assert.equal(warm[0].availability.checkedAt, original[0].availability.checkedAt);
  now += 1;
  await sources.discover(input, original);
  assert.deepEqual(counts(), [4, 1], 'discovery expires at exactly one hour; full details remain fresh');
  await sources.discover({ ...input, providers: [8] }, original);
  assert.deepEqual(counts(), [6, 1], 'another provider set has its own discovery lists');
  await sources.discover({ ...input, kind: 'tv' }, original);
  assert.deepEqual(counts(), [8, 2], 'a different media kind needs its own lists and details');
  now = start + 86400000;
  await sources.discover(input, original);
  assert.deepEqual(counts(), [10, 3], 'full details expire at exactly twenty-four hours');
});

test('search-only, stale or invalid availability cannot qualify for full-detail reuse and failures are retried', async () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  let failList = false;
  let failDetail = false;
  let requests = 0;
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    requests += 1;
    if (new URL(url).pathname.includes('/discover/')) {
      return failList ? new Response('unavailable', { status: 503 }) : Response.json({ results: [{ id: 501 }] });
    }
    return failDetail ? new Response('unavailable', { status: 503 }) : Response.json({
      title: 'Fixture', overview: 'Known synopsis.', genres: [], 'watch/providers': { results: {} }
    });
  }, undefined, { now: () => now });
  const input = options([{ id: 'one' }], { kind: 'movie' });
  const [full] = await sources.discover(input);
  for (const availability of [null, { ...full.availability, region: 'US' },
    { ...full.availability, checkedAt: new Date(now - 86400000).toISOString() },
    { ...full.availability, checkedAt: new Date(now + 1).toISOString() }]) {
    const before = requests;
    await sources.discover(input, [{ ...full, availability }]);
    assert.equal(requests - before, 1, 'a fresh discovery hit must still refetch incomplete full details');
  }
  failList = true;
  await assert.rejects(sources.discover({ ...input, providers: [8] }, [full]), error => error.status === 502);
  const beforeRetry = requests;
  failList = false;
  await sources.discover({ ...input, providers: [8] }, [full]);
  assert.equal(requests - beforeRetry, 2, 'a failed discovery is not cached: both lists are requested again');
  failDetail = true;
  await assert.rejects(sources.discover(input), error => error.status === 502);
  const beforeDetailRetry = requests;
  failDetail = false;
  await sources.discover(input);
  assert.equal(requests - beforeDetailRetry, 1, 'a failed detail is not cached');
});

test('search returns recognition metadata and explicit English fallback without writing history', async t => {
  const calls = [];
  const fetcher = async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (parsed.pathname === '/3/search/multi') return Response.json({ results: [
      { id: 100, media_type: 'tv' }, { id: 200, media_type: 'movie' },
      { id: 300, media_type: 'person' }, { id: 400, media_type: 'movie', adult: true }
    ] });
    const movie = parsed.pathname.endsWith('/200');
    return Response.json({
      name: movie ? undefined : 'Same title', title: movie ? 'Same title' : undefined,
      first_air_date: movie ? undefined : '2023-01-01', release_date: movie ? '2022-01-01' : undefined,
      genres: [{ id: 18, name: 'Drama' }],
      overview: movie ? parsed.searchParams.get('language') === 'en-US' ? 'English description.' : '' : 'Deutsche Beschreibung.',
      poster_path: movie ? null : '/fixture.jpg',
      vote_count: movie ? 0 : 25, vote_average: movie ? 0 : 8.2,
      credits: { cast: movie ? [] : ['Actor One', 'Actor Two', 'Actor Three', 'Actor Four'].map(name => ({ name })) },
      'watch/providers': { results: {} }
    });
  };
  const app = await appFor(t, { config: { ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher });
  const initialCatalog = app.store.catalog().length;
  const result = await app.request('/api/search?q=Same');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.titles.map(title => title.id), ['tmdb:tv:100', 'tmdb:movie:200']);
  const [series, movie] = result.body.titles;
  assert.equal(series.year, 2023);
  assert.equal(movie.year, 2022);
  assert.deepEqual(series.cast, ['Actor One', 'Actor Two', 'Actor Three']);
  assert.deepEqual(series.genreNames, ['Drama']);
  assert.equal(series.voteCount, 25);
  assert.equal(series.ratings.tmdb, 8.2);
  assert.equal(series.poster, 'https://image.tmdb.org/t/p/w500/fixture.jpg');
  assert.equal(movie.overview, 'English description.');
  assert.equal(movie.overviewLanguage, 'en');
  assert.equal(movie.ratings.tmdb, null);
  assert.equal(movie.poster, null);
  assert.equal(app.store.catalog().length, initialCatalog);
  assert.equal(app.store.reviews().length, 0);
  assert(calls.some(url => url.searchParams.get('append_to_response') === 'credits'));
  const imported = await app.request('/api/catalog', 'POST', { sourceId: series.id });
  assert.equal(imported.status, 201);
  const review = { profileId: app.store.profiles()[1].id, titleId: series.id, rating: 8.7, status: 'watched', note: 'Keep my note.' };
  assert.equal((await app.request('/api/reviews', 'POST', review)).status, 200);
  await app.request('/api/catalog', 'POST', { sourceId: series.id });
  assert.equal(app.store.reviews()[0].note, review.note);
  assert.equal(app.store.reviews()[0].rating, 8.7);
});

test('search caps metadata enrichment and keeps result order with at most four requests in flight', async () => {
  let active = 0;
  let peak = 0;
  let reads = 0;
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/search/multi')) {
      return Response.json({ results: Array.from({ length: 15 }, (_, index) => ({ id: index + 1, media_type: 'movie' })) });
    }
    reads += 1;
    active += 1;
    peak = Math.max(peak, active);
    const id = Number(parsed.pathname.split('/').at(-1));
    await new Promise(resolve => setTimeout(resolve, (id % 3 + 1) * 2));
    active -= 1;
    return Response.json({ title: `Title ${id}`, genres: [], overview: 'Known description.', vote_count: 0, credits: { cast: [] } });
  });
  const results = await sources.search('Title');
  assert.equal(reads, 12);
  assert.equal(peak, 4);
  assert.deepEqual(results.map(title => title.tmdbId), Array.from({ length: 12 }, (_, index) => index + 1));
});

test('metadata failures do not turn a search into a partial success', async t => {
  const app = await appFor(t, {
    config: { ...emptyConfig, tmdbToken: 'fixture-only-token' },
    fetcher: async url => new URL(url).pathname.endsWith('/search/multi')
      ? Response.json({ results: [{ id: 1, media_type: 'tv' }] })
      : new Response('rate limit', { status: 429 })
  });
  const result = await app.request('/api/search?q=Title');
  assert.equal(result.status, 502);
  assert.equal(result.body.titles, undefined);
  assert.equal(app.store.reviews().length, 0);
});

test('live recommendation pipeline combines subscriptions, external ratings and decision scores and reuses rating cache', async t => {
  let omdbCalls = 0;
  const fetcher = async (url, init) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'fixture.invalid') {
      const request = JSON.parse(init.body);
      return Response.json({ answers: Object.fromEntries(
        Object.entries(request.questions).map(([key, question]) => [key, question.type === 'choice'
          ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 3 }])
      ) });
    }
    if (parsed.hostname === 'www.omdbapi.com') {
      omdbCalls += 1;
      return Response.json({ Response: 'True', imdbRating: '8.2', Ratings: [{ Source: 'Rotten Tomatoes', Value: '88%' }] });
    }
    if (parsed.pathname === '/3/discover/movie') return Response.json({ results: [101, 102, 103, 104].map(id => ({ id })) });
    const id = Number(parsed.pathname.split('/').at(-1));
    return Response.json({
      title: `Fixture movie ${id}`, release_date: '2024-01-01', overview: 'A hopeful comedy.',
      genres: [{ id: 35 }], runtime: 95, vote_count: 100, vote_average: 7.5, imdb_id: `tt${1000000 + id}`,
      'watch/providers': { results: { DE: {
        flatrate: [{ provider_id: 8, provider_name: 'Netflix' }], link: `https://www.themoviedb.org/movie/${id}/watch`
      } } }
    });
  };
  const app = await appFor(t, {
    config: { ...fakeDecisionConfig, tmdbToken: 'fixture-only-token', omdbKey: 'fixture-only-key' }, fetcher
  });
  await app.request('/api/settings', 'PUT', { providers: [8] });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await app.request('/api/recommendations', 'POST', options(app.store.profiles(), {
      kind: 'movie', maxRuntime: 100, mood: 'relaxed', useModel: true
    }));
    assert.equal(result.status, 200);
    assert.equal(result.body.titles.length, 3);
    assert.equal(result.body.total, 4);
    for (const item of result.body.titles) {
      assert.equal(item.ratings.imdb, 8.2);
      assert.equal(item.ratings.rottenTomatoes, 88);
      assert.equal(item.engine, 'microsoft-decision-1');
      assert.deepEqual(item.availability.providers, [{ id: 8, name: 'Netflix' }]);
    }
  }
  assert.equal(omdbCalls, 4, 'fresh rating cache survives TMDB metadata refresh');
});

test('a small filtered pool reads deeper TMDB pages only as needed and exhaustion is reported instead of repeating titles', async t => {
  const discoverPages = [];
  let lastPage = 4;
  const fetcher = async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/3/discover/movie') {
      const page = Number(parsed.searchParams.get('page'));
      discoverPages.push(page);
      const ids = page > lastPage ? [] : Array.from({ length: 20 }, (_, index) => 100 + (page - 1) * 20 + index + 1);
      return Response.json({ results: ids.map(id => ({ id })) });
    }
    const id = Number(parsed.pathname.split('/').at(-1));
    return Response.json({
      title: `Fixture movie ${id}`, release_date: '2024-01-01', overview: 'A hopeful comedy.', genres: [{ id: 35 }],
      runtime: 95, 'watch/providers': { results: { DE: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } }
    });
  };
  const app = await appFor(t, { config: { ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher });
  await app.request('/api/settings', 'PUT', { providers: [8] });
  const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `tmdb:movie:${from + index}`);
  const input = options(app.store.profiles(), { kind: 'movie', excludeIds: ids(101, 118) });
  const deeper = await app.request('/api/recommendations', 'POST', input);
  assert.equal(deeper.status, 200);
  assert.equal(deeper.body.titles.length, 3);
  assert(deeper.body.titles.every(item => !input.excludeIds.includes(item.id)));
  assert.equal(deeper.body.total, 22, 'the pool grows until at least twenty titles are eligible');
  assert.deepEqual([...new Set(discoverPages)].sort(), [1, 2], 'no further page is read once the pool is large enough');
  lastPage = 1;
  discoverPages.length = 0;
  const exhausted = await app.request('/api/recommendations', 'POST', { ...input, excludeIds: ids(101, 140) });
  assert.equal(exhausted.status, 200);
  assert.deepEqual(exhausted.body.titles, []);
  assert.match(exhausted.body.message, /alle aktuell passenden Titel gesehen/);
  assert(Math.max(...discoverPages) <= 3, 'an exhausted result list stops without scanning every allowed page');
  const fresh = await app.request('/api/recommendations', 'POST', { ...input, excludeIds: [] });
  assert.equal(fresh.body.titles.length, 3, 'starting over makes the pool available again');
});

test('equal scores rotate with the Berlin day instead of favouring early letters, locally and after the model', async () => {
  const names = ['Aaa', 'Bbb', 'Ccc', 'Ddd', 'Eee'];
  const catalog = names.map(name => title(name.toLowerCase(), ['drama'], { title: name, kind: 'tv' }));
  const input = options([{ id: 'one' }]);
  let time = 0;
  const sources = createSources(fakeDecisionConfig, async (url, init) => Response.json({ answers: Object.fromEntries(
    Object.entries(JSON.parse(init.body).questions).map(([key, question]) =>
      [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 2 }])) }), undefined, { now: () => time });
  const local = new Set();
  const modelled = new Set();
  for (let day = 0; day < 20; day += 1) {
    time = Date.parse('2026-11-12T12:00:00Z') + day * 86400000;
    const ranked = rankTitles(catalog, catalog, [], input, time);
    local.add(ranked.map(item => item.title).join());
    assert.deepEqual(rankTitles(catalog, catalog, [], input, time + 3600000).map(item => item.title), ranked.map(item => item.title),
      'the order is stable within one Berlin day');
    modelled.add((await sources.decision(ranked, catalog, [], input)).map(item => item.title).join());
  }
  for (const orders of [local, modelled]) {
    assert(orders.size > 10);
    assert(![...orders].every(order => order === names.join()));
  }
  assert.notEqual([...local][0], names.join(), 'the first day is not alphabetical either');
});

test('a weak fit is described as such, and only a real disagreement between people is called a conflict', () => {
  const disliked = title('disliked', ['drama', 'scifi'], { title: 'Disliked', overview: 'Detectives investigate hidden patterns.' });
  const similar = title('similar', ['drama', 'scifi'], { title: 'Similar', overview: 'Detectives investigate hidden patterns.' });
  const reviews = ['one', 'two'].map(profileId => ({ profileId, titleId: 'disliked', rating: 2, status: 'watched', note: '' }));
  const caveats = (profileIds, history) => rankTitles([similar], [disliked, similar], history, options(profileIds.map(id => ({ id }))))[0].caveats
    .filter(text => /Geschmackskonflikt|Passt voraussichtlich/.test(text));
  assert.deepEqual(caveats(['one'], reviews), ['Passt voraussichtlich weniger zu deiner bisherigen Historie.']);
  assert.deepEqual(caveats(['one', 'two'], reviews), ['Passt voraussichtlich weniger zu eurer bisherigen Historie.']);
  assert.deepEqual(caveats(['one', 'two'], reviews.slice(0, 1)), ['Moeglicher Geschmackskonflikt in eurer Auswahl.']);
  assert.deepEqual(caveats(['one'], []), []);
});

test('unrounded scores separate titles that would round to the same note', () => {
  const liked = title('liked', ['drama', 'scifi', 'mystery'], { title: 'Liked', overview: 'Detectives investigate hidden patterns.' });
  const near = title('near', ['drama', 'scifi', 'mystery'], { title: 'Zzz near', overview: 'Detectives investigate hidden patterns.' });
  const far = title('far', ['drama', 'scifi'], { title: 'Aaa far', overview: 'Detectives investigate hidden patterns.' });
  const reviews = [{ profileId: 'one', titleId: 'liked', rating: 9, status: 'watched', note: '' }];
  const ranked = rankTitles([far, near], [liked, near, far], reviews, options([{ id: 'one' }]));
  assert.equal(ranked[0].id, 'near', 'a closer genre match wins before the alphabet is consulted');
});

test('TV details keep status, size and span, and cached details without them are refreshed once', async () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  let requests = 0;
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    requests += 1;
    return Response.json(new URL(url).pathname.includes('/discover/') ? { results: [{ id: 7 }] } : {
      name: 'Fixture show', overview: 'Known.', genres: [{ id: 18, name: 'Drama' }], status: 'Ended',
      number_of_seasons: 15, number_of_episodes: 327, first_air_date: '2005-09-13', last_air_date: '2020-11-19',
      'watch/providers': { results: { DE: { flatrate: [] } } }
    });
  }, undefined, { now: () => now });
  const input = options([{ id: 'one' }], { kind: 'tv' });
  const [tv] = await sources.discover(input);
  assert.deepEqual([tv.status, tv.seasons, tv.episodes, tv.year, tv.lastYear, tv.detailVersion], ['Ended', 15, 327, 2005, 2020, 5]);
  const before = requests;
  await sources.discover(input, [tv]);
  assert.equal(requests, before, 'current details are reused');
  await sources.discover(input, [{ ...tv, detailVersion: undefined }]);
  assert.equal(requests - before, 1, 'an older cached shape is refreshed once');
});

test('Prime Video matches under both TMDB ids, so a Prime-only title is not filtered out', async t => {
  const discoverParams = [];
  const fetcher = async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/3/discover/movie') { discoverParams.push(parsed.searchParams.get('with_watch_providers')); return Response.json({ results: [{ id: 7 }] }); }
    return Response.json({
      title: 'Prime only movie', release_date: '2024-01-01', overview: 'A hopeful comedy.', genres: [{ id: 35 }], runtime: 95,
      'watch/providers': { results: { DE: { flatrate: [{ provider_id: 9, provider_name: 'Amazon Prime Video' }] } } }
    });
  };
  const app = await appFor(t, { config: { ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher });
  await app.request('/api/settings', 'PUT', { providers: [119] });
  const result = await app.request('/api/recommendations', 'POST', options(app.store.profiles(), { kind: 'movie' }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.titles.map(item => item.title), ['Prime only movie']);
  assert.deepEqual(discoverParams[0].split('|').sort(), ['119', '9']);
  await app.request('/api/settings', 'PUT', { providers: [8] });
  const other = await app.request('/api/recommendations', 'POST', options(app.store.profiles(), { kind: 'movie' }));
  assert.deepEqual(other.body.titles.map(item => item.title), [], 'another service alone does not match it');
});

test('a rejected OMDb key never blocks suggestions or saving a title, pauses further calls and recovers later', async t => {
  let clock = Date.parse('2026-11-12T12:00:00Z');
  let omdbCalls = 0;
  let keyWorks = false;
  const fetcher = async url => {
    const parsed = new URL(url);
    if (parsed.hostname === 'www.omdbapi.com') {
      omdbCalls += 1;
      return keyWorks
        ? Response.json({ Response: 'True', imdbRating: '8.2', Ratings: [{ Source: 'Rotten Tomatoes', Value: '88%' }] })
        : Response.json({ Response: 'False', Error: 'Invalid API key!' }, { status: 401 });
    }
    if (parsed.pathname === '/3/discover/movie') return Response.json({ results: [101, 102, 103, 104].map(id => ({ id })) });
    const id = Number(parsed.pathname.split('/').at(-1));
    return Response.json({
      title: `Fixture movie ${id}`, release_date: '2024-01-01', overview: 'A hopeful comedy.', genres: [{ id: 35 }], runtime: 95,
      vote_count: 100, vote_average: 7.5, imdb_id: `tt${1000000 + id}`,
      'watch/providers': { results: { DE: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } }
    });
  };
  const app = await appFor(t, { config: { ...emptyConfig, tmdbToken: 'fixture-only-token', omdbKey: 'fixture-only-key' }, fetcher, now: () => clock });
  await app.request('/api/settings', 'PUT', { providers: [8] });
  const ask = () => app.request('/api/recommendations', 'POST', options(app.store.profiles(), { kind: 'movie', maxRuntime: 100 }));

  const failing = await ask();
  assert.equal(failing.status, 200, 'suggestions still come');
  assert.equal(failing.body.titles.length, 3);
  assert(failing.body.titles.every(item => item.ratings.imdb === undefined || item.ratings.imdb === null));
  assert.equal(failing.body.warnings.length, 1);
  assert.match(failing.body.warnings[0], /OMDb/);
  assert.equal(omdbCalls, 1, 'one failed call, then OMDb is left alone');

  clock += 5 * 60000;
  const paused = await ask();
  assert.equal(paused.status, 200);
  assert.equal(paused.body.warnings.length, 1, 'the hint stays while OMDb is paused');
  assert.equal(omdbCalls, 1, 'no further calls during the pause');

  const search = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher);
  const [found] = await search.discover(options([{ id: 'one' }], { kind: 'movie' }));
  const saved = await app.request('/api/catalog', 'POST', { sourceId: found.id });
  assert.equal(saved.status, 201, 'adding a title works without ratings');
  assert.equal(omdbCalls, 1);

  keyWorks = true;
  clock += 11 * 60000;
  const recovered = await ask();
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.warnings, []);
  assert(omdbCalls > 1, 'the next try after the pause reaches OMDb again');
  assert(recovered.body.titles.some(item => item.ratings.imdb === 8.2));
});

test('details carry a YouTube trailer (German first, then English) and provider logos, and missing ones stay absent', async () => {
  const calls = [];
  const video = (key, extra = {}) => ({ site: 'YouTube', type: 'Trailer', key, iso_639_1: 'en', official: true, published_at: '2024-01-01', ...extra });
  const response = (videos, logo) => ({
    name: 'Fixture show', genres: [{ id: 18 }], first_air_date: '2024-01-01', videos: { results: videos },
    'watch/providers': { results: { DE: { flatrate: [{ provider_id: 8, provider_name: 'Netflix', logo_path: logo }] } } }
  });
  let payload;
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    return Response.json(parsed.pathname.includes('/discover/') ? { results: [{ id: 1 }] } : payload);
  });
  const input = options([{ id: 'one' }], { kind: 'tv' });
  payload = response([
    video('EnFan000001', { official: false }), video('EnOff000002'), video('DeFan000001', { iso_639_1: 'de', official: false }),
    video('DeOff000001', { iso_639_1: 'de', published_at: '2023-01-01' }), video('DeOff000002', { iso_639_1: 'de', published_at: '2024-06-01' }),
    video('Teaser00001', { type: 'Teaser', iso_639_1: 'de' }), video('Vimeo000001', { site: 'Vimeo', iso_639_1: 'de' }), video('bad key', { iso_639_1: 'de' })
  ], '/abc.jpg');
  const [first] = await sources.discover(input);
  assert.deepEqual(first.trailer, { key: 'DeOff000002', language: 'de' });
  assert.deepEqual(first.availability.providers, [{ id: 8, name: 'Netflix', logo: 'https://image.tmdb.org/t/p/w92/abc.jpg' }]);
  const detailCall = calls.find(call => !call.pathname.includes('/discover/'));
  assert.match(detailCall.searchParams.get('append_to_response'), /videos/);
  assert.equal(detailCall.searchParams.get('include_video_language'), 'de,en,null');
  payload = response([video('EnglishOnly')], '/../evil');
  const [second] = await createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url =>
    Response.json(new URL(url).pathname.includes('/discover/') ? { results: [{ id: 2 }] } : payload)).discover(input);
  assert.deepEqual(second.trailer, { key: 'EnglishOnly', language: 'en' });
  assert.deepEqual(second.availability.providers, [{ id: 8, name: 'Netflix' }], 'an unsafe logo path is dropped');
  payload = response([], undefined);
  const [third] = await createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url =>
    Response.json(new URL(url).pathname.includes('/discover/') ? { results: [{ id: 3 }] } : payload)).discover(input);
  assert.equal(third.trailer, null);
});

test('discovery mixes recent titles, a quarter of classics and recommendations, and honours the year filter', async () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  const calls = [];
  const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async url => {
    const parsed = new URL(url);
    calls.push(parsed);
    const ids = path => parsed.pathname.endsWith(path);
    if (parsed.pathname.includes('/discover/')) {
      const recent = parsed.searchParams.has('first_air_date.gte') || parsed.searchParams.has('primary_release_date.gte');
      return Response.json({ results: Array.from({ length: 20 }, (_, index) => ({ id: (recent ? 0 : 100) + index + 1 })) });
    }
    if (ids('/900/recommendations')) return Response.json({ results: [{ id: 1 }, { id: 301 }, { id: 302 }] });
    if (ids('/901/recommendations')) return Response.json({ results: [{ id: 301 }, { id: 303 }] });
    return Response.json({ name: 'Fixture', title: 'Fixture', overview: 'Known.', genres: [], 'watch/providers': { results: { DE: { flatrate: [] } } } });
  }, undefined, { now: () => now });
  const seeds = [{ id: 'tmdb:tv:900', kind: 'tv', tmdbId: 900 }, { id: 'tmdb:tv:901', kind: 'tv', tmdbId: 901 }];
  const base = options([{ id: 'one' }], { kind: 'tv', providers: [8], pages: 1, seeds });
  const found = await sources.discover(base);
  const lists = calls.filter(url => url.pathname.includes('/discover/'));
  assert.deepEqual(lists.map(url => url.searchParams.get('first_air_date.gte')), ['2016-01-01', null], 'ten recent years, then all-time popular');
  assert.equal(lists[0].searchParams.get('sort_by'), 'popularity.desc');
  const ids = found.map(item => item.tmdbId);
  assert.equal(new Set(ids).size, ids.length, 'a title from several sources appears once');
  assert.equal(ids.filter(id => id <= 10).length, 10);
  assert.equal(ids.filter(id => id > 100 && id < 200).length, 4, 'about a quarter classics');
  assert.deepEqual(ids.filter(id => id >= 300), [301, 303, 302], 'titles several favourites point at come first, then by position in the lists');
  const bySeed = id => found.find(item => item.tmdbId === id).recommendedBy;
  assert.deepEqual(bySeed(301), ['tmdb:tv:900', 'tmdb:tv:901']);
  assert.deepEqual(bySeed(1), ['tmdb:tv:900'], 'a recent title keeps the reason it was also recommended');
  assert.equal(bySeed(101), undefined);
  const before = calls.length;
  await sources.discover(base, found);
  assert.equal(calls.length, before, 'lists, recommendations and details are all reused');
  calls.length = 0;
  await sources.discover({ ...base, minYear: 2015, seeds: [] });
  const filtered = calls.filter(url => url.pathname.includes('/discover/'));
  assert.deepEqual(filtered.map(url => url.searchParams.get('first_air_date.gte')), ['2015-01-01'], 'a year filter replaces the recent window and drops classics');
  calls.length = 0;
  await sources.discover({ ...base, kind: 'movie', seeds: [] });
  assert.equal(calls.find(url => url.pathname === '/3/discover/movie').searchParams.get('primary_release_date.gte'), '2016-01-01');
  const known = [{ ...found.find(item => item.tmdbId === 301), recommendedBy: ['tmdb:tv:old'] }];
  const merged = await sources.discover({ ...base, providers: [119] }, known);
  assert.deepEqual(merged.find(item => item.tmdbId === 301).recommendedBy.sort(), ['tmdb:tv:900', 'tmdb:tv:901', 'tmdb:tv:old']);
});

test('age costs a little fit for new suggestions only, and a year filter hides old starts but not followed series', () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  assert.deepEqual([2026, 2016, 2006, 1996, 1950, null].map(year => agePenalty({ year }, now)), [0, 0, 0.6 * 0.5, 0.6, 0.6, 0].map(value => value));
  const fresh = title('fresh', ['drama'], { title: 'Fresh', kind: 'tv', year: 2022 });
  const old = title('old', ['drama'], { title: 'Old', kind: 'tv', year: 1996 });
  const input = options([{ id: 'one' }]);
  const ranked = rankTitles([old, fresh], [old, fresh], [], input, now);
  assert.deepEqual(ranked.map(item => item.id), ['fresh', 'old']);
  assert.equal(ranked[1].fitAdjust, -0.6);
  const followed = rankTitles([old], [old], [], { ...input, viewing: [{ profileId: 'one', titleId: 'old', state: 'watching', season: null, episode: null, blocked: false }] }, now);
  assert.equal(followed[0].fitAdjust, 0, 'a series someone is already watching is not penalised');
  const unknown = title('unknown', ['drama'], { title: 'Unknown', kind: 'tv', year: null });
  const catalog = [old, fresh, unknown];
  const ids = extra => eligibleTitles(catalog, [], options([{ id: 'one' }], extra), now).map(item => item.id);
  assert.deepEqual(ids({ minYear: 2015 }), ['fresh'], 'an unknown year cannot pass a year filter');
  assert.deepEqual(ids({}), ['old', 'fresh', 'unknown']);
  const tracked = { viewing: [{ profileId: 'one', titleId: 'old', state: 'watching', season: null, episode: null, blocked: false }] };
  assert.deepEqual(ids({ minYear: 2015, ...tracked }), ['old', 'fresh'], 'a series being followed stays visible');
  assert.deepEqual(ids({ minYear: 2015, round: 5, viewing: [{ profileId: 'one', titleId: 'old', state: 'paused', season: null, episode: null, blocked: false }] }), ['fresh'],
    'a rediscovery is an old start and follows the filter');
});

test('recommendations from favourites add a small bonus and the matching reason, only for favourites of the selection', () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  const seedA = title('seed-a', ['drama'], { title: 'Suits', kind: 'tv', year: 2020, tmdbId: 1 });
  const seedB = title('seed-b', ['drama'], { title: 'Silo', kind: 'tv', year: 2023, tmdbId: 2 });
  const candidate = (extra = {}) => title('cand', ['drama'], { title: 'Candidate', kind: 'tv', year: 2022, ...extra });
  const rate = (profileId, titleId, rating) => ({ profileId, titleId, rating, status: 'watched', note: '' });
  const rank = (cand, reviews, ids = ['one']) => rankTitles([cand], [seedA, seedB, cand], reviews, options(ids.map(id => ({ id }))), now)[0];
  const plain = rank(candidate(), []);
  const one = rank(candidate({ recommendedBy: ['seed-a'] }), [rate('one', 'seed-a', 8.5)]);
  assert.equal(one.reasonCode, 'recommended');
  assert.equal(one.reason, 'TMDB empfiehlt diesen Titel zu "Suits", das mit 8.5 / 10 bewertet wurde.');
  assert.equal(one.fitAdjust, 0.15);
  const two = rank(candidate({ recommendedBy: ['seed-a', 'seed-b'] }), [rate('one', 'seed-a', 8.5), rate('one', 'seed-b', 9)]);
  assert.equal(two.fitAdjust, 0.3);
  assert.match(two.reason, /"Silo".*9\.0/, 'the best loved seed is named');
  assert.notEqual(plain.reasonCode, 'recommended');
  const notFavourite = rank(candidate({ recommendedBy: ['seed-a'] }), [rate('one', 'seed-a', 7.4)]);
  assert.equal(notFavourite.fitAdjust, 0, 'a good but not great note is no favourite');
  const someoneElse = rank(candidate({ recommendedBy: ['seed-a'] }), [rate('other', 'seed-a', 9)]);
  assert.equal(someoneElse.fitAdjust, 0, 'only favourites of the selected people count');
  assert(one.reasonOptions.recommended && !notFavourite.reasonOptions.recommended);
  const catalog = [seedA, seedB, title('old-seed', ['drama'], { title: 'Old', kind: 'tv', year: 1990, tmdbId: 3 }),
    title('movie-seed', ['drama'], { title: 'Movie', kind: 'movie', year: 2022, tmdbId: 4 }),
    title('manual-seed', ['drama'], { title: 'Manual', kind: 'tv', year: 2022 })];
  const reviews = catalog.map(item => rate('one', item.id, 9));
  const picked = favouriteSeeds(catalog, [...reviews, rate('one', 'seed-b', 7.4)], options([{ id: 'one' }], { kind: 'tv' }), now);
  assert.deepEqual(picked.map(item => item.id), ['seed-b', 'seed-a'], 'newest first at equal notes; old, other-format and untracked ones are skipped');
  assert.deepEqual(picked.map(item => item.tmdbId), [2, 1]);
  assert.equal(favouriteSeeds(catalog, reviews, options([{ id: 'two' }]), now).length, 0);
});

test('after the model, equal scores still favour the more recent title instead of a coin flip', async () => {
  let time = 0;
  const sources = createSources(fakeDecisionConfig, async (url, init) => Response.json({ answers: Object.fromEntries(
    Object.entries(JSON.parse(init.body).questions).map(([key, question]) =>
      [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 2 }])) }), undefined, { now: () => time });
  const fresh = title('fresh', ['drama'], { title: 'Fresh', kind: 'tv', year: 2023 });
  const old = title('old', ['drama'], { title: 'Old', kind: 'tv', year: 1995 });
  const input = options([{ id: 'one' }]);
  for (let day = 0; day < 12; day += 1) {
    time = Date.parse('2026-11-12T12:00:00Z') + day * 86400000;
    const result = await sources.decision(rankTitles([old, fresh], [old, fresh], [], input, time), [old, fresh], [], input);
    assert.deepEqual(result.map(item => item.id), ['fresh', 'old']);
  }
});

test('a series without episode_run_time takes its length from the episode data instead of looking unknown', async () => {
  const body = extra => ({ name: 'Fixture', overview: 'Known.', genres: [], episode_run_time: [], 'watch/providers': { results: { DE: { flatrate: [] } } }, ...extra });
  const lengthOf = async extra => {
    const sources = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async () => Response.json(body(extra)));
    return (await sources.detail('tv', 1)).runtime;
  };
  assert.equal(await lengthOf({ episode_run_time: [45], last_episode_to_air: { runtime: 54 } }), 45, 'the series value wins when present');
  assert.equal(await lengthOf({ last_episode_to_air: { runtime: 54 }, next_episode_to_air: { runtime: 40 } }), 54);
  assert.equal(await lengthOf({ next_episode_to_air: { runtime: 40 } }), 40);
  assert.equal(await lengthOf({ last_episode_to_air: { runtime: 0 } }), null, 'a zero is not a length');
  assert.equal(await lengthOf({}), null, 'nothing known stays unknown');
  const movie = createSources({ ...emptyConfig, tmdbToken: 'fixture-only-token' }, async () => Response.json(body({ title: 'Film', runtime: 101, last_episode_to_air: { runtime: 9 } })));
  assert.equal((await movie.detail('movie', 1)).runtime, 101);
});

test('the year filter is validated and recommendations from favourites reach TMDB with a visible reason', async t => {
  const paths = [];
  const fetcher = async url => {
    const parsed = new URL(url);
    paths.push(parsed.pathname);
    if (parsed.pathname === '/3/discover/tv') return Response.json({ results: [{ id: 11 }] });
    if (parsed.pathname === '/3/tv/900/recommendations') return Response.json({ results: [{ id: 777 }] });
    return Response.json({
      name: `Fixture ${parsed.pathname.split('/').at(-1)}`, first_air_date: '2022-05-01', overview: 'Known.', genres: [{ id: 18 }],
      episode_run_time: [45], 'watch/providers': { results: { DE: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } }
    });
  };
  const app = await appFor(t, { config: { ...emptyConfig, tmdbToken: 'fixture-only-token' }, fetcher });
  await app.request('/api/settings', 'PUT', { providers: [8] });
  const profileId = app.store.profiles()[0].id;
  app.store.saveTitle(title('tmdb:tv:900', ['drama'], { title: 'Loved series', kind: 'tv', year: 2022, tmdbId: 900, source: 'tmdb' }));
  app.store.saveReview({ profileId, titleId: 'tmdb:tv:900', rating: 9, status: 'watched', note: '' });
  for (const minYear of [1899, 2101, 2015.5, '2015', null]) {
    assert.equal((await app.request('/api/recommendations', 'POST', options([{ id: profileId }], { kind: 'tv', minYear }))).status, 400, String(minYear));
  }
  const result = await app.request('/api/recommendations', 'POST', options([{ id: profileId }], { kind: 'tv', minYear: 2015 }));
  assert.equal(result.status, 200);
  assert(paths.includes('/3/tv/900/recommendations'), 'the favourite is used as a starting point');
  const suggested = result.body.titles.find(item => item.id === 'tmdb:tv:777');
  assert.equal(suggested.reasonCode, 'recommended');
  assert.match(suggested.reason, /Loved series/);
  assert.equal((await app.request('/api/recommendations', 'POST', options([{ id: profileId }], { kind: 'tv', minYear: 0 }))).status, 200);
});

test('decision requests combine typed score and bounded choice questions without local profile names', async t => {
  let captured;
  const fetcher = async (url, init) => {
    assert.equal(url, fakeDecisionConfig.decisionEndpoint);
    assert.equal(init.headers['api-key'], fakeDecisionConfig.decisionKey);
    captured = JSON.parse(init.body);
    return Response.json({
      answers: Object.fromEntries(Object.entries(captured.questions).map(([key, question]) => [key, question.type === 'choice'
        ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 3.2 }]))
    });
  };
  const { request, store } = await appFor(t, {
    config: { ...fakeDecisionConfig, decisionDeployment: 'decision-1-1-whats-tube' }, fetcher
  });
  const profiles = store.profiles();
  store.saveProfile({ name: 'Local-only display alias' }, profiles[0].id);
  store.saveReview({ profileId: profiles[0].id, titleId: store.catalog()[0].id, rating: 8.4, status: 'watched', note: 'Interesting atmosphere.' });
  const result = await request('/api/recommendations', 'POST', options(profiles, { useModel: true }));
  assert.equal(result.status, 200);
  assert.equal(result.body.engine, 'microsoft-decision-1');
  assert.equal(captured.model, 'decision-1-1-whats-tube');
  assert(Object.values(captured.questions).filter(question => question.type === 'score').every(question => question.criteria.length === 5));
  const choiceQuestions = Object.entries(captured.questions).filter(([, question]) => question.type === 'choice');
  assert(choiceQuestions.length > 0);
  assert(choiceQuestions.length <= captured.state.candidates.length, 'at most one category question per candidate, not per viewer');
  assert(choiceQuestions.every(([key, question]) => /^reason_c\d+$/.test(key) && Object.hasOwn(question.criteria, 'limited')));
  assert.equal(result.body.titles[0].reasonCode, 'limited');
  assert.match(result.body.titles[0].reason, /keinen eindeutigen/);
  assert(!JSON.stringify(captured).includes('Local-only display alias'));
  assert(!JSON.stringify(result.body).includes(fakeDecisionConfig.decisionKey));
  assert.equal(captured.state.viewers[0].history[0].rating, 8.4);
  assert.equal(result.body.titles[0].viewerScores[0].score, 8.2);
});

test('missing, failed or malformed model responses fail explicitly, without local success fallback', async t => {
  const plain = await appFor(t);
  const unconfigured = await plain.request('/api/recommendations', 'POST', options(plain.store.profiles(), { useModel: true }));
  assert.equal(unconfigured.status, 409);
  assert.match(unconfigured.body.error, /Microsoft Decision/);
  for (const fetcher of [
    async () => Response.json({ answers: {} }),
    async () => Response.json(null),
    async () => new Response('quota', { status: 429 }),
    async () => { throw new Error('fixture network failure'); }
  ]) {
    const app = await appFor(t, { config: fakeDecisionConfig, fetcher });
    const result = await app.request('/api/recommendations', 'POST', options(app.store.profiles(), { useModel: true }));
    assert.equal(result.status, 502);
    assert.match(result.body.error, /Microsoft Decision/);
    assert.equal(result.body.titles, undefined);
  }
});

test('invalid model category types, missing choices and unsupported labels fail without consuming a round', async t => {
  for (const invalid of [undefined, { type: 'score', score: 2 }, { type: 'choice', choice: 'invented' }, { type: 'choice', choice: 1 }]) {
    let categoryCount = 0;
    const { request, store } = await appFor(t, {
      config: fakeDecisionConfig,
      fetcher: async (url, init) => {
        const payload = JSON.parse(init.body);
        const answers = Object.fromEntries(Object.entries(payload.questions).flatMap(([key, question]) => {
          if (question.type !== 'choice') return [[key, { type: 'score', score: 3 }]];
          categoryCount += 1;
          return invalid ? [[key, invalid]] : [];
        }));
        return Response.json({ answers });
      }
    });
    const result = await request('/api/recommendations', 'POST', options(store.profiles(), { mood: 'relaxed', useModel: true }));
    assert(categoryCount > 0);
    assert.equal(result.status, 502);
    assert.equal(result.body.titles, undefined);
    assert.equal(store.recommendationRound(), 0);
  }
});

test('live metadata failures are explicit and browser state contains no credentials', async t => {
  const app = await appFor(t, {
    config: { ...emptyConfig, tmdbToken: 'fixture-private-marker', omdbKey: 'fixture-omdb-marker' },
    fetcher: async () => new Response('denied', { status: 401 })
  });
  const state = await app.request('/api/state');
  assert(!JSON.stringify(state.body).includes('fixture-private-marker'));
  assert(!JSON.stringify(state.body).includes('fixture-omdb-marker'));
  const search = await app.request('/api/search?q=fixture');
  assert.equal(search.status, 502);
  const result = await app.request('/api/recommendations', 'POST', options(app.store.profiles()));
  assert.equal(result.status, 502);
  assert.equal(result.body.titles, undefined);
});

test('loopback app rejects cross-origin writes and serves an actual CSP-protected page', async t => {
  const app = await appFor(t);
  const rejected = await app.request('/api/profiles', 'POST', { name: 'Unexpected' }, { Origin: 'https://example.invalid' });
  assert.equal(rejected.status, 403);
  assert.equal(app.store.profiles().length, 2);
  const page = await fetch(app.origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /id="viewer-options"/);
  const config = readConfig({});
  assert.equal(config.decisionEndpoint, '');
  assert.throws(() => readConfig({ DECISION_ENDPOINT: 'http://example.invalid/chat/completions' }), /HTTPS/);
});

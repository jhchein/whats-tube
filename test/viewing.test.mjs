import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';
import { berlinDay, viewingContext } from '../src/viewing.mjs';
import { eligibleTitles, rankTitles, chooseThree, modelCandidates, watchlist } from '../src/recommender.mjs';

const today = Date.parse('2026-11-12T12:00:00Z');
const emptyConfig = { tmdbToken: '', omdbKey: '', decisionKey: '', decisionEndpoint: '', decisionDeployment: '' };
const series = (id, extra = {}) => ({
  id, title: id, kind: 'tv', genres: ['drama'], ratings: {}, runtime: 40,
  overview: 'A story about friends.', source: 'manual', availability: null, ...extra
});
const opts = (profileIds, extra = {}) => ({
  profileIds, mood: 'any', kind: 'any', maxRuntime: 0, providers: [], useModel: false, excludeIds: [], ...extra
});
const standing = (profileId, titleId, extra = {}) => ({
  profileId, titleId, state: 'unknown', season: null, episode: null, blocked: false, ...extra
});

async function appFor(t, overrides = {}) {
  const app = createApp({ filename: ':memory:', config: emptyConfig, now: () => today, ...overrides });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    app.store.close();
  });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}${path}`, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    } : {});
    return { status: response.status, body: await response.json() };
  };
  return { ...app, request };
}

test('opening an old database preserves reviews and leaves progress unknown', () => {
  const directory = mkdtempSync(join(tmpdir(), 'whats-tube-viewing-'));
  const filename = join(directory, 'fixture.sqlite');
  let store;
  try {
    store = openStore(filename);
    const profileId = store.profiles()[0].id;
    store.saveTitle(series('old-series'));
    store.saveReview({ profileId, titleId: 'old-series', rating: 2.3, status: 'abandoned', note: 'Original note.' });
    const before = store.reviews();
    store.close();
    store = null;
    const old = new DatabaseSync(filename);
    old.exec('DROP TABLE viewing_states; DROP TABLE recommendation_feedback; DROP TABLE recommendation_rounds;');
    old.close();
    store = openStore(filename);
    assert.deepEqual(store.reviews(), before);
    assert.deepEqual(store.viewing(), []);
    assert.deepEqual(store.feedback(), []);
    assert.equal(viewingContext(series('old-series'), before, opts([profileId]), today).type, 'rediscovery');
    assert.equal(store.recommendationRound(), 0);
    store.saveViewing(standing(profileId, 'old-series', { state: 'watching', season: 2 }));
    store.react({ profileIds: [profileId], titleId: 'old-series', reaction: 'interested' });
    store.close();
    store = openStore(filename);
    assert.equal(store.viewing()[0].season, 2);
    assert.equal(store.feedback()[0].interested, true);
    assert.deepEqual(store.reviews(), before);
  } finally { store?.close(); rmSync(directory, { recursive: true }); }
});

test('optional progress can be saved without a review and invalid progress cannot partly save a rating', async t => {
  const { store, request } = await appFor(t);
  const profileId = store.profiles()[0].id;
  store.saveTitle(series('fixture-series'));
  assert.equal((await request('/api/viewing', standing(profileId, 'fixture-series', { state: 'watching' }))).status, 200);
  assert.equal(store.reviews().length, 0);
  const review = { profileId, titleId: 'fixture-series', rating: 8.7, status: 'watched', note: 'Keep my note.' };
  const invalid = await request('/api/reviews', { ...review, viewing: { state: 'paused', season: null, episode: 3, blocked: false } });
  assert.equal(invalid.status, 400);
  assert.equal(store.reviews().length, 0);
  assert.equal(store.viewing()[0].state, 'watching');
  assert.equal((await request('/api/reviews', {
    ...review, viewing: { state: 'paused', season: 1, episode: 3, blocked: false }
  })).status, 200);
  assert.equal(store.reviews()[0].rating, 8.7);
  assert.equal(store.viewing()[0].episode, 3);
  assert.equal((await request('/api/reviews', { ...review, rating: 8.8 })).status, 200);
  assert.equal(store.viewing()[0].state, 'paused', 'editing a note/rating does not erase the optional progress');
  assert.equal(store.reviews()[0].note, review.note);
});

test('veto is reversible, profile-specific and independent of grades and progress', async t => {
  const { store, request } = await appFor(t);
  const [one, two] = store.profiles().map(profile => profile.id);
  const title = series('veto-series');
  store.saveTitle(title);
  store.saveReview({ profileId: one, titleId: title.id, rating: 2, status: 'abandoned', note: 'Old reaction.' });
  const before = store.reviews();
  store.saveViewing(standing(one, title.id, { state: 'paused', blocked: true }), today);
  const options = opts([one, two], { round: 5, viewing: store.viewing() });
  assert.deepEqual(eligibleTitles([title], before, options, today), []);
  assert.equal(eligibleTitles([title], before, opts([two], { viewing: store.viewing() }), today).length, 1);
  assert.equal((await request('/api/viewing', standing(one, title.id, { state: 'paused', blocked: false }))).status, 200);
  assert.equal(eligibleTitles([title], before, { ...options, viewing: store.viewing() }, today).length, 1);
  assert.deepEqual(store.reviews(), before);
  const movie = { ...title, id: 'movie', kind: 'movie' };
  store.saveTitle(movie);
  assert.equal((await request('/api/viewing', standing(one, movie.id, { state: 'watching' }))).status, 400);
});

test('interest and today dismissal never change grades, expire at Berlin midnight and support undo', async t => {
  const { store, request } = await appFor(t);
  const [one, two] = store.profiles().map(profile => profile.id);
  const title = series('unseen');
  store.saveTitle(title);
  const input = { profileIds: [one, two], titleId: title.id };
  assert.equal((await request('/api/feedback', { ...input, reaction: 'interested' })).status, 200);
  assert.equal(store.reviews().length, 0);
  const beforeMidnight = Date.parse('2026-06-01T21:59:59Z');
  const afterMidnight = beforeMidnight + 1000;
  assert.equal(berlinDay(beforeMidnight), '2026-06-01');
  assert.equal(berlinDay(afterMidnight), '2026-06-02');
  store.react({ ...input, reaction: 'not_today' }, beforeMidnight);
  const options = opts([one], { feedback: store.feedback() });
  assert.equal(eligibleTitles([title], [], options, beforeMidnight).length, 0);
  assert.equal(eligibleTitles([title], [], options, afterMidnight).length, 1);
  assert(store.feedback().every(item => item.interested));
  store.react({ ...input, reaction: 'undo_today' }, beforeMidnight);
  assert.equal(eligibleTitles([title], [], opts([one], { feedback: store.feedback() }), beforeMidnight).length, 1);
  assert.equal((await request('/api/feedback', { ...input, profileIds: [one, 'missing'], reaction: 'undo_interest' })).status, 404);
  assert(store.feedback().every(item => item.interested), 'invalid multi-profile operations must not partly update');
  assert.equal(store.reviews().length, 0);
});

test('rediscovery is every fifth calculation, at most one, once per title/day, without rewriting old scores', async t => {
  let now = today;
  const { store, request } = await appFor(t, { now: () => now });
  const profileId = store.profiles()[0].id;
  const paused = series('paused');
  store.saveTitle(paused);
  store.saveReview({ profileId, titleId: paused.id, rating: 2.2, status: 'abandoned', note: 'Historical view.' });
  const original = store.reviews();
  const options = opts([profileId]);
  for (let round = 1; round <= 15; round += 1) {
    if (round === 11) now += 86400000;
    const result = await request('/api/recommendations', options);
    assert.equal(result.status, 200);
    assert.equal(result.body.round, round);
    const rediscoveries = result.body.titles.filter(title => title.recommendationType === 'rediscovery');
    assert.equal(rediscoveries.length, round === 5 || round === 15 ? 1 : 0);
    if (rediscoveries.length) assert.equal(rediscoveries[0].lane, 'Wiederentdecken');
    assert.deepEqual(store.reviews(), original);
  }
});

test('rediscovery rotates candidates, survives the model shortlist and never fills all three slots', () => {
  const normal = Array.from({ length: 20 }, (_, index) => ({
    ...series(`normal-${index}`), score: 9 - index / 100, recommendationType: 'new'
  }));
  const low = { ...series('low-rated-retry'), score: 1, recommendationType: 'rediscovery', lastRediscoveredDay: '' };
  const tried = { ...series('already-retried'), score: 9, recommendationType: 'rediscovery', lastRediscoveredDay: '2026-11-11' };
  const input = [...normal, tried, low];
  assert(modelCandidates(input).some(title => title.id === low.id));
  assert.equal(modelCandidates(input).length, 12);
  assert.equal(chooseThree(input).filter(title => title.recommendationType === 'rediscovery').length, 1);
  assert.equal(chooseThree(input).at(-1).id, low.id);
  assert.equal(chooseThree([tried, low]).length, 1);
  const retriedElsewhere = series('already-shown-solo');
  const options = opts(['two'], {
    round: 5, viewing: [standing('two', retriedElsewhere.id, { state: 'paused' })],
    feedback: [{ profileId: 'one', titleId: retriedElsewhere.id, rediscoveredDay: berlinDay(today) }]
  });
  assert.equal(eligibleTitles([retriedElsewhere], [], options, today).length, 0, 'daily rediscovery cap also survives changing the viewer selection');
});

test('watchlist reserves one seat for a title someone marked interested and lists interest per title', () => {
  const rows = Array.from({ length: 12 }, (_, index) => series(`row-${index}`, { overview: `Story number ${index}.` }));
  const wanted = series('wanted', { genres: ['comedy'], overview: 'Unrelated.' });
  const catalog = [...rows, wanted];
  const reviews = rows.slice(0, 6).map(title => ({ profileId: 'one', titleId: title.id, rating: 9, status: 'watched' }));
  const feedback = [{ profileId: 'one', titleId: wanted.id, interested: true }];
  const options = opts(['one'], { feedback, viewing: [], reservations: [] });
  const ranked = rankTitles(eligibleTitles(catalog, reviews, options, today), catalog, reviews, options, today);
  assert(ranked.findIndex(title => title.id === wanted.id) > 3, 'the interesting title ranks low on its own');
  assert(!chooseThree(ranked).some(title => title.id === wanted.id));
  const chosen = chooseThree(ranked, { reserveWatchlist: true });
  assert.equal(chosen.length, 3);
  assert.equal(chosen.find(title => title.id === wanted.id).lane, 'Von deiner Merkliste');
  assert(modelCandidates(ranked.slice().reverse()).some(title => title.id === wanted.id));
  const boosted = ranked.find(title => title.id === wanted.id).viewerScores[0].score;
  const plain = rankTitles([wanted], catalog, reviews, { ...options, feedback: [] }, today)[0].viewerScores[0].score;
  assert(Math.abs((boosted - plain) - 0.1) < 0.001, 'interest adds only 0.1 to personal fit');

  const movie = series('seen-movie', { kind: 'movie' });
  const done = series('done-series');
  const vetoed = series('vetoed');
  const list = watchlist([wanted, movie, done, vetoed], [{ profileId: 'two', titleId: movie.id, rating: 8, status: 'watched' }],
    [standing('one', done.id, { state: 'caught_up' }), standing('two', vetoed.id, { blocked: true })], [
      { profileId: 'one', titleId: wanted.id, interested: true }, { profileId: 'two', titleId: wanted.id, interested: true },
      { profileId: 'one', titleId: movie.id, interested: true }, { profileId: 'two', titleId: movie.id, interested: true },
      { profileId: 'one', titleId: done.id, interested: true },
      { profileId: 'one', titleId: vetoed.id, interested: true }, { profileId: 'two', titleId: vetoed.id, interested: true }
    ], today);
  assert.deepEqual(list, [
    { titleId: wanted.id, profileIds: ['one', 'two'] },
    { titleId: movie.id, profileIds: ['one'] },
    { titleId: vetoed.id, profileIds: ['one'] }
  ]);
});

test('a title picked from the watchlist is shown despite the tonight filters and survives reconcile and refill', async t => {
  const { store, request } = await appFor(t);
  const [one, two] = store.profiles().map(profile => profile.id);
  const long = series('long-pick', { runtime: 150, genres: ['drama'], recommendedBy: [] });
  store.saveTitle(long);
  store.react({ profileIds: [one, two], titleId: long.id, reaction: 'interested' });
  const state = (await request('/api/state')).body;
  assert.deepEqual(state.watchlist.find(item => item.titleId === long.id).profileIds.sort(), [one, two].sort());
  const context = { profileIds: [one, two], mood: 'any', kind: 'any', maxRuntime: 60, minYear: 0, useModel: false };
  const plain = (await request('/api/recommendations', context)).body;
  assert(!plain.titles.some(title => title.id === long.id), 'the runtime filter hides it in a normal round');
  const picked = await request('/api/recommendations', { ...context, pinId: long.id });
  assert.equal(picked.status, 200);
  assert.equal(picked.body.titles[0].id, long.id);
  assert.equal(picked.body.titles[0].pinned, true);
  assert.equal(picked.body.titles[0].lane, 'Von eurer Merkliste');
  assert.equal(picked.body.titles.filter(title => title.id === long.id).length, 1);
  const visibleTitles = picked.body.titles.map(title => ({ id: title.id, recommendationType: title.recommendationType, ...(title.pinned ? { pinned: true } : {}) }));
  const kept = await request('/api/recommendations', { ...context, operation: 'reconcile', visibleTitles });
  assert(kept.body.titles.some(title => title.id === long.id));
  const christmasContext = { ...context, mood: 'christmas' };
  const christmasPick = await request('/api/recommendations', { ...christmasContext, pinId: long.id });
  assert.equal(christmasPick.status, 200);
  assert.equal(christmasPick.body.titles[0].id, long.id);
  const christmasKept = await request('/api/recommendations', { ...christmasContext, operation: 'reconcile',
    visibleTitles: [{ id: long.id, pinned: true }] });
  assert.equal(christmasKept.body.titles[0].id, long.id);
  const dropped = await request('/api/recommendations', { ...context, operation: 'reconcile', visibleTitles: visibleTitles.map(({ pinned, ...item }) => item) });
  assert(!dropped.body.titles.some(title => title.id === long.id));
  assert.equal((await request('/api/recommendations', { ...context, pinId: 'x'.repeat(101) })).status, 400);
  assert.equal((await request('/api/recommendations', { ...context, operation: 'reconcile', visibleTitles, pinId: long.id })).status, 400);
  store.react({ profileIds: [two], titleId: long.id, reaction: 'veto' });
  assert.equal((await request('/api/recommendations', { ...context, pinId: long.id })).status, 409);
});

test('watching is eligible without a grade and group progress is not collapsed to an invented next episode', () => {
  const title = series('continuing');
  const options = opts(['one', 'two'], { viewing: [
    standing('one', title.id, { state: 'watching', season: 3, episode: 4 }),
    standing('two', title.id, { state: 'watching', season: 1 })
  ] });
  const eligible = eligibleTitles([title], [], options, today);
  assert.equal(eligible.length, 1);
  const result = chooseThree(rankTitles(eligible, [title], [], options, today))[0];
  assert.equal(result.lane, 'Weiterschauen?');
  assert.deepEqual(result.viewerStates.map(viewer => [viewer.season, viewer.episode]), [[3, 4], [1, null]]);
  assert.equal(result.nextEpisode, undefined);
  assert(result.caveats.some(text => text.includes('gemeinsamer')));
});

test('caught-up status only resurfaces for actually aired newer metadata, never future announcements', () => {
  const title = series('new-episodes', { latestEpisode: { id: 11, airDate: '2026-11-10' } });
  const viewing = standing('one', title.id, {
    state: 'caught_up', lastEpisodeId: 10, updatedAt: '2026-11-02T12:00:00Z'
  });
  const options = opts(['one'], { viewing: [viewing] });
  assert.equal(eligibleTitles([title], [], options, today).length, 1);
  assert.equal(viewingContext(title, [], options, today).type, 'new_episodes');
  for (const latestEpisode of [null, { id: 10, airDate: '2026-11-01' }, { id: 12, airDate: '2026-11-13' }]) {
    assert.equal(eligibleTitles([{ ...title, latestEpisode }], [], options, today).length, 0);
  }
});

test('tracked caught-up series are refreshed without depending on the popular discovery list', async t => {
  const calls = [];
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, tmdbToken: 'fixture-only-token' },
    fetcher: async url => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.includes('/discover/')) return Response.json({ results: [] });
      return Response.json({
        name: 'Tracked series', overview: 'Known description.', genres: [{ id: 18, name: 'Drama' }],
        episode_run_time: [40], last_episode_to_air: { id: 11, air_date: '2026-11-10', season_number: 2, episode_number: 1 },
        'watch/providers': { results: { DE: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] } } }
      });
    }
  });
  const profileId = store.profiles()[0].id;
  const title = series('tmdb:tv:501', {
    tmdbId: 501, latestEpisode: { id: 10, airDate: '2026-11-01' }, metadataCheckedAt: '2026-11-01T12:00:00Z'
  });
  store.saveTitle(title);
  store.saveViewing(standing(profileId, title.id, { state: 'caught_up' }), Date.parse('2026-11-02T12:00:00Z'));
  store.saveSettings({ providers: [8] });
  const result = await request('/api/recommendations', opts([profileId], { kind: 'tv' }));
  assert.equal(result.status, 200);
  assert(calls.includes('/3/tv/501'));
  assert.equal(result.body.titles[0].lane, 'Neue Folgen gemeldet');
  assert(result.body.titles[0].caveats.some(text => text.includes('bestimmte Staffel')));
});

test('a failed model request consumes no round and never marks a rediscovery as shown', async t => {
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
    fetcher: async () => new Response('unavailable', { status: 503 })
  });
  const profileId = store.profiles()[0].id;
  store.saveTitle(series('retry'));
  store.saveViewing(standing(profileId, 'retry', { state: 'paused' }), today);
  for (let index = 0; index < 4; index += 1) store.recordRecommendations([], [profileId], today);
  const result = await request('/api/recommendations', opts([profileId], { useModel: true }));
  assert.equal(result.status, 502);
  assert.equal(store.recommendationRound(), 4);
  assert.equal(store.feedback().length, 0);
  const local = await request('/api/recommendations', opts([profileId]));
  assert.equal(local.body.round, 5);
  assert(local.body.titles.some(title => title.id === 'retry'));
});

test('model context keeps progress and interest separate from the historical content grade', async t => {
  let captured;
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
    fetcher: async (url, init) => {
      captured = JSON.parse(init.body);
      return Response.json({ answers: Object.fromEntries(
        Object.entries(captured.questions).map(([key, question]) => [key, question.type === 'choice'
          ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 2 }])
      ) });
    }
  });
  const profileId = store.profiles()[0].id;
  const title = series('separate-signals');
  store.saveTitle(title);
  store.saveReview({ profileId, titleId: title.id, rating: 2.3, status: 'abandoned', note: 'Original judgment.' });
  store.saveViewing(standing(profileId, title.id, { state: 'watching', season: 2 }), today);
  store.react({ profileIds: [profileId], titleId: title.id, reaction: 'interested' }, today);
  const result = await request('/api/recommendations', opts([profileId], { useModel: true }));
  assert.equal(result.status, 200);
  assert.equal(captured.state.viewers[0].history[0].rating, 2.3);
  assert.equal(captured.state.viewers[0].history[0].feedback, 'Original judgment.');
  assert.deepEqual(captured.state.viewers[0].viewing[0], { title: title.title, state: 'watching', season: 2, episode: null });
  assert.deepEqual(captured.state.viewers[0].interests[0], { title: title.title });
  assert(!JSON.stringify(captured).includes(profileId));
});

test('a concurrent veto or today reaction cannot leak a stale model suggestion or consume a round', async t => {
  let profileId;
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
    fetcher: async (url, init) => {
      const payload = JSON.parse(init.body);
      store.react({ profileIds: [profileId], titleId: 'changing', reaction: 'not_today' }, today);
      return Response.json({ answers: Object.fromEntries(
        Object.entries(payload.questions).map(([key, question]) => [key, question.type === 'choice'
          ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 3 }])
      ) });
    }
  });
  profileId = store.profiles()[0].id;
  store.saveTitle(series('changing'));
  const result = await request('/api/recommendations', opts([profileId], { useModel: true }));
  assert.equal(result.status, 409);
  assert.equal(result.body.titles, undefined);
  assert.equal(store.recommendationRound(), 0);
});

test('series reservations are symmetric hard gates across contexts and save atomically with progress', async t => {
  const { store, request } = await appFor(t);
  const [one, two] = store.profiles().map(profile => profile.id);
  const three = store.saveProfile({ name: 'Fixture guest' }).id;
  const title = series('shared-series');
  store.saveTitle(title);
  const input = standing(one, title.id, { state: 'watching', reservedProfileIds: [one, two] });
  assert.equal((await request('/api/viewing', input)).status, 200);
  const groups = store.reservations();
  for (const state of ['unknown', 'watching', 'paused']) {
    for (const operation of ['new', 'reconcile', 'refill']) {
      for (const [profileIds, allowed] of [[[one], false], [[two], false], [[one, two], true], [[one, two, three], true], [[three], false]]) {
        const options = opts(profileIds, {
          operation, round: 5, viewing: [standing(one, title.id, { state })], reservations: groups,
          preservedRediscoveryIds: [title.id]
        });
        const eligible = eligibleTitles([title], [], options, today);
        assert.equal(eligible.length, allowed && !(operation === 'refill' && state === 'paused') ? 1 : 0,
          `${operation}, ${state}, ${profileIds.length} viewers`);
      }
    }
  }
  const before = store.viewing();
  for (const [reservedProfileIds, status] of [[[one], 400], [[one, one], 400], [[one, 'missing'], 404], [null, 400]]) {
    assert.equal((await request('/api/viewing', { ...input, state: 'paused', reservedProfileIds })).status, status);
    assert.deepEqual(store.viewing(), before, 'a bad reservation cannot partly change progress');
    assert.deepEqual(store.reservations(), groups);
  }
  assert.equal((await request('/api/reviews', {
    profileId: one, titleId: title.id, rating: 8.5, status: 'watched', note: 'Keep separate.',
    viewing: { ...input, state: 'paused', reservedProfileIds: [one] }
  })).status, 400);
  assert.equal(store.reviews().length, 0);
  assert.deepEqual(store.viewing(), before);
  assert.equal((await request('/api/viewing', { ...input, reservedProfileIds: [] })).status, 200);
  assert.deepEqual(store.reservations(), []);
  assert.equal(eligibleTitles([title], [], opts([three], { reservations: store.reservations() }), today).length, 1);
});

test('latest published episode saves immediately for just one viewer, including specials, without refreshing unrelated metadata', async t => {
  const calls = [];
  let latest = { id: 21, season_number: 0, episode_number: 2, air_date: '2026-11-12' };
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, tmdbToken: 'fixture-only-token' },
    fetcher: async url => { calls.push(new URL(url)); return Response.json({ last_episode_to_air: latest }); }
  });
  const [one, two] = store.profiles().map(profile => profile.id);
  const title = series('tmdb:tv:701', {
    tmdbId: 701, source: 'tmdb', cast: ['Fixture cast'], metadataCheckedAt: '2026-11-11T12:00:00Z',
    availability: { region: 'DE', checkedAt: '2026-11-11T12:00:00Z', providers: [] },
    latestEpisode: { id: 20, season: 1, episode: 4, airDate: '2026-11-10' }
  });
  store.saveTitle(title);
  store.saveReview({ profileId: one, titleId: title.id, rating: 8.1, status: 'watched', note: 'Original note.' });
  store.saveViewing(standing(one, title.id, { state: 'watching', blocked: true, reservedProfileIds: [one, two] }), today - 1000);
  store.saveViewing(standing(two, title.id, { state: 'paused', season: 3 }), today - 1000);
  store.react({ profileIds: [one], titleId: title.id, reaction: 'interested' }, today);
  const original = {
    reviews: store.reviews(), other: store.viewing().find(item => item.profileId === two),
    groups: store.reservations(), feedback: store.feedback()
  };
  const result = await request('/api/viewing/latest', {
    profileId: one, titleId: title.id, blocked: false, reservedProfileIds: [], state: 'unknown'
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.episode, { id: 21, season: 0, episode: 2, airDate: '2026-11-12' });
  const saved = store.viewing().find(item => item.profileId === one);
  assert.deepEqual([saved.state, saved.season, saved.episode, saved.lastEpisodeId, saved.blocked], ['caught_up', 0, 2, 21, true]);
  assert.deepEqual(store.viewing().find(item => item.profileId === two), original.other);
  assert.deepEqual(store.reviews(), original.reviews);
  assert.deepEqual(store.reservations(), original.groups);
  assert.deepEqual(store.feedback(), original.feedback);
  const refreshed = store.title(title.id);
  assert.equal(refreshed.metadataCheckedAt, title.metadataCheckedAt);
  assert.deepEqual(refreshed.availability, title.availability);
  assert.deepEqual(refreshed.cast, title.cast);
  assert.equal(refreshed.episodeCheckedAt, new Date(today).toISOString());
  store.saveTitle(title);
  assert.equal(store.title(title.id).latestEpisode.id, 21, 'a previously cached detail cannot roll back the explicit fresh episode read');
  store.saveTitle({ ...title, metadataCheckedAt: new Date(today).toISOString() });
  assert.equal(store.title(title.id).latestEpisode.id, 21, 'the explicit episode basis also wins at an equal observation timestamp');
  latest = { id: 22, season_number: 2, episode_number: 1, air_date: '2026-11-12' };
  assert.equal((await request('/api/viewing/latest', { profileId: one, titleId: title.id })).status, 200);
  assert.equal(store.viewing().find(item => item.profileId === one).lastEpisodeId, 22);
  assert(calls.every(url => url.pathname === '/3/tv/701' && !url.searchParams.has('append_to_response')));
  assert.equal(calls.length, 2, 'the shortcut bypasses caches every time');
});

test('missing, future or invalid published episodes and source errors cannot partly save progress', async t => {
  let latest;
  let fail = false;
  let requests = 0;
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, tmdbToken: 'fixture-only-token' },
    fetcher: async () => {
      requests += 1;
      return fail ? new Response('unavailable', { status: 503 }) : Response.json({ last_episode_to_air: latest });
    }
  });
  const profileId = store.profiles()[0].id;
  store.saveTitle(series('mapped', { tmdbId: 701 }));
  store.saveTitle(series('manual'));
  store.saveViewing(standing(profileId, 'mapped', { state: 'watching', season: 1, episode: 2 }), today);
  const before = JSON.stringify({ title: store.title('mapped'), viewing: store.viewing() });
  for (const episode of [null, {}, { id: 1, season_number: 1, episode_number: 2, air_date: '2026-11-13' },
    { id: 1, season_number: 0, episode_number: 0, air_date: '2026-11-10' },
    { id: -1, season_number: 1, episode_number: 2, air_date: '2026-11-10' },
    { id: 1, season_number: 1, episode_number: 2, air_date: '2026-02-31' },
    { id: 1, season_number: 1, episode_number: 2, air_date: '0001-01-01' }]) {
    latest = episode;
    assert.equal((await request('/api/viewing/latest', { profileId, titleId: 'mapped' })).status, 409);
    assert.equal(JSON.stringify({ title: store.title('mapped'), viewing: store.viewing() }), before);
  }
  fail = true;
  assert.equal((await request('/api/viewing/latest', { profileId, titleId: 'mapped' })).status, 502);
  assert.equal(JSON.stringify({ title: store.title('mapped'), viewing: store.viewing() }), before);
  const fetched = requests;
  assert.equal((await request('/api/viewing/latest', { profileId, titleId: 'manual' })).status, 400);
  assert.equal((await request('/api/viewing/latest', { profileId: 'missing', titleId: 'mapped' })).status, 404);
  assert.equal(requests, fetched, 'bad mappings and unknown viewers are rejected before TMDB');
});

test('reconciliation preserves a shown rediscovery and refills do not advance rounds or add rediscoveries', async t => {
  const { store, request } = await appFor(t);
  const profileId = store.profiles()[0].id;
  for (const id of ['retry-one', 'retry-two']) {
    store.saveTitle(series(id));
    store.saveViewing(standing(profileId, id, { state: 'paused' }), today);
  }
  for (let index = 0; index < 4; index += 1) store.recordRecommendations([], [profileId], today);
  const options = opts([profileId]);
  const first = await request('/api/recommendations', options);
  assert.equal(first.status, 200);
  const visibleTitles = first.body.titles.map(title => ({
    id: title.id, recommendationType: title.recommendationType, reasonCode: title.reasonCode
  }));
  const rediscovery = first.body.titles.find(title => title.recommendationType === 'rediscovery');
  assert(rediscovery);
  const reconciled = await request('/api/recommendations', { ...options, operation: 'reconcile', visibleTitles });
  assert.deepEqual(reconciled.body.titles.map(title => title.id), visibleTitles.map(title => title.id));
  assert(reconciled.body.titles.every(title => title.score === undefined && title.viewerScores === undefined),
    'reconciliation refreshes facts, not scores');
  const dismissed = first.body.titles.find(title => title.id !== rediscovery.id);
  store.react({ profileIds: [profileId], titleId: dismissed.id, reaction: 'not_today' }, today);
  const kept = await request('/api/recommendations', { ...options, operation: 'reconcile', visibleTitles });
  assert.equal(kept.body.titles.length, 2);
  assert(kept.body.titles.some(title => title.id === rediscovery.id));
  const feedback = store.feedback();
  const refill = await request('/api/recommendations', {
    ...options, operation: 'refill', count: 1, visibleTitles: visibleTitles.filter(title => title.id !== dismissed.id),
    excludeIds: visibleTitles.map(title => title.id)
  });
  assert.equal(refill.status, 200);
  assert.equal(refill.body.titles.length, 1);
  assert(refill.body.titles.every(title => title.recommendationType !== 'rediscovery' && !visibleTitles.some(old => old.id === title.id)));
  assert.equal(store.recommendationRound(), 5);
  assert.deepEqual(store.feedback(), feedback, 'refills do not consume a rediscovery or manufacture feedback');
  const empty = await request('/api/recommendations', {
    ...options, operation: 'refill', count: 1, visibleTitles: kept.body.titles,
    excludeIds: store.catalog().map(title => title.id)
  });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.titles, []);
  assert.equal(store.recommendationRound(), 5);
  assert.equal((await request('/api/recommendations', {
    ...options, operation: 'refill', count: 0, visibleTitles: []
  })).status, 400);
  assert.equal((await request('/api/recommendations', {
    ...options, operation: 'refill', count: 2, visibleTitles: kept.body.titles
  })).status, 400);
  assert.equal((await request('/api/recommendations', {
    ...options, operation: 'reconcile', visibleTitles: [visibleTitles[0], visibleTitles[0]]
  })).status, 400);
  assert.equal((await request('/api/recommendations', {
    ...options, operation: 'reconcile', visibleTitles: [{ id: 'missing' }]
  })).status, 404);
  assert.equal(store.recommendationRound(), 5);
});

test('concurrent reservation edits block stale model results for new selections and refills', async t => {
  for (const operation of ['new', 'refill']) {
    let updateReservation;
    const { store, request } = await appFor(t, {
      config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
      fetcher: async (url, init) => {
        const payload = JSON.parse(init.body);
        updateReservation();
        return Response.json({ answers: Object.fromEntries(Object.entries(payload.questions).map(([key, question]) =>
          [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 4 }])) });
      }
    });

    const [one, two] = store.profiles().map(profile => profile.id);
    store.saveTitle(series('reservation-race'));
    updateReservation = () => store.saveViewing(standing(one, 'reservation-race', { reservedProfileIds: [one, two] }), today);
    const result = await request('/api/recommendations', opts([one], {
      operation, useModel: true, ...(operation === 'refill' ? { count: 1 } : {})
    }));
    assert.equal(result.status, 409);
    assert.equal(result.body.titles, undefined);
    assert.equal(store.recommendationRound(), 0);
  }
});

test('a card veto changes only the flag per person, keeps progress and undo restores eligibility', async t => {
  const { store, request } = await appFor(t);
  const [one, two] = store.profiles().map(profile => profile.id);
  const three = store.saveProfile({ name: 'Fixture guest' }).id;
  const show = series('card-veto');
  const movie = { ...series('card-veto-movie'), kind: 'movie' };
  store.saveTitle(show);
  store.saveTitle(movie);
  store.saveViewing(standing(one, show.id, { state: 'paused', season: 2, episode: 3 }), today - 86400000);
  const before = store.viewing().find(item => item.profileId === one && item.titleId === show.id);
  assert.equal((await request('/api/feedback', { titleId: show.id, profileIds: [one, two], reaction: 'veto' })).status, 200);
  const after = store.viewing().find(item => item.profileId === one && item.titleId === show.id);
  assert.equal(after.blocked, true);
  assert.deepEqual({ ...after, blocked: false }, { ...before, blocked: false }, 'progress and its timestamp stay as they were');
  const created = store.viewing().find(item => item.profileId === two && item.titleId === show.id);
  assert.deepEqual([created.state, created.season, created.episode, created.blocked], ['unknown', null, null, true]);
  const eligible = ids => eligibleTitles([show], [], opts(ids, { viewing: store.viewing(), round: 5 }), today).length > 0;
  assert.deepEqual([[one], [two], [one, two], [three]].map(eligible), [false, false, false, true]);
  assert.equal((await request('/api/feedback', { titleId: movie.id, profileIds: [one, 'missing'], reaction: 'veto' })).status, 404);
  assert(!store.viewing().some(item => item.titleId === movie.id), 'an invalid person leaves no partial veto');
  assert.equal((await request('/api/feedback', { titleId: movie.id, profileIds: [one], reaction: 'veto' })).status, 200);
  assert.equal(eligibleTitles([movie], [], opts([one], { viewing: store.viewing() }), today).length, 0);
  assert.equal((await request('/api/feedback', { titleId: show.id, profileIds: [one, two], reaction: 'undo_veto' })).status, 200);
  assert.equal(store.viewing().filter(item => item.titleId === show.id).some(item => item.blocked), false);
  assert.equal(eligible([one, two]), true);
  assert.equal(store.reviews().length, 0, 'a veto is never a grade');
});

test('"eher nicht" fades after eight weeks, hides the title, lowers similar titles for that person only and never grades', async t => {
  const { store, request } = await appFor(t);
  const [one, two] = store.profiles().map(profile => profile.id);
  const disliked = series('lean-a', { genres: ['drama', 'mystery', 'scifi'] });
  const similar = series('lean-b', { genres: ['drama', 'scifi'] });
  const different = series('lean-c', { genres: ['comedy'] });
  const catalog = [disliked, similar, different];
  catalog.forEach(item => store.saveTitle(item));
  assert.equal((await request('/api/feedback', { titleId: disliked.id, profileIds: [one], reaction: 'leaning_away' })).status, 200);
  const stored = store.feedback().find(item => item.profileId === one && item.titleId === disliked.id);
  assert.equal(stored.leaningAt, new Date(today).toISOString());
  const input = id => opts([id], { feedback: store.feedback() });
  assert.deepEqual(eligibleTitles(catalog, [], input(one), today).map(item => item.id), [similar.id, different.id]);
  assert(eligibleTitles(catalog, [], input(two), today).some(item => item.id === disliked.id), 'only the person who said it');
  const score = (id, id2, now = today) => rankTitles([similar, different], catalog, [], input(id), now).find(item => item.id === id2).viewerScores[0].score;
  assert(score(one, similar.id) < score(one, different.id), 'the similar title drops further than the different one');
  assert.equal(score(two, similar.id), score(two, different.id), 'the other person is unaffected');
  const day = 86400000;
  const demotion = ageMs => 6.5 - rankTitles([similar], catalog, [],
    opts([one], { feedback: [{ profileId: one, titleId: disliked.id, leaningAt: new Date(today - ageMs).toISOString() }] }), today)[0].viewerScores[0].score;
  assert(demotion(1000) > demotion(28 * day) && demotion(28 * day) > 0, 'the effect fades with time');
  const at = leaningAt => opts([one], { feedback: [{ profileId: one, titleId: disliked.id, leaningAt }] });
  assert.equal(eligibleTitles([disliked], [], at(new Date(today - 56 * day + 1).toISOString()), today).length, 0);
  assert.equal(eligibleTitles([disliked], [], at(new Date(today - 56 * day).toISOString()), today).length, 1, 'expires after exactly eight weeks');
  assert.equal(eligibleTitles([disliked], [], at(new Date(today + 1).toISOString()), today).length, 1, 'a future stamp is ignored');
  assert.equal(store.reviews().length, 0);
  assert.equal((await request('/api/feedback', { titleId: disliked.id, profileIds: [one], reaction: 'undo_leaning_away' })).status, 200);
  assert.equal(store.feedback().find(item => item.profileId === one && item.titleId === disliked.id).leaningAt, null);
});

test('opening a database from before "eher nicht" adds the column and keeps existing feedback', () => {
  const directory = mkdtempSync(join(tmpdir(), 'whats-tube-leaning-'));
  const filename = join(directory, 'fixture.sqlite');
  let store;
  try {
    store = openStore(filename);
    const profileId = store.profiles()[0].id;
    store.saveTitle(series('old-feedback'));
    store.close();
    store = null;
    const old = new DatabaseSync(filename);
    old.exec(`DROP TABLE recommendation_feedback; CREATE TABLE recommendation_feedback (
      profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL REFERENCES titles(id),
      interested INTEGER NOT NULL DEFAULT 0 CHECK(interested IN (0,1)), skipped_day TEXT, rediscovered_day TEXT,
      PRIMARY KEY(profile_id,title_id)) STRICT;`);
    old.prepare('INSERT INTO recommendation_feedback VALUES (?,?,?,?,?)').run(profileId, 'old-feedback', 1, null, '2026-11-01');
    old.close();
    store = openStore(filename);
    assert.deepEqual(store.feedback(), [{
      profileId, titleId: 'old-feedback', interested: true, skippedDay: null, rediscoveredDay: '2026-11-01', leaningAt: null
    }]);
    store.react({ profileIds: [profileId], titleId: 'old-feedback', reaction: 'leaning_away' }, today);
    assert.equal(store.feedback()[0].leaningAt, new Date(today).toISOString());
    assert.equal(store.feedback()[0].interested, true);
  } finally { store?.close(); rmSync(directory, { recursive: true }); }
});

test('model context lists what a viewer leans away from without treating it as a rating', async t => {
  let captured;
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
    fetcher: async (url, init) => {
      captured = JSON.parse(init.body);
      return Response.json({ answers: Object.fromEntries(Object.entries(captured.questions).map(([key, question]) =>
        [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 2 }])) });
    }
  });
  const profileId = store.profiles()[0].id;
  store.saveTitle(series('model-dislike'));
  store.saveTitle(series('model-candidate', { genres: ['comedy'] }));
  store.react({ profileIds: [profileId], titleId: 'model-dislike', reaction: 'leaning_away' }, today);
  const result = await request('/api/recommendations', opts([profileId], { useModel: true }));
  assert.equal(result.status, 200);
  assert.deepEqual(captured.state.viewers[0].leaningAway, [{ title: 'model-dislike' }]);
  assert.equal(captured.state.viewers[0].history.length, 0, 'no grade was invented');
  assert(!result.body.titles.some(item => item.id === 'model-dislike'));
});

test('the model cannot bypass the reservation matrix for new and replacement suggestions', async t => {
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
    fetcher: async (url, init) => {
      const payload = JSON.parse(init.body);
      return Response.json({ answers: Object.fromEntries(Object.entries(payload.questions).map(([key, question]) => {
        const index = Number(/_c(\d+)$/.exec(key)[1]);
        const score = payload.state.candidates[index].title === 'Shared model fixture' ? 4 : 1;
        return [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score }];
      })) });
    }
  });
  const [one, two] = store.profiles().map(profile => profile.id);
  const three = store.saveProfile({ name: 'Model fixture guest' }).id;
  const shared = series('shared-model', { title: 'Shared model fixture', ratings: { imdb: 10 } });
  store.saveTitle(shared);
  store.saveViewing(standing(one, shared.id, { reservedProfileIds: [one, two] }), today);
  for (const operation of ['new', 'refill']) {
    for (const [profileIds, allowed] of [[[one], false], [[two], false], [[one, two], true], [[one, two, three], true], [[three], false]]) {
      const result = await request('/api/recommendations', opts(profileIds, {
        useModel: true, operation, ...(operation === 'refill' ? { count: 1 } : {})
      }));
      assert.equal(result.status, 200);
      assert.equal(result.body.titles.some(title => title.id === shared.id), allowed);
    }
  }
});

test('reconciliation remains available during inference but a conflicting refill neither calls the model nor consumes a round', async t => {
  let entered;
  const modelEntered = new Promise(resolve => { entered = resolve; });
  let release;
  const modelReleased = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const { store, request } = await appFor(t, {
    config: { ...emptyConfig, decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key' },
    fetcher: async (url, init) => {
      calls += 1;
      const payload = JSON.parse(init.body);
      entered();
      await modelReleased;
      return Response.json({ answers: Object.fromEntries(Object.entries(payload.questions).map(([key, question]) =>
        [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 3 }])) });
    }
  });
  const profileId = store.profiles()[0].id;
  const options = opts([profileId], { useModel: true });
  const pending = request('/api/recommendations', options);
  await modelEntered;
  try {
    const visibleTitles = [{ id: store.catalog()[0].id, recommendationType: 'new' }];
    const reconciled = await request('/api/recommendations', { ...options, operation: 'reconcile', visibleTitles });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.titles.length, 1);
    const refill = await request('/api/recommendations', { ...options, operation: 'refill', count: 1, visibleTitles });
    assert.equal(refill.status, 409);
    assert.equal(calls, 1);
    assert.equal(store.recommendationRound(), 0);
  } finally { release(); }
  assert.equal((await pending).status, 200);
  assert.equal(store.recommendationRound(), 1);
});

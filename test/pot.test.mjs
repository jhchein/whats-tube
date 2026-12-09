import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createApp } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { seriesPortion, evaluatePotLocal, applyPotTuning } from '../src/pot.mjs';

const emptyConfig = { tmdbToken: '', omdbKey: '', decisionKey: '', decisionEndpoint: '', decisionDeployment: '' };
const decisionConfig = {
  ...emptyConfig,
  decisionAuth: 'api-key',
  decisionEndpoint: 'https://decision.example/providers/microsoft/v1/systemone',
  decisionDeployment: 'decision-fixture',
  decisionKey: 'fixture-key'
};

async function startServer(t, { config = emptyConfig, fetcher = fetch, filename = ':memory:' } = {}) {
  const app = createApp({ filename, config, fetcher });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    app.server.closeAllConnections?.();
    await new Promise(resolve => app.server.close(resolve));
    app.store.close();
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = async (path, method = 'GET', data) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    return { status: res.status, body: await res.json() };
  };
  return { ...app, base, req };
}

test('seriesPortion adapts live to maxRuntime without inventing shared progress', () => {
  const show = { id: 's1', title: 'Test Show', kind: 'tv', runtime: 45 };
  assert.equal(seriesPortion(show, 110, [{ season: 2, episode: 3 }, { season: 2, episode: 3 }]).label, '2 Folgen ab S02E03 · ~90 Min.');
  assert.equal(seriesPortion(show, 60, [{ season: 2, episode: 3 }, { season: 2, episode: 3 }]).label, '1 Folge ab S02E03 · ~45 Min.');
  // Differing viewer positions must not be collapsed into a single episode number.
  assert.equal(seriesPortion(show, 60, [{ season: 2, episode: 3 }, { season: 1, episode: 5 }]).label, '1 Folge · ~45 Min.');
  const tight = seriesPortion(show, 30, []);
  assert.equal(tight.overBy, 15);
});

test('pot evaluation respects hard vetos/reservations, boosts, bold picks and honest bottlenecks', () => {
  const profiles = [{ id: 'p1', name: 'Alex' }, { id: 'p2', name: 'Sam' }];
  const catalog = [
    { id: 'm-light', title: 'Leichte Komoedie', kind: 'movie', year: 2023, runtime: 92, genres: ['comedy'], ratings: { imdb: 7.4 }, overview: 'Locker und witzig.' },
    { id: 'm-long', title: 'Langer Spassfilm', kind: 'movie', year: 2024, runtime: 122, genres: ['comedy', 'adventure'], ratings: { imdb: 8.6 }, overview: 'Locker, charmant und mitreissend.' },
    { id: 'm-veto', title: 'Gesperrter Film', kind: 'movie', year: 2022, runtime: 88, genres: ['comedy'], ratings: { imdb: 8.8 }, overview: 'Veto drauf.' }
  ];
  const potItems = [
    { titleId: 'm-light', boostProfileIds: ['p2'] },
    { titleId: 'm-long', boostProfileIds: ['p1'] },
    { titleId: 'm-veto', boostProfileIds: [] }
  ];
  const evaluated = evaluatePotLocal(potItems, catalog, [], {
    profileIds: ['p1', 'p2'],
    mood: 'brainfried',
    maxRuntime: 110,
    kind: 'any',
    nogos: [],
    profiles,
    viewing: [{ profileId: 'p2', titleId: 'm-veto', state: 'unknown', season: null, episode: null, blocked: true }],
    feedback: [],
    reservations: []
  });

  const tuned = applyPotTuning(evaluated, { maxRuntime: 110, kind: 'any', loadPreference: 'any', nogos: [], mood: 'brainfried', excludedIds: [] });
  assert.equal(tuned.winner.id, 'm-light');
  assert.equal(tuned.blocked.find(item => item.id === 'm-veto').hardBlocks[0].code, 'veto');
  assert.equal(tuned.boldPick.id, 'm-long');

  // Tighten runtime so nothing fits -> honest runtime bottleneck points to shortest relaxation (+5 min rounded).
  const tight = applyPotTuning(evaluated, { maxRuntime: 80, kind: 'any', loadPreference: 'any', nogos: [], mood: 'brainfried', excludedIds: [] });
  assert.equal(tight.winner, null);
  assert.equal(tight.bottleneck.type, 'runtime');
  assert.equal(tight.bottleneck.titleId, 'm-light');
  assert.equal(tight.bottleneck.addMinutes, 15);
});

test('pot API persists items, boosts, pick/leftover transition without creating negative feedback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'whats-tube-pot-'));
  const dbPath = join(dir, 'pot.sqlite');
  const app = await startServer(t, { filename: dbPath });
  const [p1, p2] = app.store.profiles();
  const [first, second] = app.store.catalog();

  const added1 = await app.req('/api/pot/items', 'POST', { titleId: first.id });
  assert.equal(added1.status, 201);
  const addedManual = await app.req('/api/pot/items', 'POST', { title: 'Spontaner Geheimtipp', kind: 'movie', runtime: 95 });
  assert.equal(addedManual.status, 201);
  const added2 = await app.req('/api/pot/items', 'POST', { titleId: second.id });
  assert.equal(added2.status, 201);

  const boosted = await app.req(`/api/pot/items/${encodeURIComponent(first.id)}`, 'PATCH', { boostProfileIds: [p2.id] });
  assert.equal(boosted.status, 200);
  assert.deepEqual(boosted.body.pot.active.find(item => item.titleId === first.id).boostProfileIds, [p2.id]);

  const picked = await app.req('/api/pot/pick', 'POST', {
    titleId: first.id,
    profileIds: [p1.id, p2.id],
    mood: 'brainfried',
    leftoverNotes: { [second.id]: 'War knapp' }
  });
  assert.equal(picked.status, 200);
  assert.equal(picked.body.pot.active.length, 0);
  assert.equal(picked.body.pot.leftover.length, 2);
  assert.equal(picked.body.pot.leftover.find(item => item.titleId === second.id).note, 'War knapp');
  assert.equal(picked.body.pot.lastPick.titleId, first.id);
  // Picking must never record vetos, leaning_away, or not_today on losers.
  assert.equal(app.store.feedback().length, 0);

  // Verify persistence across reopen, then clean up temp dir after all handles close.
  const reopened = openStore(dbPath);
  try {
    assert.equal(reopened.pot().leftover.length, 2);
    assert.equal(reopened.pot().lastPick.titleId, first.id);
  } finally {
    reopened.close();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
});

test('pot evaluation uses Microsoft Decision by default without profile names and falls back quietly on error', async t => {
  let lastPayload = null;
  let shouldFail = false;
  const app = await startServer(t, {
    config: decisionConfig,
    fetcher: async (url, init) => {
      lastPayload = JSON.parse(init.body);
      if (shouldFail) return new Response('upstream error', { status: 502 });
      const answers = {};
      for (const [key, question] of Object.entries(lastPayload.questions)) {
        if (question.type === 'choice') answers[key] = { type: 'choice', choice: Object.keys(question.criteria)[0] };
        else if (key.endsWith('_c1')) answers[key] = { type: 'score', score: key.startsWith('load_') ? 0 : 4 };
        else answers[key] = { type: 'score', score: key.startsWith('load_') ? 4 : 1 };
      }
      return Response.json({ answers });
    }
  });
  const [p1, p2] = app.store.profiles();
  app.store.saveProfile({ name: 'Alex Privat' }, p1.id);
  app.store.saveProfile({ name: 'Sam Privat' }, p2.id);
  const [t1, t2] = app.store.catalog();
  await app.req('/api/pot/items', 'POST', { titleId: t1.id });
  await app.req('/api/pot/items', 'POST', { titleId: t2.id });

  const ok = await app.req('/api/pot/evaluate', 'POST', {
    profileIds: [p1.id, p2.id], mood: 'playful', maxRuntime: 0, kind: 'any', nogos: ['not_dark'], note: 'gerne schraeger Humor'
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.engine, 'microsoft-decision-1');
  assert.equal(ok.body.fallbackReason, null);
  assert.equal(ok.body.result.winner.id, t2.id);
  assert.equal(ok.body.evaluated.find(item => item.id === t2.id).cognitiveLoad, 0);
  assert(!JSON.stringify(lastPayload).includes('Alex Privat'), 'local profile names must never be sent to Decision');
  assert(!JSON.stringify(lastPayload).includes('Sam Privat'));

  // Failure falls back quietly to local scoring with engine='local' and fallbackReason.
  shouldFail = true;
  const fallback = await app.req('/api/pot/evaluate', 'POST', {
    profileIds: [p1.id, p2.id], mood: 'playful', maxRuntime: 0, kind: 'any', nogos: []
  });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.engine, 'local');
  assert.ok(fallback.body.fallbackReason);
  assert.ok(fallback.body.result.winner);
});

test('pot suggest uses exactly one TMDB search call and zero OMDb or detail requests', async t => {
  const urls = [];
  const app = await startServer(t, {
    config: { ...emptyConfig, tmdbToken: 'fixture-tmdb', omdbKey: 'fixture-omdb' },
    fetcher: async url => {
      urls.push(String(url));
      return Response.json({
        results: [
          { id: 101, media_type: 'tv', name: 'Bodkin', first_air_date: '2024-05-09', poster_path: '/bodkin.jpg', adult: false },
          { id: 102, media_type: 'person', name: 'Bodkin Person', adult: false },
          { id: 103, media_type: 'movie', title: 'Bodkin Ras', release_date: '2016-01-01', poster_path: null, adult: false }
        ]
      });
    }
  });
  const res = await app.req('/api/pot/suggest?q=Bodkin');
  assert.equal(res.status, 200);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/3\/search\/multi\?/);
  assert.equal(urls.some(u => u.includes('omdbapi.com')), false);
  assert.deepEqual(res.body.titles.map(item => item.id), ['tmdb:tv:101', 'tmdb:movie:103']);
  assert.equal(res.body.titles[0].year, 2024);
});

test('settings API persists useModel alongside providers without clobbering either', async t => {
  const app = await startServer(t);
  assert.equal((await app.req('/api/settings', 'PUT', { providers: [8] })).status, 200);
  const savedModel = await app.req('/api/settings', 'PUT', { useModel: false });
  assert.equal(savedModel.status, 200);
  assert.deepEqual(savedModel.body, { providers: [8], useModel: false });
  const savedProviders = await app.req('/api/settings', 'PUT', { providers: [8, 119] });
  assert.equal(savedProviders.status, 200);
  assert.deepEqual(savedProviders.body, { providers: [8, 119], useModel: false });
});

test('UI defaults Decision to checked, persists toggle, and runs instant pot reflex without a second API call', async () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const elements = new Map();
  const handlers = {};
  const requests = [];
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      id: selector.startsWith('#') ? selector.slice(1) : '',
      value: '', checked: false, disabled: false, innerHTML: '', textContent: '', hidden: true, title: '',
      classList: { toggle() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, close() {}, focus() {}
    });
    return elements.get(selector);
  };
  const context = createContext({
    document: {
      querySelector: selector => selector === 'dialog[open]' ? null : element(selector),
      querySelectorAll: () => [],
      addEventListener: (type, handler) => { handlers[type] = handler; },
      body: { append() {} }
    },
    fetch: async (path, init) => {
      const payload = init?.body ? JSON.parse(init.body) : null;
      requests.push({ path, method: init?.method || 'GET', payload });
      if (path === '/api/settings') return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ providers: [], useModel: payload.useModel }) };
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ saved: true }) };
    },
    URL,
    matchMedia: () => ({ matches: true }),
    setTimeout: () => 1,
    clearTimeout: () => {}
  });
  runInContext(source, context);

  // 1) Nebenquest: Decision defaults to checked when configured, and toggle persists via PUT /api/settings.
  runInContext(`
    state.data = {
      profiles: [{ id: 'p1', name: 'Alex' }],
      settings: { providers: [] },
      providers: [], moods: { any: { label: 'Offen', description: '' } },
      integrations: { decision: true },
      reviews: [], catalog: [], pot: { active: [], leftover: [], lastPick: null }
    };
    renderControls();
  `, context);
  assert.equal(element('#use-model').checked, true);

  element('#use-model').checked = false;
  handlers.change({ target: element('#use-model') });
  await new Promise(resolve => setImmediate(resolve));
  const settingsPut = requests.find(r => r.path === '/api/settings' && r.method === 'PUT');
  assert.deepEqual(settingsPut.payload, { useModel: false });

  // 2) Instant reflex ("Zu anstrengend") flips to lighter title purely client-side (0 extra /api/pot/evaluate calls).
  runInContext(`
    state.data.potMoods = { any: { label: 'Offen', punchline: 'Los.' } };
    state.data.potNogos = {};
    state.potStageOpen = true;
    state.potEval = {
      engine: 'microsoft-decision-1',
      fallbackReason: null,
      evaluated: [
        { id: 'heavy', title: 'Schweres Drama', kind: 'movie', year: 2024, runtime: 110, ratings: {}, hardBlocks: [], viewerScores: [{ profileId: 'p1', name: 'Alex', score: 8.5, historyCount: 5 }], viewerStates: [], boostProfileIds: [], moodScore: 3, cognitiveLoad: 4, nogoScore: 4, reason: 'Stark.', caveats: [] },
        { id: 'light', title: 'Lockere Komoedie', kind: 'movie', year: 2023, runtime: 90, ratings: {}, hardBlocks: [], viewerScores: [{ profileId: 'p1', name: 'Alex', score: 7.5, historyCount: 5 }], viewerStates: [], boostProfileIds: [], moodScore: 3, cognitiveLoad: 0.5, nogoScore: 4, reason: 'Leicht.', caveats: [] }
      ],
      tuning: { maxRuntime: 0, kind: 'any', loadPreference: 'any', nogos: [], mood: 'any', excludedIds: [], forceId: null }
    };
    renderPotStage();
  `, context);
  assert.match(element('#pot-stage-main').innerHTML, /Schweres Drama/);

  const evalRequestsBefore = requests.filter(r => r.path === '/api/pot/evaluate').length;
  runInContext(`applyPotReflex('lighter');`, context);
  assert.match(element('#pot-stage-main').innerHTML, /Lockere Komoedie/);
  assert.equal(requests.filter(r => r.path === '/api/pot/evaluate').length, evalRequestsBefore);
});

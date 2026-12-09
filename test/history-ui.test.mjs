import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { SERIES_STATES } from '../src/viewing.mjs';
import { MOODS } from '../src/recommender.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function browser({ fetcher } = {}) {
  const elements = new Map();
  const handlers = {};
  const timers = new Map();
  let now = 0;
  let nextTimer = 0;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: '', innerHTML: '', textContent: '', hidden: true,
      classList: { toggle() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, close() {}, focus() {}
    });
    return elements.get(selector);
  };
  const context = createContext({
    document: {
      querySelector: selector => selector === 'dialog[open]' ? null : element(selector),
      querySelectorAll: () => [], addEventListener: (type, handler) => { handlers[type] = handler; }, body: { append() {} }
    },
    fetch: fetcher || (() => new Promise(() => {})),
    URL,
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout: id => timers.delete(id)
  });
  runInContext(source, context);
  return {
    context, element, handlers,
    advance(milliseconds) {
      now += milliseconds;
      for (const [id, timer] of timers) {
        if (timer.at <= now) { timers.delete(id); timer.callback(); }
      }
    }
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('mood selection explains its effect and the duration menu includes 45 and 75 minutes', () => {
  const ui = browser();
  ui.context.fixtureMoods = MOODS;
  runInContext(`state.data = { profiles: [], settings: { providers: [] }, providers: [],
    moods: fixtureMoods, integrations: {}, reviews: [], catalog: [] }; state.mood = 'light'; renderControls();`, ui.context);
  assert.match(ui.element('#mood-options').innerHTML, /Leicht, aber nicht belanglos/);
  assert.match(ui.element('#mood-options').innerHTML, /Weihnachtsfilm/);
  assert.equal(ui.element('#mood-hint').textContent, MOODS.light.description);
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /value="45">Bis 45 Minuten/);
  assert.match(html, /value="75">Bis 75 Minuten/);
});

async function suggestionBrowser() {
  const fixture = {
    profiles: [{ id: 'profile', name: 'Fixture' }], reviews: [], viewing: [], feedback: [], reservations: [],
    settings: { providers: [] }, providers: [], moods: {}, integrations: {},
    catalog: ['one', 'two', 'three', 'four', 'five', 'new-one', 'new-two', 'new-three'].map(id => ({
      id, title: id, kind: 'tv', genres: [], ratings: {}, caveats: [], viewerStates: [], recommendationType: 'new'
    }))
  };
  const skipped = new Set();
  const requests = [];
  const pending = [];
  const pendingState = [];
  let holdNextState = false;
  const response = (data, ok = true) => ({
    ok, headers: { get: () => 'application/json' }, json: async () => data
  });
  const ui = browser({ fetcher: async (path, init) => {
    const payload = init?.body ? JSON.parse(init.body) : null;
    requests.push({ path, payload });
    if (path === '/api/state') {
      if (holdNextState) {
        holdNextState = false;
        return new Promise(resolve => pendingState.push(() => resolve(response(fixture))));
      }
      return response(fixture);
    }
    if (path === '/api/feedback') {
      if (['not_today', 'veto', 'leaning_away'].includes(payload.reaction)) skipped.add(payload.titleId);
      if (['undo_today', 'undo_veto', 'undo_leaning_away'].includes(payload.reaction)) skipped.delete(payload.titleId);
      return response({ saved: true });
    }
    if (payload.operation === 'reconcile') return response({
      titles: payload.visibleTitles.filter(item => !skipped.has(item.id)).map(item => fixture.catalog.find(title => title.id === item.id))
    });
    if (payload.operation === 'refill') return new Promise(resolve => pending.push({
      payload, complete: (ids, error) => resolve(error ? response({ error }, false)
        : response({ titles: ids.map(id => fixture.catalog.find(title => title.id === id)), invalidVisibleIds: [] }))
    }));
    return response({ titles: fixture.catalog.filter(title => title.id.startsWith('new-')), total: 3, engine: 'local' });
  } });
  runInContext('renderResults=()=>{};renderControls=()=>{};renderHistory=()=>{};renderSettings=()=>{};', ui.context);
  await flush();
  ui.context.fixture = fixture;
  runInContext(`
    state.data=fixture;
    state.profileIds=new Set(['profile']);
    state.result={engine:'local',total:3,titles:fixture.catalog.slice(0,3),
      context:{profileIds:['profile'],mood:'any',kind:'any',maxRuntime:0,useModel:false}};
    state.shownIds=new Set(state.result.titles.map(title=>title.id));
    state.slotStates=state.result.titles.map(()=>({version:0,loading:false,error:null}));
  `, ui.context);
  ui.element('#kind').value = 'any';
  ui.element('#max-runtime').value = '0';
  ui.element('#use-model').checked = false;
  return {
    ...ui, requests, pending, pendingState,
    holdNextState() { holdNextState = true; },
    ids: () => JSON.parse(runInContext('JSON.stringify(state.result.titles.map(title=>title?.id||null))', ui.context)),
    react(id, reaction = 'not_today') {
      ui.context.reactionButton = { dataset: { titleId: id, reaction } };
      return runInContext('reactToSuggestion(reactionButton)', ui.context);
    },
    undo() {
      ui.handlers.click({ target: { closest: () => ({ id: 'undo-today', dataset: {}, hasAttribute: () => false }) } });
      return flush();
    },
    click(dataset, attributes = {}) {
      ui.handlers.click({ target: { closest: () => ({ id: '', dataset, disabled: false, hasAttribute: name => Boolean(attributes[name]) }) } });
      return flush();
    }
  };
}

test('the watchlist names who is interested, "uns" for everybody, and "Jetzt schauen" selects them and pins the title', async () => {
  const ui = await suggestionBrowser();
  runInContext(`
    state.data.profiles.push({ id: 'partner', name: 'Partner' });
    state.data.catalog[0].availability = { providers: [{ id: 8, name: 'Netflix' }] };
    state.data.watchlist = [{ titleId: 'one', profileIds: ['profile', 'partner'] }, { titleId: 'two', profileIds: ['partner'] }];
    state.data.feedback = [{ titleId: 'three', profileId: 'profile', interested: true }];
  `, ui.context);
  runInContext('renderWatchlist()', ui.context);
  const html = ui.element('#watchlist').innerHTML;
  assert.match(html, /Interessiert: uns/);
  assert.match(html, /Interessiert: Partner/);
  assert.match(html, /Abo: <span class="provider-row"><span class="provider-name">Netflix<\/span>/);
  assert.match(html, /data-watch-now="one" data-profile-ids="profile,partner"/);
  assert.equal(ui.element('#watchlist-section').hidden, false);
  assert.match(runInContext("cardMarkup(Object.assign({}, state.data.catalog[2], { lane: 'x', reason: 'r', ratings: {}, caveats: [] }), 0)", ui.context),
    /Vorgemerkt: Fixture/);
  ui.element('#results-heading').scrollIntoView = () => {};
  await ui.click({ watchNow: 'one', profileIds: 'profile,partner' });
  const sent = ui.requests.filter(request => request.path === '/api/recommendations' && !request.payload.operation).at(-1).payload;
  assert.equal(sent.pinId, 'one');
  assert.deepEqual(sent.profileIds.sort(), ['partner', 'profile']);
});

test('cards and the watchlist show provider logos (own services first) and a trailer link only for valid keys', async () => {
  const ui = await suggestionBrowser();
  runInContext(`
    state.data.settings.providers = [9];
    state.data.profiles.push({ id: 'partner', name: 'Partner' });
    state.data.catalog[0].availability = { providers: [
      { id: 8, name: 'Netflix "X"', logo: 'https://image.tmdb.org/t/p/w92/a.jpg' },
      { id: 9, name: 'Prime', logo: 'https://image.tmdb.org/t/p/w92/b.jpg' },
      { id: 10, name: 'Ohne Logo' },
      { id: 11, name: 'Fremd', logo: 'https://evil.example/c.jpg' }
    ] };
    state.data.catalog[0].trailer = { key: 'abcDEF12345', language: 'en' };
    state.data.catalog[1].trailer = { key: 'x" onerror="1', language: 'de' };
    state.data.watchlist = [{ titleId: 'one', profileIds: ['profile'] }, { titleId: 'two', profileIds: ['profile'] }];
  `, ui.context);
  const logos = runInContext('providerLogos(state.data.catalog[0].availability)', ui.context);
  assert(logos.indexOf('alt="Prime"') < logos.indexOf('alt="Netflix &quot;X&quot;"'), 'own services come first');
  assert.match(logos, /provider-logo" src="https:\/\/image.tmdb.org\/t\/p\/w92\/b.jpg"/);
  assert.match(logos, /provider-other" src="https:\/\/image.tmdb.org\/t\/p\/w92\/a.jpg"/);
  assert.match(logos, /<span class="provider-name">Ohne Logo<\/span>/);
  assert.match(logos, /<span class="provider-name">Fremd<\/span>/, 'a logo from another host is not loaded');
  assert.doesNotMatch(logos, /evil\.example/);
  const card = runInContext("cardMarkup(Object.assign({}, state.data.catalog[0], { lane: 'x', reason: 'r', ratings: {}, caveats: [] }), 0)", ui.context);
  assert.match(card, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345" target="_blank" rel="noreferrer noopener">Trailer ansehen \(EN\)/);
  assert.match(card, /DE \/ Stand/);
  const unsafe = runInContext("cardMarkup(Object.assign({}, state.data.catalog[1], { lane: 'x', reason: 'r', ratings: {}, caveats: [] }), 1)", ui.context);
  assert.doesNotMatch(unsafe, /youtube|trailer-link/);
  runInContext('renderWatchlist()', ui.context);
  const list = ui.element('#watchlist').innerHTML;
  assert.match(list, /provider-row/);
  assert.equal((list.match(/trailer-link/g) || []).length, 1, 'only the valid trailer is linked');
});

test('provider chips show the logo seen in loaded titles, only from TMDB, and fall back to the plain name', async () => {
  const ui = await suggestionBrowser();
  runInContext(`
    state.data.providers = [{ id: 8, name: 'Netflix' }, { id: 119, name: 'Prime Video' }, { id: 337, name: 'Disney+' }];
    state.data.settings = { providers: [119] };
    state.data.catalog = [
      { id: 'a', availability: { providers: [{ id: 8, name: 'Netflix', logo: 'https://image.tmdb.org/t/p/w92/n.jpg' }] } },
      { id: 'b', availability: { providers: [{ id: 337, name: 'Disney', logo: 'https://evil.example/d.jpg' }] } },
      { id: 'c' }
    ];
  `, ui.context);
  let chips = runInContext('providerChips()', ui.context);
  assert.match(chips, /data-provider="8"[^>]*aria-pressed="false"><img class="chip-logo" src="https:\/\/image.tmdb.org\/t\/p\/w92\/n.jpg" alt="" loading="lazy">Netflix<\/button>/);
  assert.match(chips, /data-provider="119"[^>]*aria-pressed="true">Prime Video<\/button>/, 'no logo known yet, name only');
  assert.match(chips, /data-provider="337"[^>]*aria-pressed="false">Disney\+<\/button>/, 'a logo from another host is ignored');
  runInContext(`state.data.catalog.push({ id: 'd', availability: { providers: [{ id: 9, name: 'Amazon Prime Video', logo: 'https://image.tmdb.org/t/p/w92/p.jpg' }] } })`, ui.context);
  chips = runInContext('providerChips()', ui.context);
  assert.match(chips, /data-provider="119"[^>]*aria-pressed="true"><img class="chip-logo" src="https:\/\/image.tmdb.org\/t\/p\/w92\/p.jpg"/, 'TMDB id 9 supplies the logo of the Prime chip');
  const logos = runInContext("providerLogos({ providers: [{ id: 8, name: 'Netflix' }, { id: 9, name: 'Amazon Prime Video', logo: 'https://image.tmdb.org/t/p/w92/p.jpg' }] })", ui.context);
  assert(logos.indexOf('alt="Amazon Prime Video"') < logos.indexOf('<span class="provider-name">Netflix'), 'a selected Prime Video counts as own service under id 9');
});

test('the year filter is sent with every new selection and changing it starts a fresh one', async () => {
  const ui = await suggestionBrowser();
  ui.element('#min-year').value = '2015';
  await runInContext('recommend()', ui.context);
  const sent = ui.requests.filter(request => request.path === '/api/recommendations' && !request.payload.operation);
  assert.equal(sent.at(-1).payload.minYear, 2015);
  assert.equal(runInContext('state.result.context.minYear', ui.context), 2015, 'later replacements reuse the same filter');
  ui.handlers.change({ target: { id: 'min-year', closest: () => null } });
  assert.equal(runInContext('state.result', ui.context), null, 'a changed filter invalidates the shown selection');
});

test('genre chips cycle egal, unbedingt, nicht, and the filters travel with the request', async () => {
  const ui = await suggestionBrowser();
  ui.context.fixtureFilters = { genres: { comedy: 'Komoedie', horror: 'Horror' }, content: { violence: 'Gewalt' } };
  runInContext('state.data.filters = fixtureFilters; renderControls = renderFilters; renderControls();', ui.context);
  const filters = () => JSON.parse(runInContext('JSON.stringify(state.genreFilter)', ui.context));
  assert.match(ui.element('#genre-options').innerHTML, /data-genre="comedy" data-mode=""/);
  await ui.click({ genre: 'comedy' });
  assert.match(ui.element('#genre-options').innerHTML, /data-genre="comedy" data-mode="must"/);
  await ui.click({ genre: 'horror' }); await ui.click({ genre: 'horror' });
  await ui.click({ content: 'violence' });
  ui.element('#min-rating').value = '7';
  ui.element('#max-fsk').value = '12';
  ui.element('#ended-only').checked = true;
  await runInContext('recommend()', ui.context);
  const payload = ui.requests.filter(request => request.path === '/api/recommendations' && !request.payload.operation).at(-1).payload;
  assert.deepEqual([payload.mustGenres, payload.avoidGenres, payload.avoidContent], [['comedy'], ['horror'], ['violence']]);
  assert.deepEqual([payload.minRating, payload.maxCertification, payload.language, payload.endedOnly, payload.showSeen], [7, 12, 'any', true, false]);
  await ui.click({ genre: 'comedy' }); await ui.click({ genre: 'comedy' });
  assert.deepEqual(filters(), { horror: 'not' }, 'a third click clears the genre');
});

test('an occasion sets visible filters and a reset clears them', () => {
  const ui = browser();
  ui.context.fixtureFilters = { genres: { horror: 'Horror', thriller: 'Thriller', war: 'Krieg' }, content: {} };
  const filters = () => JSON.parse(runInContext('JSON.stringify(state.genreFilter)', ui.context));
  runInContext(`state.data = { profiles: [], settings: { providers: [] }, providers: [], moods: {}, integrations: {},
    reviews: [], catalog: [], filters: fixtureFilters }; renderControls = renderFilters; applyOccasion('cooking');`, ui.context);
  assert.equal(ui.element('#kind').value, 'tv');
  assert.equal(ui.element('#max-runtime').value, '45');
  assert.deepEqual(filters(), { horror: 'not', thriller: 'not', war: 'not' });
  assert.match(ui.element('#occasion-hint').textContent, /Nebenbei beim Kochen/);
  runInContext('resetFilters()', ui.context);
  assert.equal(ui.element('#kind').value, 'any');
  assert.deepEqual(filters(), {});
});

test('"Nein ..." offers three clearly described steps and asks who only for the personal ones when several people are selected', async () => {
  const ui = await suggestionBrowser();
  runInContext("state.data.profiles.push({id:'partner',name:'Partner'}); state.profileIds=new Set(['profile','partner']);", ui.context);
  const feedback = () => ui.requests.filter(request => request.path === '/api/feedback').map(request => request.payload);
  const noAsk = () => JSON.parse(runInContext('JSON.stringify(state.noAsk)', ui.context));
  const card = () => runInContext("actionsMarkup({ id: 'one' }, false)", ui.context);
  assert.match(card(), /data-no-open/);
  assert.doesNotMatch(card(), /data-no-how/, 'the steps stay hidden until asked for');
  await ui.click({ titleId: 'one' }, { 'data-no-open': true });
  assert.deepEqual(noAsk(), { titleId: 'one', reaction: null });
  for (const step of ['not_today', 'leaning_away', 'veto']) assert.match(card(), new RegExp(`data-no-how="${step}"`));
  assert.match(card(), /Heute Abend nicht[\s\S]*Nur heute/);
  assert.match(card(), /Eher nicht[\s\S]*8 Wochen/);
  assert.match(card(), /Nicht mehr[\s\S]*Dauerhaft/);
  await ui.click({ titleId: 'one' }, { 'data-no-open': true });
  assert.equal(noAsk(), null, 'a second click closes the steps');
  await ui.click({ titleId: 'one' }, { 'data-no-open': true });
  await ui.click({ noHow: 'veto', titleId: 'one' });
  assert.deepEqual(feedback(), [], 'nothing is saved before someone is named');
  assert.deepEqual(noAsk(), { titleId: 'one', reaction: 'veto' });
  const who = card();
  assert.match(who, /data-profile-ids="profile"[^>]*>Fixture</);
  assert.match(who, /data-profile-ids="partner"[^>]*>Partner</);
  assert.match(who, /data-profile-ids="profile,partner"[^>]*>Wir beide</);
  await ui.click({}, { 'data-no-cancel': true });
  assert.equal(noAsk(), null);
  await ui.click({ titleId: 'one' }, { 'data-no-open': true });
  await ui.click({ noHow: 'veto', titleId: 'one' });
  await ui.click({ reaction: 'veto', titleId: 'one', profileIds: 'partner' });
  assert.deepEqual(feedback(), [{ titleId: 'one', profileIds: ['partner'], reaction: 'veto' }]);
  assert.equal(noAsk(), null);
  assert.deepEqual(JSON.parse(runInContext('JSON.stringify({ kind: state.undo.kind, ids: state.undo.profileIds })', ui.context)),
    { kind: 'veto', ids: ['partner'] });
  assert.deepEqual(ui.ids(), [null, 'two', 'three'], 'only that card is replaced');
  await ui.undo();
  assert.deepEqual(feedback().at(-1), { titleId: 'one', profileIds: ['partner'], reaction: 'undo_veto' });
  assert.deepEqual(ui.ids(), ['one', 'two', 'three']);
  await ui.click({ titleId: 'two' }, { 'data-no-open': true });
  await ui.click({ noHow: 'not_today', titleId: 'two' });
  assert.deepEqual(feedback().at(-1), { titleId: 'two', profileIds: ['profile', 'partner'], reaction: 'not_today' }, 'a shared decision needs no question');
  assert.equal(noAsk(), null);
  runInContext("state.profileIds=new Set(['profile']);", ui.context);
  await ui.click({ titleId: 'three' }, { 'data-no-open': true });
  await ui.click({ noHow: 'leaning_away', titleId: 'three' });
  assert.deepEqual(feedback().at(-1), { titleId: 'three', profileIds: ['profile'], reaction: 'leaning_away' }, 'one selected person needs no question');
  assert.equal(runInContext('state.undo.kind', ui.context), 'leaning_away');
});

test('card facts show genres, status, size and span of a series without inventing missing values', () => {
  const ui = browser();
  const line = title => { ui.context.subject = title; return runInContext('factsLine(subject)', ui.context); };
  assert.equal(line({ kind: 'tv', genreNames: ['Drama', 'Mystery'], status: 'Ended', seasons: 15, episodes: 327, year: 2005, lastYear: 2020 }),
    'Drama, Mystery \u00b7 Beendet \u00b7 15 Staffeln \u00b7 327 Folgen \u00b7 2005-2020');
  assert.equal(line({ kind: 'tv', genreNames: ['Drama'], status: 'Returning Series', seasons: 1, year: 2022, lastYear: 2022 }),
    'Drama \u00b7 Laeuft noch \u00b7 1 Staffel');
  assert.equal(line({ kind: 'tv', genreNames: ['Drama'], status: 'Unknown status' }), 'Drama');
  assert.equal(line({ kind: 'movie', genreNames: ['Kom\u00f6die'], status: 'Released', seasons: 3 }), 'Kom\u00f6die');
  assert.equal(line({ kind: 'tv', genreNames: [] }), '');
});

test('rapid feedback serializes refills, discards stale responses and fills only the missing slots', async () => {
  const ui = await suggestionBrowser();
  await ui.react('one');
  assert.equal(ui.pending.length, 1);
  assert.equal(ui.pending[0].payload.count, 1);
  await ui.react('two');
  assert.equal(ui.pending.length, 1, 'a second request waits for the current refill');
  ui.pending[0].complete(['four']);
  await flush();
  assert.equal(ui.pending.length, 2);
  assert.equal(ui.pending[1].payload.count, 2);
  assert.deepEqual(ui.ids(), [null, null, 'three'], 'the stale first response cannot occupy a slot');
  ui.pending[1].complete(['four', 'five']);
  await flush();
  assert.deepEqual(ui.ids(), ['four', 'five', 'three']);
  assert.equal(new Set(ui.ids()).size, 3);
  assert(ui.requests.filter(request => request.path === '/api/recommendations')
    .every(request => ['reconcile', 'refill'].includes(request.payload.operation)));
});

test('undo restores the original slot both before and after a replacement arrives', async () => {
  for (const replacementArrived of [false, true]) {
    const ui = await suggestionBrowser();
    await ui.react('one');
    if (replacementArrived) {
      ui.pending[0].complete(['four']);
      await flush();
      assert.deepEqual(ui.ids(), ['four', 'two', 'three']);
    }
    await ui.undo();
    assert.deepEqual(ui.ids(), ['one', 'two', 'three']);
    if (!replacementArrived) {
      ui.pending[0].complete(['four']);
      await flush();
      assert.deepEqual(ui.ids(), ['one', 'two', 'three'], 'a late refill cannot overwrite undo');
    }
    assert(!ui.requests.some(request => request.payload?.titleId === 'four' && request.path === '/api/feedback'));
  }
});

test('interest does not refill and empty, failed or conflicting replacements preserve surviving cards without retry loops', async () => {
  for (const error of [undefined, 'Fixture refill failure', 'Eine Empfehlung wird bereits berechnet.']) {
    const ui = await suggestionBrowser();
    await ui.react('one', 'interested');
    assert.equal(ui.pending.length, 0);
    assert.deepEqual(ui.ids(), ['one', 'two', 'three']);
    await ui.react('one');
    ui.pending[0].complete([], error);
    await flush();
    assert.deepEqual(ui.ids(), [null, 'two', 'three']);
    const displayedError = runInContext('state.slotStates[0].error', ui.context);
    if (error) assert.equal(displayedError, error);
    else assert.match(displayedError, /Kein weiterer/);
    assert.equal(ui.pending.length, 1);
  }
});

test('an old refill response cannot overwrite a deliberately created new selection', async () => {
  const ui = await suggestionBrowser();
  await ui.react('one');
  await runInContext('recommend()', ui.context);
  assert.deepEqual(ui.ids(), ['new-one', 'new-two', 'new-three']);
  ui.pending[0].complete(['four']);
  await flush();
  assert.deepEqual(ui.ids(), ['new-one', 'new-two', 'new-three']);
  assert.equal(runInContext('state.refillActive', ui.context), false);
});

test('a late complete-selection response cannot overwrite newer committed feedback during its state reload', async () => {
  const ui = await suggestionBrowser();
  ui.holdNextState();
  const recommendation = runInContext('recommend()', ui.context);
  await flush();
  assert.equal(ui.pendingState.length, 1);
  await ui.react('one', 'interested');
  ui.pendingState[0]();
  await recommendation;
  assert.deepEqual(ui.ids(), ['one', 'two', 'three']);
});

test('a review without a grade is a checkbox, derives the saved status and is shown from existing data', async () => {
  const sent = [];
  const fixture = {
    profiles: [{ id: 'p', name: 'P' }], catalog: [{ id: 'movie', title: 'Movie', kind: 'movie' }, { id: 'old', title: 'Old', kind: 'movie' }],
    reviews: [{ profileId: 'p', titleId: 'old', rating: null, status: 'abandoned', note: 'n' }], viewing: [], feedback: [],
    reservations: [], settings: { providers: [] }, providers: [], moods: {}, integrations: {}
  };
  const ui = browser({ fetcher: async (path, init) => {
    if (init?.body) sent.push({ path, payload: JSON.parse(init.body) });
    return { ok: true, headers: { get: () => 'application/json' }, json: async () => path === '/api/state' ? fixture : { saved: true } };
  } });
  runInContext('renderResults=()=>{};renderControls=()=>{};renderHistory=()=>{};renderSettings=()=>{};', ui.context);
  await new Promise(resolve => setImmediate(resolve));
  ui.context.fixture = fixture;
  runInContext('state.data = fixture;', ui.context);
  const form = ui.element('#review-form');
  const fields = () => ({
    profileId: { value: 'p' }, titleId: { value: 'movie' }, rating: { value: '', disabled: false, required: true },
    noRating: { checked: false }, binged: { checked: false }, note: { value: '' }, viewingState: { value: '' }, season: { value: '' }, episode: { value: '' }
  });
  form.elements = fields();
  ui.element('#review-delete').hidden = true;
  runInContext('fillReview()', ui.context);
  assert.deepEqual([form.elements.noRating.checked, form.elements.rating.disabled, form.elements.rating.required], [false, false, true], 'a new review needs a grade');
  form.elements.noRating.checked = true;
  form.elements.rating.value = '7.5';
  ui.handlers.change({ target: { id: 'review-no-rating', closest: () => null } });
  assert.deepEqual([form.elements.rating.value, form.elements.rating.disabled, form.elements.rating.required], ['', true, false], 'ticking the box clears and locks the grade');
  const submit = () => {
    const button = { disabled: false };
    ui.handlers.submit({ preventDefault() {}, target: { id: 'review-form', querySelector: () => button, elements: form.elements } });
    return new Promise(resolve => setImmediate(resolve));
  };
  await submit();
  assert.deepEqual([sent.at(-1).payload.rating, sent.at(-1).payload.status], [null, 'abandoned']);
  form.elements.noRating.checked = false;
  form.elements.rating.value = '3.4';
  ui.handlers.change({ target: { id: 'review-no-rating', closest: () => null } });
  form.elements.rating.value = '3.4';
  await submit();
  assert.deepEqual([sent.at(-1).payload.rating, sent.at(-1).payload.status], [3.4, 'watched'], 'a grade makes it an ordinary review');
  form.elements.titleId.value = 'old';
  runInContext('fillReview()', ui.context);
  assert.deepEqual([form.elements.noRating.checked, form.elements.rating.disabled], [true, true], 'an existing review without a grade opens with the box ticked');
});

test('thumbs preset the grade (5, 6.5, 8), a second click clears it, hand edits take over and "Durchgebinged" picks the series state', async () => {
  const fixture = {
    profiles: [{ id: 'p', name: 'P' }], catalog: [{ id: 'show', title: 'Show', kind: 'tv' }], reviews: [], viewing: [], feedback: [],
    reservations: [], settings: { providers: [] }, providers: [], moods: {}, integrations: {}
  };
  const sent = [];
  const ui = browser({ fetcher: async (path, init) => {
    if (init?.body) sent.push({ path, payload: JSON.parse(init.body) });
    return { ok: true, headers: { get: () => 'application/json' }, json: async () => path === '/api/state' ? fixture : { saved: true } };
  } });
  runInContext('renderResults=()=>{};renderControls=()=>{};renderHistory=()=>{};renderSettings=()=>{};', ui.context);
  await new Promise(resolve => setImmediate(resolve));
  ui.context.fixture = fixture;
  runInContext('state.data = fixture;', ui.context);
  const thumbs = [5, 6.5, 8].map(value => ({ dataset: { thumb: String(value) }, disabled: false, pressed: null, hasAttribute: () => false, setAttribute(name, text) { if (name === 'aria-pressed') this.pressed = text; } }));
  ui.context.document.querySelectorAll = selector => selector === '.thumb' ? thumbs : [];
  const form = ui.element('#review-form');
  form.elements = {
    profileId: { value: 'p' }, titleId: { value: 'show' }, rating: { value: '', disabled: false, required: true },
    noRating: { checked: false }, binged: { checked: false }, note: { value: '' }, viewingState: { value: '' }, season: { value: '' }, episode: { value: '' }
  };
  ui.element('#review-delete').hidden = true;
  runInContext('fillReview()', ui.context);
  const pressed = () => thumbs.map(thumb => thumb.pressed);
  const click = preset => ui.handlers.click({ target: { closest: () => thumbs.find(thumb => thumb.dataset.thumb === String(preset)) } });
  assert.deepEqual(pressed(), ['false', 'false', 'false']);
  click(8);
  assert.equal(form.elements.rating.value, '8');
  assert.deepEqual(pressed(), ['false', 'false', 'true']);
  click(6.5);
  assert.equal(form.elements.rating.value, '6.5', 'another thumb replaces the preset');
  click(6.5);
  assert.equal(form.elements.rating.value, '', 'a second click on the same thumb clears it');
  assert.deepEqual(pressed(), ['false', 'false', 'false']);
  click(8);
  form.elements.rating.value = '7.6';
  ui.handlers.input({ target: { id: 'review-rating' } });
  assert.deepEqual(pressed(), ['false', 'false', 'false'], 'a hand edit leaves the preset behind');
  form.elements.rating.value = '5';
  ui.handlers.input({ target: { id: 'review-rating' } });
  assert.deepEqual(pressed(), ['true', 'false', 'false'], 'typing the preset value selects its thumb');
  form.elements.noRating.checked = true;
  ui.handlers.change({ target: { id: 'review-no-rating', closest: () => null } });
  assert(thumbs.every(thumb => thumb.disabled), '"Nix fuer mich" locks the thumbs');
  assert.equal(form.elements.rating.value, '');
  click(8);
  assert.equal(form.elements.rating.value, '', 'a locked thumb does nothing');
  form.elements.noRating.checked = false;
  ui.handlers.change({ target: { id: 'review-no-rating', closest: () => null } });
  assert(thumbs.every(thumb => !thumb.disabled));

  ui.handlers.change({ target: { id: 'review-binged', checked: true, closest: () => null } });
  assert.equal(form.elements.viewingState.value, 'caught_up');
  ui.handlers.change({ target: { id: 'review-binged', checked: false, closest: () => null } });
  assert.equal(form.elements.viewingState.value, '', 'unticked means "Stand nicht aendern"');
  form.elements.viewingState.value = 'caught_up';
  ui.handlers.change({ target: { id: 'review-viewing-state', closest: () => null } });
  assert.equal(form.elements.binged.checked, true, 'choosing the state in the list ticks the box');
  form.elements.viewingState.value = 'paused';
  ui.handlers.change({ target: { id: 'review-viewing-state', closest: () => null } });
  assert.equal(form.elements.binged.checked, false);

  form.elements.rating.value = '8';
  form.elements.viewingState.value = 'caught_up';
  ui.element('#review-viewing').hidden = false;
  const button = { disabled: false };
  ui.handlers.submit({ preventDefault() {}, target: { id: 'review-form', querySelector: () => button, elements: form.elements } });
  await new Promise(resolve => setImmediate(resolve));
  const saved = sent.find(item => item.path === '/api/reviews').payload;
  assert.deepEqual([saved.rating, saved.status, saved.viewing.state], [8, 'watched', 'caught_up']);
});

test('real review and viewing save handlers preserve all other suggestion cards', async () => {
  for (const formId of ['review-form', 'viewing-form']) {
    const titles = ['one', 'two', 'three'].map(id => ({
      id, title: id, kind: 'tv', genres: [], ratings: {}, caveats: [], viewerStates: [],
      recommendationType: 'continue', overview: 'Fixture.'
    }));
    const fixture = {
      profiles: [{ id: 'profile', name: 'Fixture' }], catalog: titles, reviews: [], viewing: [],
      feedback: [], reservations: [], settings: { providers: [] }, providers: [], moods: {}, integrations: {}
    };
    const requests = [];
    const ui = browser({ fetcher: async (path, init) => {
      const payload = init?.body ? JSON.parse(init.body) : null;
      requests.push({ path, payload });
      return {
        ok: true, headers: { get: () => 'application/json' },
        json: async () => path === '/api/state' ? fixture : path === '/api/recommendations'
          ? { titles, total: 3, engine: 'local' } : { saved: true }
      };
    } });
    runInContext('renderResults=()=>{};renderControls=()=>{};renderHistory=()=>{};renderSettings=()=>{};', ui.context);
    await new Promise(resolve => setImmediate(resolve));
    ui.context.fixture = fixture;
    runInContext("state.result={engine:'local',total:3,titles:fixture.catalog.slice(),context:{profileIds:['profile'],mood:'any',kind:'any',maxRuntime:0,useModel:false}};", ui.context);
    const submit = { disabled: false };
    ui.handlers.submit({ preventDefault() {}, target: {
      id: formId, querySelector: () => submit, elements: {
        profileId: { value: 'profile' }, titleId: { value: 'one' }, rating: { value: '8.5' },
        status: { value: 'watched' }, noRating: { checked: false }, note: { value: '' }, viewingState: { value: '' },
        state: { value: 'watching' }, blocked: { checked: false }, season: { value: '' }, episode: { value: '' }
      }
    } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(submit.disabled, false);
    const ids = runInContext('JSON.stringify(state.result?.titles.map(title=>title?.id))', ui.context);
    assert.equal(ids, '["one","two","three"]', formId);
    assert(requests.filter(request => request.path === '/api/recommendations').every(request =>
      ['reconcile', 'refill'].includes(request.payload?.operation)), 'saving must not generate a whole new selection');
  }
});

test('latest episode keeps the explicitly selected second viewer and dialog drafts during the state reload', async () => {
  const fixture = {
    profiles: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
    catalog: [{ id: 'series', title: 'Fixture', kind: 'tv', tmdbId: 701 }], reviews: [], viewing: [],
    feedback: [], reservations: [], settings: { providers: [] }, providers: [], moods: {}, integrations: {},
    seriesStates: { unknown: 'Unknown', watching: 'Watching', caught_up: 'Caught up' }
  };
  let savedProfile;
  const ui = browser({ fetcher: async (path, init) => ({
    ok: true, headers: { get: () => 'application/json' },
    json: async () => {
      if (path === '/api/state') return fixture;
      savedProfile = JSON.parse(init.body).profileId;
      return { saved: true, episode: { id: 21, season: 0, episode: 2, airDate: '2026-11-12' } };
    }
  }) });
  runInContext('renderResults=()=>{};renderHistory=()=>{};renderSettings=()=>{};', ui.context);
  for (const selector of ['#review-profile', '#viewing-profile', '#viewing-state', '#review-viewing-state']) {
    const select = ui.element(selector);
    let markup = '';
    Object.defineProperty(select, 'innerHTML', {
      get: () => markup,
      set(value) { markup = value; select.value = /<option value="([^"]*)"/.exec(value)?.[1] || ''; }
    });
  }
  await flush();
  const form = ui.element('#viewing-form');
  form.elements = {
    titleId: { value: 'series' }, profileId: ui.element('#viewing-profile'), state: ui.element('#viewing-state'),
    season: { value: '7' }, episode: { value: '8' }, blocked: { checked: true }
  };
  const submit = { disabled: false };
  form.querySelector = () => submit;
  form.elements.profileId.value = 'two';
  form.elements.state.value = 'watching';
  await runInContext('saveLatestEpisode()', ui.context);
  assert.equal(savedProfile, 'two');
  assert.equal(form.elements.profileId.value, 'two');
  assert.equal(form.elements.state.value, 'caught_up');
  assert.deepEqual([form.elements.season.value, form.elements.episode.value], [0, 2]);
  assert.equal(form.elements.blocked.checked, true, 'unrelated drafts remain unsaved and intact');
  assert.match(ui.element('#viewing-latest-result').textContent, /Direkt gespeichert/);
  assert.equal(submit.disabled, false);
});

test('an exhausted selection offers a fresh start while a failed or partial one keeps its retry', () => {
  const ui = browser();
  const markup = (slot, others) => {
    ui.context.args = [2, slot, others];
    return runInContext('missingCardMarkup(...args)', ui.context);
  };
  assert.match(markup({ error: 'Ihr habt alle gesehen.' }, false), /data-restart-selection/);
  assert.doesNotMatch(markup({ error: 'Ihr habt alle gesehen.' }, false), /data-retry-slot/);
  assert.match(markup({ error: 'Fixture failure', failed: true }, false), /data-retry-slot="2"/);
  assert.match(markup({ error: 'Kein weiterer Titel.' }, true), /data-retry-slot="2"/);
  assert.doesNotMatch(markup({ loading: true }, false), /<button/);
});

test('history lists a fading "eher nicht" and a veto with their own undo, but not an expired one', () => {
  const ui = browser();
  const day = 86400000;
  ui.context.fixture = {
    profiles: [{ id: 'one', name: 'One' }],
    catalog: ['Alpha', 'Beta', 'Gamma'].map((name, index) => ({ id: `t${index}`, title: name, kind: 'tv' })),
    viewing: [{ profileId: 'one', titleId: 't1', state: 'unknown', season: null, episode: null, blocked: true }],
    feedback: [
      { profileId: 'one', titleId: 't0', interested: false, skippedDay: null, leaningAt: new Date(Date.now() - day).toISOString() },
      { profileId: 'one', titleId: 't2', interested: false, skippedDay: null, leaningAt: new Date(Date.now() - 57 * day).toISOString() }
    ],
    reservations: [], today: '2026-11-12', seriesStates: { unknown: 'Stand unbekannt' }
  };
  runInContext('state.data=fixture;renderViewingList();', ui.context);
  const html = ui.element('#viewing-list').innerHTML;
  assert.match(html, /Alpha/);
  assert.match(html, /Eher nicht \(bis \d/);
  assert.equal([...html.matchAll(/data-reaction="undo_leaning_away"/g)].length, 1);
  assert.equal([...html.matchAll(/data-reaction="undo_veto"/g)].length, 1);
  assert.doesNotMatch(html, /Gamma/);
});

test('model settings and results do not claim a specific model version', () => {
  const ui = browser();
  ui.context.fixture = {
    profiles: [{ id: 'p', name: 'Person' }], integrations: { decision: true, decisionAuth: 'api-key' }, reviews: []
  };
  const root = ui.element('#results');
  root.querySelector = () => null;
  root.replaceChildren = () => {};
  root.append = () => {};
  ui.context.document.createElement = () => ({ content: { firstElementChild: {} } });
  runInContext(`
    state.data = fixture;
    renderSettings();
    state.result = { engine: 'microsoft-decision-1', total: 0, titles: [] };
    renderResults();
  `, ui.context);
  assert.match(ui.element('#integration-list').innerHTML, /Microsoft Decision/);
  assert.match(ui.element('#results-meta').textContent, /^Microsoft Decision \//);
  runInContext("state.result.engine = 'local'; renderResults();", ui.context);
  assert.match(ui.element('#results-meta').textContent, /^Lokaler Inhaltsvergleich \//);
});

test('series state names are self-explanatory, the rating dialog drops the redundant unknown option and cards hide empty progress', () => {
  const ui = browser();
  ui.context.fixture = {
    profiles: [{ id: 'p', name: 'Person' }], settings: { providers: [] }, providers: [], moods: {}, integrations: {},
    reviews: [], feedback: [], seriesStates: SERIES_STATES
  };
  runInContext('state.data=fixture;state.profileIds=new Set(["p"]);renderControls();', ui.context);
  const reviewOptions = ui.element('#review-viewing-state').innerHTML;
  assert.match(reviewOptions, /^<option value="">Stand nicht aendern<\/option>/);
  assert.doesNotMatch(reviewOptions, /value="unknown"/);
  assert.match(reviewOptions, /Pausiert, kommt vielleicht wieder/);
  assert.match(reviewOptions, /Alle Folgen gesehen \(aktuell\)/);
  assert.match(ui.element('#viewing-state').innerHTML, /value="unknown">Stand unbekannt</);
  const card = state => {
    ui.context.subject = {
      id: 'x', title: 'Show', kind: 'tv', lane: 'Bester Treffer', ratings: {}, caveats: [], reason: 'Fixture.', genres: [],
      availability: null, viewerStates: [{ profileId: 'p', state, season: null, episode: null, blocked: false }]
    };
    return runInContext('cardMarkup(subject, 0)', ui.context);
  };
  assert.doesNotMatch(card('unknown'), /viewing-caption/);
  assert.match(card('watching'), /Person: Schauen wir gerade/);
});

test('history sorts both ways with decimal scores, missing ratings last and profile filtering', () => {
  const ui = browser();
  ui.context.fixture = {
    profiles: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
    catalog: ['Alpha', 'Beta', 'Delta', 'Zulu'].map((title, index) => ({ id: String(index), title, kind: 'movie', year: 2020 })),
    reviews: [
      { profileId: 'one', titleId: '0', rating: 9.1, updatedAt: '2026-01-01T10:00:00Z' },
      { profileId: 'one', titleId: '1', rating: 6.4, updatedAt: '2026-01-02T10:00:00Z' },
      { profileId: 'two', titleId: '0', rating: 8.7, updatedAt: '2026-01-03T10:00:00Z' },
      { profileId: 'one', titleId: '3', rating: null, updatedAt: '2026-01-04T10:00:00Z' },
      { profileId: 'one', titleId: '2', rating: 6.4, updatedAt: '2026-01-05T10:00:00Z' }
    ]
  };
  runInContext('state.data = fixture;', ui.context);
  const orders = {
    'date-desc': ['2:one', '3:one', '0:two', '1:one', '0:one'],
    'date-asc': ['0:one', '1:one', '0:two', '3:one', '2:one'],
    'name-asc': ['0:two', '0:one', '1:one', '2:one', '3:one'],
    'name-desc': ['3:one', '2:one', '1:one', '0:two', '0:one'],
    'rating-desc': ['0:one', '0:two', '1:one', '2:one', '3:one'],
    'rating-asc': ['1:one', '2:one', '0:two', '0:one', '3:one']
  };
  const renderedIds = () => [...ui.element('#history-list').innerHTML.matchAll(/data-review="([^"]+)" data-profile="([^"]+)"/g)]
    .map(match => `${match[1]}:${match[2]}`);
  for (const [sort, expected] of Object.entries(orders)) {
    ui.element('#history-sort').value = sort;
    runInContext('renderHistory();', ui.context);
    assert.deepEqual(renderedIds(), expected, sort);
  }
  ui.element('#history-profile').value = 'two';
  runInContext('renderHistory();', ui.context);
  assert.deepEqual(renderedIds(), ['0:two']);
  assert.match(ui.element('#history-list').innerHTML, /03\.01\.2026, 11:00/);
  assert.equal(ui.context.fixture.reviews[0].titleId, '0', 'rendering does not reorder stored reviews');
});

test('success notices expire at five seconds and replacements restart the timer', () => {
  const ui = browser();
  runInContext("notice('Saved');", ui.context);
  ui.advance(4999);
  assert.equal(ui.element('#notice').hidden, false);
  ui.advance(1);
  assert.equal(ui.element('#notice').hidden, true);
  runInContext("notice('First');", ui.context);
  ui.advance(2500);
  runInContext("notice('Replacement');", ui.context);
  ui.advance(2500);
  assert.equal(ui.element('#notice').hidden, false);
  ui.advance(2500);
  assert.equal(ui.element('#notice').hidden, true);
});

test('a reservation stays visible and editable in history without a grade or tracked progress', () => {
  const ui = browser();
  ui.context.fixture = {
    profiles: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }, { id: 'three', name: 'Guest' }],
    catalog: [{ id: 'series', title: 'Shared fixture', kind: 'tv' }], viewing: [], feedback: [],
    reservations: [{ titleId: 'series', profileIds: ['one', 'two'] }]
  };
  runInContext('state.data=fixture;renderViewingList();', ui.context);
  assert.equal(ui.element('#viewing-section').hidden, false);
  assert.match(ui.element('#viewing-list').innerHTML, /Gemeinsam reserviert: One, Two/);
  assert.match(ui.element('#viewing-list').innerHTML, /data-viewing-title="series"/);
  ui.element('#history-profile').value = 'three';
  runInContext('renderViewingList();', ui.context);
  assert.equal(ui.element('#viewing-section').hidden, true);
});

test('an error replacing a success is never hidden by its old timer', () => {
  const ui = browser();
  runInContext("notice('Saved');", ui.context);
  ui.advance(1000);
  runInContext("notice('Failed', true);", ui.context);
  ui.advance(60000);
  assert.equal(ui.element('#notice').hidden, false);
  assert.equal(ui.element('#notice').textContent, 'Failed');
});

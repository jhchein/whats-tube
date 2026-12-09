const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const number = value => value.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const kindLabel = kind => kind === 'tv' ? 'Serie' : 'Film';
const state = {
  data: null, profileIds: new Set(), mood: 'any', genreFilter: {}, avoidContent: new Set(), result: null, excluded: [], search: [], tab: 'tonight',
  searchSelectedId: null, searchProfileId: null, searchExpanded: false, searchReviewBusy: false, searchQuery: '',
  undo: null, noAsk: null, reactionBusy: false, slateRevision: 0, refillActive: false, refillQueued: false,
  shownIds: new Set(), slotStates: [], latestBusy: false,
  potMood: 'any', potMaxRuntime: 0, potKind: 'any', potNogos: new Set(), potNote: '',
  potSearch: [], potSearchQuery: '', potBusy: false, potEval: null, potStageOpen: false, potReflexOpen: false, potShuffling: false
};
const renderedCards = new WeakMap();
const LEANING_MS = 56 * 86400000;
const leaningActive = at => {
  const age = Date.now() - Date.parse(at);
  return Number.isFinite(age) && age >= 0 && age < LEANING_MS;
};
const statusLabels = { Ended: 'Beendet', Canceled: 'Abgesetzt', 'Returning Series': 'Laeuft noch', 'In Production': 'In Produktion' };
const genreLabels = Object.fromEntries([...document.querySelectorAll('#manual-genres option')].map(option => [option.value, option.textContent]));
let providerSave = Promise.resolve();
let savingProviders = false;
let requestVersion = 0;
let searchRequestVersion = 0;
let potSuggestVersion = 0;
let potSuggestTimer;
let noticeTimer;

function notice(message, error = false) {
  clearTimeout(noticeTimer);
  const element = $('#notice');
  (document.querySelector('dialog[open]') || document.body).append(element);
  element.textContent = message;
  element.classList.toggle('error', error);
  element.setAttribute('role', error ? 'alert' : 'status');
  element.hidden = false;
  if (!error) noticeTimer = setTimeout(() => { element.hidden = true; }, 5000);
}

async function api(path, { method = 'GET', data } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method, ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    });
  } catch {
    throw new Error('Der lokale Server ist nicht erreichbar. Bitte den Server starten und die Seite neu laden.');
  }
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('Der Server hat keine gueltige API-Antwort geliefert.');
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Anfrage fehlgeschlagen: HTTP ${response.status}.`);
  return payload;
}

async function run(action) {
  clearTimeout(noticeTimer);
  $('#notice').hidden = true;
  try { await action(); } catch (error) { notice(error.message, true); }
}

function showTab(tab) {
  state.tab = tab;
  for (const name of ['tonight', 'pot', 'history', 'settings']) $(`#${name}-panel`).hidden = name !== tab;
  document.querySelectorAll('.nav-tab').forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
}

async function load(initial = false) {
  state.data = await api('/api/state');
  if (initial) state.profileIds = new Set(state.data.profiles.map(profile => profile.id));
  renderControls();
  renderPot();
  renderHistory();
  renderWatchlist();
  renderSettings();
  if (state.searchQuery) renderSearch();
}

// TMDB reports Prime Video for Germany as 9, the chip uses 119 (same list as the server).
const PROVIDER_ALIASES = { 119: [9] };

function providerChips() {
  const logos = new Map();
  for (const title of state.data.catalog || []) {
    for (const provider of title.availability?.providers || []) if (provider.logo && !logos.has(provider.id)) logos.set(provider.id, provider.logo);
  }
  return state.data.providers.map(provider => {
    const logo = safeLink([provider.id, ...(PROVIDER_ALIASES[provider.id] || [])].map(id => logos.get(id)).find(Boolean), 'image.tmdb.org');
    return `<button class="chip" data-provider="${provider.id}" ${savingProviders ? 'disabled' : ''} aria-pressed="${state.data.settings.providers.includes(provider.id)}">${logo ? `<img class="chip-logo" src="${logo}" alt="" loading="lazy">` : ''}${escape(provider.name)}</button>`;
  }).join('');
}

const OCCASIONS = {
  cooking: { label: 'Nebenbei beim Kochen', text: 'Serie, bis 45 Minuten pro Folge, ohne Horror, Thriller und Krieg.', kind: 'tv', maxRuntime: 45, not: ['horror', 'thriller', 'war'] },
  family: { label: 'Familienabend', text: 'Familie als Genre, FSK bis 12.', maxFsk: 12, must: ['family'] },
  date: { label: 'Date-Abend', text: 'Ein Film bis 2 Stunden, ab 6,5 bewertet, ohne Horror und Krieg.', kind: 'movie', maxRuntime: 120, minRating: 6.5, not: ['horror', 'war'] },
  scary: { label: 'Gruselabend', text: 'Ein Horrorfilm, ab 6,0 bewertet.', kind: 'movie', must: ['horror'], minRating: 6 },
  gentle: { label: 'Gewaltfrei', text: 'FSK bis 12, ohne Gewalt- und Sex-Stichworte, ohne Horror, Thriller, Krimi und Krieg.', maxFsk: 12, avoid: ['violence', 'sex'], not: ['horror', 'thriller', 'crime', 'war'] },
  sleep: { label: 'Vor dem Einschlafen', text: 'Bis 30 Minuten, ohne Horror, Thriller, Krimi und Action.', maxRuntime: 30, not: ['horror', 'thriller', 'crime', 'action'] }
};
const GENRE_MODE_LABELS = { must: 'unbedingt', not: 'nicht', '': 'egal' };

function filterContext() {
  const genres = mode => Object.keys(state.genreFilter).filter(key => state.genreFilter[key] === mode);
  return {
    mustGenres: genres('must'), avoidGenres: genres('not'), avoidContent: [...state.avoidContent],
    minRating: Number($('#min-rating').value) || 0, language: $('#language').value || 'any',
    maxCertification: Number($('#max-fsk').value) || 0,
    endedOnly: Boolean($('#ended-only').checked), showSeen: Boolean($('#show-seen').checked)
  };
}

function resetFilters() {
  state.genreFilter = {};
  state.avoidContent = new Set();
  const values = { '#kind': 'any', '#max-runtime': '0', '#min-year': '0', '#min-rating': '0', '#language': 'any', '#max-fsk': '0' };
  for (const [selector, value] of Object.entries(values)) $(selector).value = value;
  $('#ended-only').checked = false;
  $('#show-seen').checked = false;
}

function applyOccasion(id) {
  const occasion = OCCASIONS[id];
  resetFilters();
  if (occasion.kind) $('#kind').value = occasion.kind;
  if (occasion.maxRuntime) $('#max-runtime').value = String(occasion.maxRuntime);
  if (occasion.minRating) $('#min-rating').value = String(occasion.minRating);
  if (occasion.maxFsk) $('#max-fsk').value = String(occasion.maxFsk);
  for (const key of occasion.must || []) state.genreFilter[key] = 'must';
  for (const key of occasion.not || []) state.genreFilter[key] = 'not';
  state.avoidContent = new Set(occasion.avoid || []);
  renderControls();
  $('#occasion-hint').textContent = `${occasion.label}: ${occasion.text}`;
  invalidate();
}

function renderFilters() {
  const filters = state.data.filters;
  if (!filters) return;
  $('#occasion-options').innerHTML = Object.entries(OCCASIONS).map(([id, occasion]) =>
    `<button class="chip" data-occasion="${id}">${escape(occasion.label)}</button>`).join('');
  $('#genre-options').innerHTML = Object.entries(filters.genres).map(([key, label]) => {
    const mode = state.genreFilter[key] || '';
    return `<button class="chip genre-chip" data-genre="${key}" data-mode="${mode}" aria-label="${escape(label)}: ${GENRE_MODE_LABELS[mode]}">${mode === 'must' ? '\u2713 ' : mode === 'not' ? '\u2715 ' : ''}${escape(label)}</button>`;
  }).join('');
  $('#content-options').innerHTML = Object.entries(filters.content).map(([key, label]) =>
    `<button class="chip" data-content="${key}" aria-pressed="${state.avoidContent.has(key)}">${escape(label)}</button>`).join('');
}

function renderControls() {
  const { profiles, settings, providers, moods, integrations, reviews } = state.data;
  const dialogSelections = ['#review-profile', '#viewing-profile', '#viewing-state', '#review-viewing-state']
    .map(selector => [selector, $(selector).value]);
  $('#viewer-options').innerHTML = profiles.map((profile, index) => `<button class="chip" data-viewer="${escape(profile.id)}" aria-pressed="${state.profileIds.has(profile.id)}"><span class="viewer-avatar" aria-hidden="true">${escape(profile.name.slice(0, 1).toUpperCase() || index + 1)}</span>${escape(profile.name)}</button>`).join('') +
    '<button class="chip add-profile" id="profile-add" aria-label="Profil hinzufuegen">+</button>';
  $('#mood-options').innerHTML = Object.entries(moods).map(([id, mood]) => `<button class="chip" data-mood="${id}" aria-pressed="${state.mood === id}">${escape(mood.label)}</button>`).join('');
  $('#mood-hint').textContent = moods[state.mood]?.description || '';
  renderFilters();
  $('#provider-options').innerHTML = providerChips();
  $('#provider-hint').textContent = settings.providers.length
    ? integrations.tmdb ? 'Nur aktuell bestaetigte Abo-Titel. Leihen und Kaufen sind ausgeschlossen.' : 'Fuer diesen Filter fehlt der TMDB-Zugang. Ohne Live-Daten gibt es keine bestaetigten Abo-Treffer.'
    : 'Keine Auswahl bedeutet: ohne Verfuegbarkeitsfilter. Eine Abo-Verfuegbarkeit wird dann nicht vorausgesetzt.';
  $('#use-model').disabled = !integrations.decision;
  $('#use-model').checked = Boolean(integrations.decision) && (settings.useModel ?? true);
  $('#model-hint').textContent = integrations.decision
    ? 'Standardmaessig aktiv, wenn eingerichtet (Einstellung wird gemerkt). Sendet Beschreibungen, Bewertungen, Notizen, Serienstaende und Interessen der gewaehlten Profile an euer Foundry-Deployment. Profilnamen bleiben lokal.'
    : integrations.decisionPartial ? 'Modellkonfiguration unvollstaendig. Endpoint, Deployment und der gewaehlte Zugang werden benoetigt.' : 'Noch kein Modellzugang eingerichtet. Die lokale Empfehlung funktioniert ohne Cloud.';
  $('#source-note').textContent = integrations.tmdb
    ? 'Live-Metadaten von TMDB. Abo-Daten von JustWatch fuer Deutschland. Verfuegbarkeit vor dem Start beim Anbieter pruefen.'
    : 'Startkatalog statt Live-Daten. Beschreibungen und Laufzeiten sind redaktionelle Starthilfen. Externe Ratings und aktuelle Streamingverfuegbarkeit fehlen noch.';
  $('#search-hint').textContent = integrations.tmdb ? 'Live-Suche mit TMDB. Titel lassen sich anschliessend fuer jedes Profil bewerten.' : 'Ohne TMDB wird nur der lokale Katalog durchsucht. Weitere Titel kannst du selbst anlegen.';
  $('#history-count').textContent = reviews.length;
  $('#pot-count').textContent = state.data.pot?.active?.length || 0;
  $('#attribution').innerHTML = integrations.tmdb
    ? 'Metadaten: <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">TMDB</a>. Streamingdaten: <a href="https://www.justwatch.com/" target="_blank" rel="noreferrer">JustWatch</a>. This product uses the TMDB API but is not endorsed or certified by TMDB.'
    : 'Eure Historie bleibt lokal.';
  $('#review-profile').innerHTML = profiles.map(profile => `<option value="${escape(profile.id)}">${escape(profile.name)}</option>`).join('');
  $('#viewing-profile').innerHTML = profiles.map(profile => `<option value="${escape(profile.id)}">${escape(profile.name)}</option>`).join('');
  const states = Object.entries(state.data.seriesStates || {}).map(([value, label]) => `<option value="${value}">${escape(label)}</option>`).join('');
  $('#viewing-state').innerHTML = states;
  $('#review-viewing-state').innerHTML = '<option value="">Stand nicht aendern</option>' + Object.entries(state.data.seriesStates || {})
    .filter(([value]) => value !== 'unknown').map(([value, label]) => `<option value="${value}">${escape(label)}</option>`).join('');
  for (const [selector, value] of dialogSelections) if (value) $(selector).value = value;
  const filter = $('#history-profile').value;
  $('#history-profile').innerHTML = '<option value="">Alle Profile</option>' + profiles.map(profile => `<option value="${escape(profile.id)}">${escape(profile.name)}</option>`).join('');
  $('#history-profile').value = filter;
}

function renderHistory() {
  const filter = $('#history-profile').value;
  const sort = $('#history-sort').value;
  const titles = new Map(state.data.catalog.map(title => [title.id, title]));
  const reviews = state.data.reviews.filter(review => !filter || review.profileId === filter);
  const compareNames = (a, b) => titles.get(a.titleId).title.localeCompare(titles.get(b.titleId).title, 'de', { sensitivity: 'base', numeric: true });
  reviews.sort((a, b) => {
    let order;
    if (sort.startsWith('rating-')) {
      if (a.rating === null || b.rating === null) {
        if (a.rating !== b.rating) return a.rating === null ? 1 : -1;
        order = 0;
      } else order = a.rating - b.rating;
    } else if (sort.startsWith('name-')) order = compareNames(a, b);
    else order = Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
    return (sort.endsWith('-desc') ? -order : order) || compareNames(a, b) || b.updatedAt.localeCompare(a.updatedAt);
  });
  $('#history-list').innerHTML = reviews.length ? reviews.map(review => {
    const title = titles.get(review.titleId);
    const profile = state.data.profiles.find(profile => profile.id === review.profileId);
    const date = new Date(review.updatedAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' });
    const viewing = viewingFor(title.id, profile.id);
    return `<article class="history-row"><div><h3>${escape(title.title)}</h3><p>${kindLabel(title.kind)} ${title.year || ''}${review.status === 'abandoned' ? ' &middot; Abgebrochen' : ''}</p>${title.kind === 'tv' || viewing.blocked ? `<p>${escape(viewingLabel(viewing))}</p>` : ''}<p><time datetime="${escape(review.updatedAt)}" title="Zuletzt bewertet oder bearbeitet">${escape(date)}</time></p>${review.note ? `<p>${escape(review.note)}</p>` : ''}</div><span class="review-score">${review.rating === null ? '&mdash;' : number(review.rating)} <small>/ 10</small></span><span class="review-person">${escape(profile.name)}</span><div class="history-actions"><button class="text-button" data-review="${escape(title.id)}" data-profile="${escape(profile.id)}">Bearbeiten</button><button class="text-button" data-viewing-title="${escape(title.id)}" data-viewing-profile="${escape(profile.id)}">${title.kind === 'tv' ? 'Serienstand' : 'Vorschlagsoptionen'}</button></div></article>`;
  }).join('') : '<div class="empty-state"><h3>Noch ist alles offen.</h3><p>Oben einen Titel suchen oder selbst anlegen und die erste Bewertung abgeben.</p></div>';
  renderViewingList();
}

function viewingFor(titleId, profileId) {
  return (state.data.viewing || []).find(item => item.titleId === titleId && item.profileId === profileId) ||
    { titleId, profileId, state: 'unknown', season: null, episode: null, blocked: false };
}

function viewingLabel(viewing) {
  const label = state.data.seriesStates?.[viewing.state] || 'Stand offen';
  return `${viewing.blocked ? 'Nicht mehr vorschlagen / ' : ''}${label}${viewing.season !== null ? ` / bis Staffel ${viewing.season}` : ''}${viewing.episode !== null ? `, Folge ${viewing.episode}` : ''}`;
}

function renderViewingList() {
  const profileFilter = $('#history-profile').value;
  const entries = new Map();
  for (const item of state.data.viewing || []) {
    if (item.blocked || item.state !== 'unknown' || item.season !== null) entries.set(`${item.profileId}:${item.titleId}`, item);
  }
  for (const item of state.data.feedback || []) {
    if (item.skippedDay === state.data.today || leaningActive(item.leaningAt)) {
      entries.set(`${item.profileId}:${item.titleId}`, { ...viewingFor(item.titleId, item.profileId), ...item });
    }
  }
  const items = [...entries.values()].filter(item => !profileFilter || item.profileId === profileFilter);
  const reservations = (state.data.reservations || []).filter(item => !profileFilter || item.profileIds.includes(profileFilter));
  const shared = reservations.map(item => {
    const title = state.data.catalog.find(title => title.id === item.titleId);
    const names = item.profileIds.map(id => state.data.profiles.find(profile => profile.id === id).name).join(', ');
    return `<article class="viewing-entry reservation-entry"><div><h3>${escape(title.title)}</h3><p>Gemeinsam reserviert: ${escape(names)}</p></div><button class="text-button" data-viewing-title="${escape(title.id)}">Reservierung bearbeiten</button></article>`;
  }).join('');
  $('#viewing-section').hidden = !items.length && !reservations.length;
  $('#viewing-list').innerHTML = shared + items.map(item => {
    const title = state.data.catalog.find(title => title.id === item.titleId);
    const profile = state.data.profiles.find(profile => profile.id === item.profileId);
    return `<article class="viewing-entry"><div><h3>${escape(title.title)}</h3><p>${escape(profile.name)}${title.kind === 'tv' || item.blocked ? ` &middot; ${escape(viewingLabel(item))}` : ''}${item.skippedDay === state.data.today ? ' &middot; Heute zurueckgestellt' : ''}${leaningActive(item.leaningAt) ? ` &middot; Eher nicht (bis ${escape(new Date(Date.parse(item.leaningAt) + LEANING_MS).toLocaleDateString('de-DE'))})` : ''}</p></div><div class="history-actions"><button class="text-button" data-viewing-title="${escape(title.id)}" data-viewing-profile="${escape(profile.id)}">Stand / Veto bearbeiten</button>${item.blocked ? `<button class="text-button" data-reaction="undo_veto" data-title-id="${escape(title.id)}" data-profile-id="${escape(profile.id)}">Wieder zulassen</button>` : ''}${leaningActive(item.leaningAt) ? `<button class="text-button" data-reaction="undo_leaning_away" data-title-id="${escape(title.id)}" data-profile-id="${escape(profile.id)}">Eher nicht entfernen</button>` : ''}${item.skippedDay === state.data.today ? `<button class="text-button" data-reaction="undo_today" data-title-id="${escape(title.id)}" data-profile-id="${escape(profile.id)}">Heute wieder zulassen</button>` : ''}</div></article>`;
  }).join('');
}

function renderSettings() {
  $('#profile-list').innerHTML = state.data.profiles.map(profile => `<div class="profile-item"><span>${escape(profile.name)}</span><button class="text-button" data-profile-edit="${escape(profile.id)}">Umbenennen</button></div>`).join('');
  const { integrations } = state.data;
  const items = [['SQLite', true, 'Lokal aktiv'], ['TMDB / JustWatch', integrations.tmdb, 'Live-Metadaten und Abos'], ['OMDb', integrations.omdb, 'IMDb und Rotten Tomatoes'], ['Microsoft Decision', integrations.decision, integrations.decisionAuth === 'azure-cli' ? 'Optionales Modellranking / Entra via Azure CLI' : 'Optionales Modellranking / API-Key']];
  $('#integration-list').innerHTML = items.map(([name, active, description]) => `<div class="integration-item"><div><strong>${name}</strong><p class="field-hint">${description}</p></div><span class="${active ? 'connected' : ''}">${active ? 'Eingerichtet' : 'Nicht eingerichtet'}</span></div>`).join('');
}

function safeLink(value, hostname) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === hostname ? escape(url.href) : null;
  } catch { return null; }
}

function providerLogos(availability) {
  const mine = new Set((state.data.settings?.providers || []).flatMap(id => [id, ...(PROVIDER_ALIASES[id] || [])]));
  return [...(availability?.providers || [])].sort((a, b) => mine.has(b.id) - mine.has(a.id)).map(provider => {
    const logo = safeLink(provider.logo, 'image.tmdb.org');
    return logo
      ? `<img class="provider-logo${mine.has(provider.id) ? '' : ' provider-other'}" src="${logo}" alt="${escape(provider.name)}" title="${escape(provider.name)}" loading="lazy">`
      : `<span class="provider-name">${escape(provider.name)}</span>`;
  }).join('');
}

function trailerLink(title) {
  if (!/^[\w-]{11}$/.test(title.trailer?.key || '')) return '';
  const language = title.trailer.language && title.trailer.language !== 'de' ? ` (${escape(title.trailer.language.toUpperCase())})` : '';
  return `<a class="trailer-link" href="https://www.youtube.com/watch?v=${title.trailer.key}" target="_blank" rel="noreferrer noopener">Trailer ansehen${language} &#8599;</a>`;
}

function renderResults() {
  const result = state.result;
  $('#other-three').hidden = !result?.titles.length;
  $('#reaction-scope').hidden = !result?.titles.length;
  $('#feedback-undo').hidden = !state.undo;
  if (state.undo) $('#feedback-undo span').textContent = undoText(state.undo);
  if (!result) {
    $('#results-meta').textContent = '';
    $('#results-timing').textContent = '';
    $('#results').innerHTML = '<div class="empty-state"><span class="empty-symbol" aria-hidden="true">&#9654;</span><h3>Euer naechster Lieblingsabend wartet.</h3><p>Oben kurz einstimmen, dann drei Vorschlaege entdecken.</p></div>';
    return;
  }
  $('#results-meta').textContent = `${result.engine === 'local' ? 'Lokaler Inhaltsvergleich' : 'Microsoft Decision'} / ${result.total} passende Optionen. ${state.data.reviews.length ? 'Noten, Serienstand und Interesse bleiben getrennt.' : 'Noch ohne persoenliche Bewertungen. Ein Anfang, keine sichere Geschmacksprognose.'}${result.warnings?.length ? ` Hinweis: ${result.warnings.join(' ')}` : ''}`;
  $('#other-three').hidden = false;
  const timing = result.timings;
  $('#results-timing').textContent = timing
    ? `Gemessen: Katalog ${(timing.catalogMs / 1000).toFixed(1)} s / Ratings ${(timing.ratingsMs / 1000).toFixed(1)} s / Zugang ${(timing.authMs / 1000).toFixed(1)} s / Modell ${(timing.modelMs / 1000).toFixed(1)} s / Gesamt ${(timing.totalMs / 1000).toFixed(1)} s. ${timing.catalogRequests} Katalogabfragen.`
    : '';
  const root = $('#results');
  if (!root.querySelector('[data-slot]')) root.replaceChildren();
  for (let index = 0; index < 3; index += 1) {
    const title = result.titles[index];
    const slot = state.slotStates[index] || { loading: false, error: result.message || 'Keine weitere passende Option vorhanden.' };
    const markup = title ? cardMarkup(title, index) : missingCardMarkup(index, slot, result.titles.some(Boolean));
    const existing = root.querySelector(`[data-slot="${index}"]`);
    if (existing && renderedCards.get(existing) === markup) continue;
    const template = document.createElement('template');
    template.innerHTML = markup;
    const next = template.content.firstElementChild;
    renderedCards.set(next, markup);
    if (existing) existing.replaceWith(next);
    else root.append(next);
  }
}

function profileNames(profileIds) {
  return profileIds.map(id => state.data.profiles.find(profile => profile.id === id)?.name || 'Profil').join(', ');
}

// "uns" when everybody wants it, otherwise the names.
function interestLabel(profileIds) {
  const names = profileIds.map(id => state.data.profiles.find(profile => profile.id === id)?.name || 'Profil');
  if (state.data.profiles.length > 1 && profileIds.length === state.data.profiles.length) return 'uns';
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} und ${names.at(-1)}` : names[0];
}

function renderWatchlist() {
  const entries = state.data.watchlist || [];
  $('#watchlist-section').hidden = !entries.length;
  $('#watchlist').innerHTML = entries.map(entry => {
    const title = state.data.catalog.find(item => item.id === entry.titleId);
    const poster = safeLink(title.poster, 'image.tmdb.org');
    const logos = providerLogos(title.availability);
    const ids = entry.profileIds.map(escape).join(',');
    return `<article class="watch-entry"><div class="watch-poster">${poster ? `<img src="${poster}" alt="" loading="lazy">` : `<span aria-hidden="true">${escape(title.title.slice(0, 1))}</span>`}</div><div class="watch-body"><h3>${escape(title.title)}</h3><p>${kindLabel(title.kind)} &middot; ${title.year || 'Jahr offen'} &middot; Interessiert: ${escape(interestLabel(entry.profileIds))}</p><p class="field-hint watch-providers">${logos ? `Abo: <span class="provider-row">${logos}</span>` : 'Abo-Verfuegbarkeit noch offen'}</p>${trailerLink(title) ? `<p class="trailer">${trailerLink(title)}</p>` : ''}</div><div class="watch-actions"><button class="secondary-button" data-watch-now="${escape(title.id)}" data-profile-ids="${ids}">Jetzt schauen</button><button class="secondary-button" data-pot-add="${escape(title.id)}">+ Topf</button><button class="text-button" data-reaction="undo_interest" data-title-id="${escape(title.id)}" data-profile-ids="${ids}">Entfernen</button></div></article>`;
  }).join('');
}

function undoText(undo) {
  const names = profileNames(undo.profileIds);
  if (undo.kind === 'veto') return `"${undo.card.title}" wird nicht mehr vorgeschlagen (${names}).`;
  if (undo.kind === 'leaning_away') return `"${undo.card.title}": eher nicht (${names}), 8 Wochen lang.`;
  return `"${undo.card.title}" fuer heute zurueckgestellt.`;
}

function factsLine(title) {
  const genres = title.genreNames?.length ? title.genreNames : (title.genres || []).map(genre => genreLabels[genre] || genre);
  const parts = [genres.join(', ')];
  if (Number.isInteger(title.certification)) parts.push(`FSK ${title.certification}`);
  const flags = (title.contentFlags || []).map(flag => state.data?.filters?.content?.[flag] || flag);
  if (flags.length) parts.push(`Stichworte: ${flags.join(', ')}`);
  if (title.kind === 'tv') {
    if (statusLabels[title.status]) parts.push(statusLabels[title.status]);
    if (title.seasons) parts.push(`${title.seasons} ${title.seasons === 1 ? 'Staffel' : 'Staffeln'}`);
    if (title.episodes) parts.push(`${title.episodes} Folgen`);
    if (title.year && title.lastYear && title.lastYear !== title.year && ['Ended', 'Canceled'].includes(title.status)) parts.push(`${title.year}-${title.lastYear}`);
  }
  return parts.filter(Boolean).join(' \u00b7 ');
}

function actionsMarkup(title, interested) {
  const id = escape(title.id);
  const open = state.noAsk?.titleId === title.id;
  const row = `<div class="recommendation-actions"><button class="secondary-button" data-reaction="${interested ? 'undo_interest' : 'interested'}" data-title-id="${id}">${interested ? 'Interessiert mich ✓' : 'Interessiert mich'}</button><button class="secondary-button" data-no-open data-title-id="${id}" aria-expanded="${open}">Nein ...</button></div>`;
  if (!open) return row;
  const reaction = state.noAsk.reaction;
  if (!reaction) {
    const option = (value, label, caption) => `<button class="secondary-button no-option" data-no-how="${value}" data-title-id="${id}"><span>${label}</span><small>${caption}</small></button>`;
    return `${row}<div class="no-choice" role="group" aria-label="Wie soll das Nein gelten?">${option('not_today', 'Heute Abend nicht', 'Nur heute, sonst bleibt alles wie es ist')}${option('leaning_away', 'Eher nicht', '8 Wochen weg, Aehnliches seltener')}${option('veto', 'Nicht mehr', 'Dauerhaft, jederzeit rueckgaengig')}<button class="text-button" data-no-cancel>Abbrechen</button></div>`;
  }
  const chosen = state.data.profiles.filter(profile => state.profileIds.has(profile.id));
  const button = (label, ids) => `<button class="secondary-button" data-reaction="${reaction}" data-title-id="${id}" data-profile-ids="${ids.map(escape).join(',')}">${escape(label)}</button>`;
  return `${row}<div class="who-choice" role="group" aria-label="Wer sagt das?"><p>${reaction === 'veto' ? 'Wer will das nicht mehr vorgeschlagen bekommen?' : 'Wer sagt hier eher nicht?'}</p>${chosen.map(profile => button(profile.name, [profile.id])).join('')}${button(chosen.length === 2 ? 'Wir beide' : 'Alle', chosen.map(profile => profile.id))}<button class="text-button" data-no-cancel>Abbrechen</button></div>`;
}

function missingCardMarkup(index, slot, otherCardsRemain) {
  const action = slot.loading ? ''
    : otherCardsRemain || slot.failed ? `<button class="secondary-button" data-retry-slot="${index}">Erneut versuchen</button>`
      : '<button class="secondary-button" data-restart-selection>Von vorn beginnen</button>';
  return `<article class="film-card missing-card" data-slot="${index}" aria-busy="${slot.loading}"><h3>${slot.loading ? 'Ersatz wird gesucht ...' : 'Ein freier Platz'}</h3><p>${escape(slot.loading ? 'Die anderen Vorschlaege bleiben erhalten.' : slot.error || 'Keine weitere passende Option vorhanden.')}</p>${action}</article>`;
}

function cardMarkup(title, index) {
    const ratings = [];
    if (typeof title.ratings.imdb === 'number') ratings.push(`IMDb ${number(title.ratings.imdb)} / 10`);
    if (typeof title.ratings.rottenTomatoes === 'number') ratings.push(`RT ${title.ratings.rottenTomatoes}% positiv`);
    if (typeof title.ratings.tmdb === 'number') ratings.push(`TMDB ${number(title.ratings.tmdb)} / 10`);
    const availability = title.availability;
    const watchLink = safeLink(availability?.link, 'www.themoviedb.org');
    const poster = safeLink(title.poster, 'image.tmdb.org');
    const availabilityText = availability
      ? availability.providers.length ? `DE / Stand ${new Date(availability.checkedAt).toLocaleDateString('de-DE')}` : 'Kein Abo-Angebot in DE gemeldet.'
      : 'Verfuegbarkeit noch nicht geprueft';
    const caveats = [...title.caveats, ...(title.ratingsNote ? [title.ratingsNote] : [])];
    const interested = [...state.profileIds].every(profileId => (state.data.feedback || []).some(item => item.titleId === title.id && item.profileId === profileId && item.interested));
    const interestedIds = (state.data.feedback || []).filter(item => item.titleId === title.id && item.interested).map(item => item.profileId);
    const interestNote = interestedIds.length ? `<p class="interest-note">Vorgemerkt: ${escape(interestLabel(interestedIds))}</p>` : '';
    const progress = title.kind === 'tv' ? (title.viewerStates || []).filter(viewer => viewer.state !== 'unknown' || viewer.season !== null || viewer.blocked).map(viewer => {
      const profile = state.data.profiles.find(profile => profile.id === viewer.profileId);
      return `<p class="viewing-caption">${escape(profile?.name || 'Profil')}: ${escape(viewingLabel(viewer))}</p>`;
    }).join('') : '';
    return `<article class="film-card" data-slot="${index}" data-card-id="${escape(title.id)}"><div class="film-art palette-${index + 1}">${poster ? `<img src="${poster}" alt="" loading="lazy">` : `<span class="film-initial" aria-hidden="true">${escape(title.title.split(' ').map(word => word[0]).slice(0, 2).join(''))}</span>`}<span class="film-lane">${escape(title.lane)}</span></div><div class="film-body"><div class="film-meta">${kindLabel(title.kind)} &middot; ${title.year || 'Jahr offen'} &middot; ${title.runtime ? `${title.runtime} Min.${title.kind === 'tv' ? ' / Folge' : ''}` : 'Dauer offen'}</div><h3>${escape(title.title)}</h3>${factsLine(title) ? `<p class="film-facts">${escape(factsLine(title))}</p>` : ''}<p class="film-overview">${escape(title.overview || 'Noch keine Beschreibung vorhanden.')}</p><div class="ratings">${ratings.length ? ratings.map(rating => `<span>${rating}</span>`).join('') : '<span>Externe Ratings noch offen</span>'}</div><p class="fit-label">Warum das passen koennte</p><p class="fit-reason">${escape(title.reason)}</p>${progress}${caveats.map(caveat => `<p class="caveat">${escape(caveat)}</p>`).join('')}<p class="availability">${providerLogos(availability) ? `<span class="provider-row">${providerLogos(availability)}</span>` : ''}${watchLink ? `<a href="${watchLink}" target="_blank" rel="noreferrer">${escape(availabilityText)} &#8599;</a>` : escape(availabilityText)}</p>${trailerLink(title) ? `<p class="trailer">${trailerLink(title)}</p>` : ''}${interestNote}${actionsMarkup(title, interested)}<button class="secondary-button card-action" data-pot-add="${escape(title.id)}">In den Abend-Topf</button><button class="secondary-button card-action" data-review="${escape(title.id)}">Schon gesehen? Bewerten</button><button class="text-button card-viewing" data-viewing-title="${escape(title.id)}">${title.kind === 'tv' ? 'Serienstand / Vorschlagsoptionen' : 'Vorschlagsoptionen'}</button></div></article>`;
}

function invalidate() {
  requestVersion += 1;
  state.excluded = [];
  state.result = null;
  state.undo = null;
  state.noAsk = null;
  state.slateRevision += 1;
  state.refillQueued = false;
  state.shownIds = new Set();
  renderResults();
}

function visibleTitles(result = state.result) {
  return (result?.titles || []).filter(Boolean).map(title => ({
    id: title.id, recommendationType: title.recommendationType, reasonCode: title.reasonCode,
    ...(title.pinned ? { pinned: true } : {})
  }));
}

async function syncSelection() {
  requestVersion += 1;
  const revision = ++state.slateRevision;
  const result = state.result;
  const version = requestVersion;
  if (!result?.context) { renderResults(); return; }
  const data = await api('/api/recommendations', { method: 'POST', data: {
    ...result.context, operation: 'reconcile', visibleTitles: visibleTitles(result)
  } });
  if (state.result !== result || version !== requestVersion || revision !== state.slateRevision) return;
  const updated = new Map(data.titles.map(title => [title.id, title]));
  result.titles = result.titles.map((title, index) => {
    if (!title) return null;
    const next = updated.get(title.id);
    if (!next) {
      state.slotStates[index] = { loading: false, error: null, version: (state.slotStates[index]?.version || 0) + 1 };
      return null;
    }
    return {
      ...title, viewerStates: next.viewerStates, recommendationType: next.recommendationType,
      caveats: [...next.caveats, ...(title.caveats || []).filter(caveat => /^(Moeglicher Geschmackskonflikt|Passt voraussichtlich weniger)/.test(caveat))],
      reason: next.reason, reasonCode: next.reasonCode,
      lane: next.recommendationType === 'continue' ? 'Weiterschauen?'
        : next.recommendationType === 'new_episodes' ? 'Neue Folgen gemeldet'
          : title.recommendationType === next.recommendationType ? title.lane : 'Weitere Option'
    };
  });
  renderResults();
  void refillSelection();
}

async function refillSelection() {
  state.refillQueued = true;
  if (state.refillActive) return;
  state.refillActive = true;
  try {
    while (state.refillQueued) {
      state.refillQueued = false;
      const result = state.result;
      if (!result?.context) break;
      const slots = result.titles.map((title, index) => !title && !state.slotStates[index]?.error ? index : -1).filter(index => index >= 0);
      if (!slots.length) break;
      const revision = state.slateRevision;
      const version = requestVersion;
      const slotVersions = slots.map(index => state.slotStates[index]?.version || 0);
      for (const index of slots) state.slotStates[index] = { ...state.slotStates[index], loading: true };
      renderResults();
      try {
        const data = await api('/api/recommendations', { method: 'POST', data: {
          ...result.context, operation: 'refill', count: slots.length,
          visibleTitles: visibleTitles(result), excludeIds: [...state.shownIds]
        } });
        if (state.result !== result || version !== requestVersion || revision !== state.slateRevision) continue;
        const replacements = data.titles.filter(title => !state.shownIds.has(title.id) && !result.titles.some(item => item?.id === title.id));
        for (const id of data.invalidVisibleIds || []) {
          const index = result.titles.findIndex(title => title?.id === id);
          if (index >= 0) {
            result.titles[index] = null;
            state.slotStates[index] = { version: (state.slotStates[index]?.version || 0) + 1, loading: false, error: null };
            state.refillQueued = true;
          }
        }
        for (const [at, index] of slots.entries()) {
          if (result.titles[index] || (state.slotStates[index]?.version || 0) !== slotVersions[at]) continue;
          const title = replacements.shift();
          result.titles[index] = title || null;
          if (title) state.shownIds.add(title.id);
          state.slotStates[index] = { ...state.slotStates[index], loading: false, error: title ? null : 'Kein weiterer passender Titel. Filter koennen bewusst geaendert werden.' };
        }
        result.timings = data.timings;
      } catch (error) {
        if (state.result === result && version === requestVersion && revision === state.slateRevision) {
          for (const index of slots) if (!result.titles[index]) state.slotStates[index] = { ...state.slotStates[index], error: error.message, failed: true };
        }
      } finally {
        if (state.result === result) {
          for (const [at, index] of slots.entries()) {
            if ((state.slotStates[index]?.version || 0) === slotVersions[at]) state.slotStates[index].loading = false;
          }
          renderResults();
        }
      }
    }
  } finally { state.refillActive = false; }
}

async function recommend(other = false, pinId = null) {
  await providerSave;
  if (!state.profileIds.size) throw new Error('Bitte mindestens ein Profil auswaehlen.');
  if (other) state.excluded = [...new Set([...state.excluded, ...state.shownIds])];
  else state.excluded = [];
  const buttons = [$('#recommend'), $('#other-three')];
  const version = ++requestVersion;
  state.refillQueued = false;
  const context = {
    profileIds: [...state.profileIds], mood: state.mood, kind: $('#kind').value,
    maxRuntime: Number($('#max-runtime').value), minYear: Number($('#min-year').value), useModel: $('#use-model').checked,
    ...filterContext()
  };
  buttons.forEach(button => { button.disabled = true; });
  $('#recommend span').textContent = state.data.integrations.tmdb ? 'Suche passende Titel ...' : 'Vergleiche euren Geschmack ...';
  $('#results').setAttribute('aria-busy', 'true');
  try {
    const result = await api('/api/recommendations', { method: 'POST', data: {
      ...context, excludeIds: state.excluded, ...(pinId ? { pinId } : {})
    } });
    await load();
    if (version !== requestVersion) {
      notice('Die Einstellungen wurden waehrend der Suche geaendert. Bitte neue Vorschlaege berechnen.');
      return;
    }
    state.result = { ...result, context, titles: Array.from({ length: 3 }, (_, index) => result.titles[index] || null) };
    state.shownIds = new Set([...state.excluded, ...result.titles.map(title => title.id)]);
    state.slotStates = state.result.titles.map(title => ({ version: 0, loading: false, error: title ? null : result.message || 'Keine weitere passende Option vorhanden.' }));
    state.undo = null;
    state.noAsk = null;
    state.slateRevision += 1;
    renderResults();
  } finally {
    buttons.forEach(button => { button.disabled = false; });
    $('#recommend span').textContent = 'Drei gute Ideen finden';
    $('#results').removeAttribute('aria-busy');
  }
}

function openProfile(id = null) {
  const form = $('#profile-form');
  form.reset();
  form.elements.profileId.value = id || '';
  $('#profile-dialog-heading').textContent = id ? 'Profil umbenennen' : 'Neues Profil';
  if (id) form.elements.name.value = state.data.profiles.find(profile => profile.id === id).name;
  $('#profile-dialog').showModal();
}

function syncNoRating() {
  const form = $('#review-form');
  const none = form.elements.noRating.checked;
  if (none) form.elements.rating.value = '';
  form.elements.rating.disabled = none;
  form.elements.rating.required = !none;
  syncThumbs();
}

// A thumb is only a preset for the grade. It shows as pressed while the field still holds exactly its value.
function syncThumbs() {
  const form = $('#review-form');
  const value = form.elements.rating.value;
  for (const button of document.querySelectorAll('.thumb')) {
    button.disabled = form.elements.noRating.checked;
    button.setAttribute('aria-pressed', String(value !== '' && Number(value) === Number(button.dataset.thumb)));
  }
}

function pressThumb(preset) {
  const form = $('#review-form');
  if (form.elements.noRating.checked) return;
  form.elements.rating.value = Number(form.elements.rating.value) === Number(preset) && form.elements.rating.value !== '' ? '' : preset;
  syncThumbs();
}

// "Durchgebinged" is the quick way to pick "Alle Folgen gesehen (aktuell)" in the series state.
function syncBinged() {
  const form = $('#review-form');
  form.elements.binged.checked = form.elements.viewingState.value === 'caught_up';
}

function fillReview() {
  const form = $('#review-form');
  const review = state.data.reviews.find(review => review.profileId === form.elements.profileId.value && review.titleId === form.elements.titleId.value);
  form.elements.rating.value = review?.rating ?? '';
  form.elements.noRating.checked = review ? review.rating === null : false;
  form.elements.note.value = review?.note || '';
  syncNoRating();
  $('#review-delete').hidden = !review;
  const title = state.data.catalog.find(title => title.id === form.elements.titleId.value);
  const viewing = viewingFor(title.id, form.elements.profileId.value);
  $('#review-viewing').hidden = title.kind !== 'tv';
  form.elements.viewingState.value = '';
  syncBinged();
  form.elements.season.value = viewing.season ?? '';
  form.elements.episode.value = viewing.episode ?? '';
}

function fillViewing() {
  const form = $('#viewing-form');
  const title = state.data.catalog.find(title => title.id === form.elements.titleId.value);
  const viewing = viewingFor(title.id, form.elements.profileId.value);
  $('#viewing-series-fields').hidden = title.kind !== 'tv';
  form.elements.state.value = viewing.state;
  form.elements.season.value = viewing.season ?? '';
  form.elements.episode.value = viewing.episode ?? '';
  form.elements.blocked.checked = viewing.blocked;
  const mapped = Number.isSafeInteger(title.tmdbId) && title.tmdbId > 0;
  $('#viewing-latest').disabled = !mapped || state.latestBusy;
  $('#viewing-latest-result').textContent = mapped
    ? 'Frisch laden und direkt fuer die ausgewaehlte Person speichern. Veroeffentlichung laut TMDB, keine Zusage zur Verfuegbarkeit im Abo.'
    : 'Ohne TMDB-Zuordnung ist diese Abkuerzung nicht verfuegbar. Der Stand kann weiterhin von Hand gesetzt werden.';
}

async function saveLatestEpisode() {
  if (state.latestBusy) return;
  const form = $('#viewing-form');
  const titleId = form.elements.titleId.value;
  const profileId = form.elements.profileId.value;
  const submit = form.querySelector('[type="submit"]');
  state.latestBusy = true;
  $('#viewing-latest').disabled = true;
  form.elements.profileId.disabled = true;
  submit.disabled = true;
  try {
    const data = await api('/api/viewing/latest', { method: 'POST', data: { titleId, profileId } });
    await load();
    const position = `Staffel ${data.episode.season}, Folge ${data.episode.episode} (TMDB-Veroeffentlichung ${data.episode.airDate})`;
    if (form.elements.titleId.value === titleId && form.elements.profileId.value === profileId) {
      form.elements.state.value = 'caught_up';
      form.elements.season.value = data.episode.season;
      form.elements.episode.value = data.episode.episode;
      $('#viewing-latest-result').textContent = `Direkt gespeichert: ${position}. Andere ungespeicherte Eingaben wurden nicht uebernommen.`;
    }
    await syncSelection();
    notice(`Gespeichert: ${position}. Keine Zusage zur Verfuegbarkeit im Abo.`);
  } finally {
    state.latestBusy = false;
    form.elements.profileId.disabled = false;
    submit.disabled = false;
    const title = state.data.catalog.find(item => item.id === form.elements.titleId.value);
    $('#viewing-latest').disabled = !Number.isSafeInteger(title?.tmdbId) || title.tmdbId < 1;
  }
}

async function openViewing(titleId, profileId) {
  if (!state.data.catalog.some(title => title.id === titleId)) {
    await api('/api/catalog', { method: 'POST', data: { sourceId: titleId } });
    await load();
  }
  const form = $('#viewing-form');
  form.elements.titleId.value = titleId;
  form.elements.profileId.value = profileId || [...state.profileIds][0] || state.data.profiles[0].id;
  const title = state.data.catalog.find(title => title.id === titleId);
  $('#viewing-title').textContent = `${title.title} (${kindLabel(title.kind)}, ${title.year || 'Jahr offen'})`;
  const reserved = state.data.reservations?.find(item => item.titleId === titleId)?.profileIds || [];
  $('#viewing-co-viewers').innerHTML = state.data.profiles.map(profile =>
    `<label class="checkbox-label"><input type="checkbox" name="coViewer" value="${escape(profile.id)}" ${reserved.includes(profile.id) ? 'checked' : ''}>${escape(profile.name)}</label>`).join('');
  fillViewing();
  $('#viewing-dialog').showModal();
}

async function reactToSuggestion(button) {
  const titleId = button.dataset.titleId;
  const reaction = button.dataset.reaction;
  const profileIds = button.dataset.profileIds ? button.dataset.profileIds.split(',')
    : button.dataset.profileId ? [button.dataset.profileId] : [...state.profileIds];
  if (!profileIds.length) throw new Error('Bitte mindestens ein Profil auswaehlen.');
  const result = state.result;
  const index = result?.titles.findIndex(title => title?.id === titleId);
  const card = index >= 0 ? result.titles[index] : null;
  state.noAsk = null;
  state.reactionBusy = true;
  renderResults();
  try {
    await api('/api/feedback', { method: 'POST', data: { titleId, profileIds, reaction } });
    await load();
    if (['not_today', 'veto', 'leaning_away'].includes(reaction) && card && result === state.result) {
      state.undo = { kind: reaction, card, profileIds, result, index };
    }
    if (['undo_today', 'undo_veto', 'undo_leaning_away'].includes(reaction) && state.undo?.card.id === titleId) state.undo = null;
    await syncSelection();
    notice({
      interested: 'Interesse gespeichert, keine Inhaltsnote geaendert.',
      undo_interest: 'Interesse entfernt.',
      veto: 'Wird nicht mehr vorgeschlagen. Rueckgaengig oben oder unter Serienstand.',
      undo_veto: 'Wieder zugelassen.',
      not_today: 'Fuer heute Abend zurueckgestellt, keine Inhaltsnote geaendert.',
      leaning_away: 'Eher nicht gespeichert: 8 Wochen lang, keine Inhaltsnote. Aehnliches wird seltener.',
      undo_leaning_away: 'Eher nicht entfernt.'
    }[reaction] || 'Vorschlagsreaktion gespeichert, keine Inhaltsnote geaendert.');
  } finally { state.reactionBusy = false; renderResults(); }
}

function openReview(titleId, profileId) {
  const title = state.data.catalog.find(title => title.id === titleId);
  if (!title) throw new Error('Der Titel ist noch nicht im lokalen Katalog.');
  const form = $('#review-form');
  form.elements.titleId.value = titleId;
  form.elements.profileId.value = profileId || [...state.profileIds][0] || state.data.profiles[0].id;
  $('#review-title').textContent = `${title.title} (${kindLabel(title.kind)}, ${title.year || 'Jahr offen'})`;
  fillReview();
  $('#review-dialog').showModal();
}

const searchYear = title => `${title.kind === 'tv' ? 'Serienstart' : 'Filmstart'} ${title.year || 'unbekannt'}`;
const searchGenres = title => title.genreNames?.length ? title.genreNames : (title.genres || []).map(genre => genreLabels[genre] || genre);

function searchPoster(title) {
  const image = safeLink(title.poster, 'image.tmdb.org');
  return `<span class="search-poster">${image
    ? `<img src="${image}" alt="Cover von ${escape(title.title)}, ${escape(searchYear(title))}">`
    : '<span class="search-no-poster" role="img" aria-label="Kein Cover verfuegbar">&#9655;<small>Kein Cover</small></span>'}</span>`;
}

function searchPublicRating(title, compact = false) {
  const score = title.ratings?.tmdb;
  const votes = title.voteCount;
  const count = Number.isInteger(votes) ? `${votes.toLocaleString('de-DE')} ${votes === 1 ? 'Stimme' : 'Stimmen'}` : 'Stimmenzahl nicht verfuegbar';
  const tag = compact ? 'span' : 'div';
  return `<${tag} class="search-public ${compact ? 'search-public-compact' : ''}"><span class="search-public-label">TMDB${compact ? '' : '<span class="search-public-long"> &middot; &ouml;ffentliche Wertung</span>'}</span>${typeof score === 'number'
    ? `<span class="search-public-score">${number(score)} <small>/ 10</small></span><span class="search-votes">${escape(count)}</span>`
    : '<span class="search-no-rating">Keine Wertung vorhanden</span>'}</${tag}>`;
}

function renderSearch() {
  const previousScroll = $('#search-candidates')?.scrollTop || 0;
  const panel = $('#history-panel');
  panel.classList.toggle('has-search-results', state.search.length > 0);
  if (!state.search.length) {
    $('#search-results').innerHTML = state.searchQuery ? '<p class="muted">Keine Titel gefunden. Du kannst einen Titel selbst anlegen.</p>' : '';
    $('#search-status').textContent = state.searchQuery ? 'Keine Titel gefunden.' : '';
    return;
  }
  if (!state.search.some(title => title.id === state.searchSelectedId)) state.searchSelectedId = state.search[0].id;
  if (!state.data.profiles.some(profile => profile.id === state.searchProfileId)) {
    state.searchProfileId = [...state.profileIds][0] || state.data.profiles[0].id;
  }
  const titles = state.search.map(title => {
    const local = state.data.catalog.find(item => item.id === title.id);
    return { ...local, ...title, ratings: { ...local?.ratings, ...title.ratings } };
  });
  const title = titles.find(title => title.id === state.searchSelectedId);
  const review = state.data.reviews.find(review => review.titleId === title.id && review.profileId === state.searchProfileId);
  const cast = title.cast || [];
  const genres = searchGenres(title);
  const actionLabel = `${title.title} (${kindLabel(title.kind)}, ${title.year || 'Jahr offen'}) bewerten`;
  const detailsLanguage = title.overviewLanguage === 'en' ? '<p class="search-language"><span>EN</span> Beschreibung auf Englisch</p>' : '';
  $('#search-status').textContent = `${titles.length} Treffer. Ausgewaehlt: ${title.title}, ${kindLabel(title.kind)}, ${searchYear(title)}.`;
  $('#search-results').innerHTML = `
    <div class="search-results-head"><p><strong>${titles.length} Treffer</strong> f&uuml;r &bdquo;${escape(state.searchQuery)}&ldquo; &middot; Jahr = Film- oder Serienstart, keine Staffel</p><button class="text-button" id="search-clear">Suche schlie&szlig;en</button></div>
    <div class="search-layout">
      <ul id="search-candidates" class="search-candidates" aria-label="Trefferliste">${titles.map(item => {
        const names = item.cast || [];
        return `<li data-search-candidate="${escape(item.id)}"><button type="button" class="search-candidate" data-search-select="${escape(item.id)}" aria-pressed="${item.id === title.id}">
          ${searchPoster(item)}<span class="search-row-copy"><span class="search-row-title">${escape(item.title)}</span>
          <span class="search-meta"><span class="search-type ${item.kind}">${kindLabel(item.kind)}</span>${escape(searchYear(item))}${searchGenres(item).length ? `<span>${escape(searchGenres(item).slice(0, 3).join(' / '))}</span>` : ''}</span>
          ${names.length ? `<span class="search-cast">Mit ${escape(names.join(', '))}</span>` : ''}
          <span class="search-synopsis ${names.length ? '' : 'search-synopsis-two'}">${item.overviewLanguage === 'en' ? '<span class="search-language-tag" title="Beschreibung auf Englisch">EN</span>' : ''}<span>${escape(item.overview || 'Keine Beschreibung vorhanden.')}</span></span>
          </span>${searchPublicRating(item, true)}</button></li>`;
      }).join('')}</ul>
      <aside class="search-inspector" data-expanded="${state.searchExpanded}" aria-label="Ausgewaehlter Treffer">
        <div class="search-inspector-bar"><span>Ausgew&auml;hlt ${titles.indexOf(title) + 1} / ${titles.length}</span><div><button type="button" class="secondary-button" data-search-step="-1" aria-label="Vorheriger Treffer">&#8249;</button><button type="button" class="secondary-button" data-search-step="1" aria-label="Naechster Treffer">&#8250;</button></div></div>
        <button type="button" class="search-detail-toggle secondary-button" id="search-detail-toggle" aria-expanded="${state.searchExpanded}" aria-controls="search-inspector-details" aria-label="${state.searchExpanded ? 'Details ausblenden' : 'Beschreibung und Details anzeigen'}">${state.searchExpanded ? '&#8964;' : '&#8963;'}</button>
        <button type="button" class="search-dismiss icon-button" data-search-dismiss aria-label="Suchergebnisse schliessen">&times;</button>
        <div class="search-summary">${searchPoster(title)}<div><div class="search-meta"><span class="search-type ${title.kind}">${kindLabel(title.kind)}</span>${escape(searchYear(title))}</div><h2>${escape(title.title)}</h2>${genres.length ? `<p class="search-summary-genres">${escape(genres.join(' / '))}</p>` : ''}${searchPublicRating(title)}</div></div>
        <div id="search-inspector-details" class="search-inspector-details" role="region" aria-label="Beschreibung und Besetzung" tabindex="0">
          <h3>Worum geht's?</h3>${detailsLanguage}<p>${escape(title.overview || 'Keine Beschreibung vorhanden.')}</p>
          <h3>Besetzung</h3>${cast.length ? `<div class="search-cast-pills">${cast.map(name => `<span>${escape(name)}</span>`).join('')}</div>` : '<p class="muted">Keine Besetzungsdaten vorhanden.</p>'}
          ${title.originalTitle && title.originalTitle !== title.title ? `<h3>Originaltitel</h3><p>${escape(title.originalTitle)}</p>` : ''}
        </div>
        <div class="search-rating-action"><div class="search-personal"><label for="search-profile">Bewertung f&uuml;r</label><select id="search-profile">${state.data.profiles.map(profile => `<option value="${escape(profile.id)}" ${profile.id === state.searchProfileId ? 'selected' : ''}>${escape(profile.name)}</option>`).join('')}</select><span class="search-personal-value">${review?.rating == null ? '&mdash;' : number(review.rating)} <small>/ 10</small></span><span class="search-personal-status">${review ? review.status === 'abandoned' ? 'Abgebrochen' : 'Bereits bewertet' : 'Noch nicht bewertet'}</span></div>
          <div class="search-action-buttons"><button type="button" class="primary-button search-rate" data-search-review="${escape(title.id)}" ${state.searchReviewBusy ? 'disabled' : ''}>${state.searchReviewBusy ? 'Titel wird geladen ...' : escape(actionLabel)}</button><button type="button" class="secondary-button" data-pot-add-source="${escape(title.id)}">+ Abend-Topf</button><button type="button" class="text-button" data-viewing-title="${escape(title.id)}" data-viewing-profile="${escape(state.searchProfileId)}">${title.kind === 'tv' ? 'Serienstand ohne Note' : 'Vorschlagsoptionen'}</button></div>
          <p>${title.kind === 'tv' ? 'Die Bewertung gilt fuer die ganze Serie, nicht fuer eine Staffel.' : 'Die Bewertung gilt fuer diesen Film.'}</p>
        </div>
      </aside>
    </div>`;
  $('#search-candidates').scrollTop = previousScroll;
}

function selectSearchTitle(id, scroll = false) {
  state.searchSelectedId = id;
  renderSearch();
  $(`[data-search-select="${CSS.escape(id)}"]`).focus({ preventScroll: true });
  if (scroll) $(`[data-search-candidate="${CSS.escape(id)}"]`).scrollIntoView({ block: 'nearest' });
}

function clearSearch() {
  searchRequestVersion += 1;
  state.search = [];
  state.searchQuery = '';
  state.searchSelectedId = null;
  state.searchExpanded = false;
  $('#search-results').innerHTML = '';
  $('#search-status').textContent = '';
  $('#history-panel').classList.remove('has-search-results');
  $('#search-query').focus();
}

// --- Abend-Topf ---
const POT_SETUP_TIMES = [
  { value: 60, label: 'Kurz (~60 Min)' },
  { value: 110, label: 'Normal (~110 Min)' },
  { value: 0, label: 'Open End' }
];
const POT_TUNE_TIMES = [
  { value: 60, label: '60 Min' },
  { value: 90, label: '90 Min' },
  { value: 110, label: '110 Min' },
  { value: 150, label: '150 Min' },
  { value: 0, label: 'Egal' }
];
const POT_KINDS = [
  { value: 'any', label: 'Egal' },
  { value: 'movie', label: 'Film' },
  { value: 'tv', label: 'Serie' }
];
const POT_LOADS = [
  { value: 'any', label: 'Egal' },
  { value: 'lighter', label: 'Leichter' },
  { value: 'deeper', label: 'Darf fordern' }
];

function potSeriesPortion(title, maxRuntime, viewerStates) {
  if (title.kind !== 'tv') {
    const minutes = Number.isInteger(title.runtime) && title.runtime > 0 ? title.runtime : null;
    const overBy = maxRuntime > 0 && minutes && minutes > maxRuntime ? minutes - maxRuntime : 0;
    return { kind: 'movie', episodes: null, minutes, overBy, label: minutes ? `${minutes} Min.` : 'Dauer offen' };
  }
  const ep = Number.isInteger(title.runtime) && title.runtime > 0 ? title.runtime : null;
  let episodes = null;
  let minutes = null;
  let overBy = 0;
  if (ep) {
    if (maxRuntime > 0) {
      const fit = Math.floor(maxRuntime / ep);
      if (fit >= 1) { episodes = Math.min(fit, ep <= 35 ? 3 : 2); minutes = episodes * ep; }
      else { episodes = 1; minutes = ep; overBy = ep - maxRuntime; }
    } else {
      episodes = ep <= 55 ? 2 : 1;
      minutes = episodes * ep;
    }
  }
  const positions = (viewerStates || [])
    .filter(viewer => viewer.season !== null)
    .map(viewer => `S${String(viewer.season).padStart(2, '0')}${viewer.episode !== null ? `E${String(viewer.episode).padStart(2, '0')}` : ''}`);
  const unique = [...new Set(positions)];
  const suffix = unique.length === 1 && viewerStates?.length > 0 && positions.length === viewerStates.length ? ` ab ${unique[0]}` : '';
  const epText = episodes ? `${episodes} ${episodes === 1 ? 'Folge' : 'Folgen'}` : '1–2 Folgen';
  return {
    kind: 'tv', episodes, minutes, overBy,
    label: minutes ? `${epText}${suffix} · ~${minutes} Min.` : `${epText}${suffix} · Dauer offen`
  };
}

function potGroupScore(scores) {
  return 0.7 * Math.min(...scores) + 0.3 * scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

function potClientTune(evaluated, tuning) {
  const maxRuntime = tuning.maxRuntime || 0;
  const kind = tuning.kind || 'any';
  const loadPreference = tuning.loadPreference || 'any';
  const nogos = tuning.nogos || [];
  const excludedIds = new Set(tuning.excludedIds || []);
  const moodKey = tuning.mood || 'any';
  const scored = evaluated.map(item => {
    const portion = potSeriesPortion(item, maxRuntime, item.viewerStates);
    const softBlocks = [];
    if (kind !== 'any' && item.kind !== kind) softBlocks.push({ code: 'kind', label: kind === 'movie' ? 'Serie statt Film' : 'Film statt Serie' });
    if (nogos.includes('no_new_series') && item.kind === 'tv' && item.recommendationType === 'new') {
      softBlocks.push({ code: 'no_new_series', label: 'Neue Serie (ausgeschlossen)' });
    }
    if (nogos.includes('no_epic') && item.kind === 'movie' && item.runtime && item.runtime > 150) {
      softBlocks.push({ code: 'no_epic', label: `${item.runtime} Min. (ueber 2,5h)` });
    }
    if (maxRuntime > 0 && portion.overBy > 0) {
      softBlocks.push({ code: 'runtime', label: `+${portion.overBy} Min. zu lang`, deltaMinutes: portion.overBy });
    }
    const tasteBase = item.viewerScores?.length ? potGroupScore(item.viewerScores.map(viewer => viewer.score)) : 6.5;
    const moodContribution = moodKey === 'any' ? 0 : (item.moodScore - 2) * 0.85;
    const loadAdjust = loadPreference === 'lighter' ? (2 - item.cognitiveLoad) * 0.75
      : loadPreference === 'deeper' ? (item.cognitiveLoad - 2) * 0.75 : 0;
    const nogoPenalty = nogos.includes('not_dark') ? Math.max(0, (3 - (item.nogoScore ?? 4)) * 0.9) : 0;
    const extraNotePenalty = tuning.hasNote ? Math.max(0, (2.5 - (item.nogoScore ?? 4)) * 0.65) : 0;
    const boostCount = (item.boostProfileIds || []).length;
    const lowHistoryBoost = (item.viewerScores || []).some(viewer => viewer.boosted && viewer.historyCount < 3);
    const boostBonus = boostCount ? Math.min(1.1, boostCount * 0.55 + (lowHistoryBoost ? 0.2 : 0)) : 0;
    const external = item.ratings?.imdb ?? item.ratings?.tmdb;
    const consensus = typeof external === 'number' ? (external - 6.5) * 0.06 : 0;
    const alreadySeenPenalty = item.recommendationType === 'caught_up' ? 0.8 : 0;
    const totalScore = Math.round((tasteBase + moodContribution + loadAdjust + boostBonus + consensus - nogoPenalty - extraNotePenalty - alreadySeenPenalty) * 10) / 10;
    const eligible = item.hardBlocks.length === 0 && softBlocks.length === 0 && !excludedIds.has(item.id);
    return { ...item, portion, softBlocks, totalScore, eligible, skippedByReflex: excludedIds.has(item.id) };
  });
  const byScore = (a, b) => b.totalScore - a.totalScore || a.title.localeCompare(b.title);
  const eligible = scored.filter(item => item.eligible).sort(byScore);
  const blocked = scored.filter(item => !item.eligible).sort(byScore);
  const forced = tuning.forceId ? scored.find(item => item.id === tuning.forceId && item.hardBlocks.length === 0) : null;
  const winner = forced || eligible[0] || null;
  const runnerUp = eligible.find(item => item.id !== winner?.id) || null;
  const boldPick = blocked.find(item =>
    item.hardBlocks.length === 0 && !item.skippedByReflex &&
    item.softBlocks.length === 1 && item.softBlocks[0].code === 'runtime' &&
    item.softBlocks[0].deltaMinutes <= 25 && (!winner || item.totalScore >= winner.totalScore - 0.3)
  ) || null;
  let bottleneck = null;
  if (!winner) {
    const softOnly = blocked.filter(item => item.hardBlocks.length === 0 && !item.skippedByReflex && item.softBlocks.length === 1);
    const runtimeCandidate = softOnly.filter(item => item.softBlocks[0].code === 'runtime')
      .sort((a, b) => a.softBlocks[0].deltaMinutes - b.softBlocks[0].deltaMinutes || b.totalScore - a.totalScore)[0];
    if (runtimeCandidate) {
      const roundedAdd = Math.ceil(runtimeCandidate.softBlocks[0].deltaMinutes / 5) * 5;
      bottleneck = {
        type: 'runtime', addMinutes: roundedAdd, targetRuntime: maxRuntime + roundedAdd,
        titleId: runtimeCandidate.id, titleName: runtimeCandidate.title,
        message: `Alles im Topf ist heute etwas lang — mit +${roundedAdd} Min. passt "${runtimeCandidate.title}".`
      };
    } else if (softOnly.some(item => item.softBlocks[0].code === 'kind')) {
      const first = softOnly.find(item => item.softBlocks[0].code === 'kind');
      bottleneck = { type: 'kind', titleId: first.id, titleName: first.title, message: `Im Topf liegt kein passender ${kind === 'movie' ? 'Film' : 'Serien-Start'} — mit "Film oder Serie" gewinnt "${first.title}".` };
    } else if (softOnly.some(item => item.softBlocks[0].code === 'no_new_series')) {
      const first = softOnly.find(item => item.softBlocks[0].code === 'no_new_series');
      bottleneck = { type: 'no_new_series', titleId: first.id, titleName: first.title, message: `Alle uebrigen Titel sind neue Serien — ohne "Keine neue Serie" gewinnt "${first.title}".` };
    } else if (softOnly.some(item => item.softBlocks[0].code === 'no_epic')) {
      const first = softOnly.find(item => item.softBlocks[0].code === 'no_epic');
      bottleneck = { type: 'no_epic', titleId: first.id, titleName: first.title, message: `Alle uebrigen Filme sind ueber 2,5 Stunden — ohne "Kein 3h-Epos" passt "${first.title}".` };
    } else if (excludedIds.size > 0 && scored.some(item => item.hardBlocks.length === 0 && item.softBlocks.length === 0)) {
      bottleneck = { type: 'reflex_reset', message: 'Alle passenden Titel im Topf wurden einmal weitergeschoben. Ihr koennt von vorn schauen oder die Grenzen lockern.' };
    }
  }
  return { winner, runnerUp, boldPick, bottleneck, eligible, blocked, all: [...eligible, ...blocked] };
}

function potThumbMarkup(title) {
  const poster = safeLink(title.poster, 'image.tmdb.org');
  return `<div class="pot-search-thumb">${poster ? `<img src="${poster}" alt="" loading="lazy">` : `<span aria-hidden="true">${escape((title.title || '?').slice(0, 1))}</span>`}</div>`;
}

function renderPotFollowup() {
  const container = $('#pot-followup');
  const pick = state.data?.pot?.lastPick;
  if (!pick) { container.hidden = true; container.innerHTML = ''; return; }
  const title = state.data.catalog.find(item => item.id === pick.titleId);
  if (!title) { container.hidden = true; container.innerHTML = ''; return; }
  const people = pick.profileIds.map(id => state.data.profiles.find(profile => profile.id === id)).filter(Boolean);
  const pickMs = Date.parse(pick.pickedAt) || 0;
  const rows = people.map(profile => {
    const existing = state.data.reviews.find(review => review.profileId === profile.id && review.titleId === title.id);
    const ratedSince = existing && Date.parse(existing.updatedAt) >= pickMs - 1000;
    return { profile, existing, ratedSince };
  });
  if (!rows.length || rows.every(row => row.ratedSince)) {
    container.hidden = true;
    container.innerHTML = '';
    return;
  }
  container.hidden = false;
  container.innerHTML = `
    <div class="pot-followup-head">
      <div><p class="eyebrow">KURZ-CHECK VOM LETZTEN ABEND</p><h3>Wie war &bdquo;${escape(title.title)}&ldquo;?</h3></div>
      <button type="button" class="text-button" id="pot-followup-dismiss">Ueberspringen</button>
    </div>
    <div class="pot-followup-profiles">${rows.map(({ profile, existing, ratedSince }) => `
      <div class="pot-followup-person">
        <strong>${escape(profile.name)}</strong>
        ${ratedSince
          ? `<span class="pot-followup-done">Bewertet (${existing.rating === null ? 'Nix fuer mich' : number(existing.rating)}) &#10003;</span>`
          : `<div class="pot-followup-thumbs" role="group" aria-label="Schnellbewertung fuer ${escape(profile.name)}">
              <button type="button" class="pot-followup-thumb" data-pot-quick-rate="5" data-title-id="${escape(title.id)}" data-profile-id="${escape(profile.id)}" title="Nicht so gut (5,0)">&#128078;</button>
              <button type="button" class="pot-followup-thumb" data-pot-quick-rate="6.5" data-title-id="${escape(title.id)}" data-profile-id="${escape(profile.id)}" title="Gut (6,5)">&#128077;</button>
              <button type="button" class="pot-followup-thumb" data-pot-quick-rate="8" data-title-id="${escape(title.id)}" data-profile-id="${escape(profile.id)}" title="Sehr gut (8,0)">&#128077;&#128077;</button>
            </div>`}
      </div>`).join('')}
    </div>`;
}

function renderPotSearchResults() {
  const box = $('#pot-search-results');
  if (!state.potSearchQuery) { box.hidden = true; box.innerHTML = ''; return; }
  const activeIds = new Set((state.data?.pot?.active || []).map(item => item.titleId));
  const items = state.potSearch.slice(0, 6);
  box.hidden = false;
  box.innerHTML = items.map(item => {
    const inPot = activeIds.has(item.id);
    const meta = [kindLabel(item.kind), item.year || 'Jahr offen', item.runtime ? `${item.runtime} Min.` : null].filter(Boolean).join(' · ');
    return `<div class="pot-search-item">${potThumbMarkup(item)}<div><strong>${escape(item.title)}</strong><small>${escape(meta)}</small></div><button type="button" class="secondary-button" data-pot-add-source="${escape(item.id)}" ${inPot ? 'disabled' : ''}>${inPot ? 'Im Topf ✓' : '+ Rein'}</button></div>`;
  }).join('') + `
    <div class="pot-search-manual">
      <small class="muted">${items.length ? 'Nicht dabei?' : 'Kein Treffer — einfach direkt reinwerfen:'}</small>
      <div class="pot-search-manual-actions">
        <button type="button" class="text-button" data-pot-add-manual="movie">&bdquo;${escape(state.potSearchQuery)}&ldquo; als Film reinwerfen</button>
        <button type="button" class="text-button" data-pot-add-manual="tv">als Serie</button>
        <button type="button" class="text-button" id="pot-search-clear">Schliessen</button>
      </div>
    </div>`;
}

function renderPot() {
  if (!state.data?.pot) return;
  const { pot, profiles, catalog, watchlist: wl, viewing, potMoods, potNogos, integrations } = state.data;
  const active = pot.active || [];
  const leftover = pot.leftover || [];
  const activeIds = new Set(active.map(item => item.titleId));
  const titleById = new Map(catalog.map(title => [title.id, title]));

  $('#pot-count').textContent = active.length;
  $('#pot-badge-count').textContent = active.length;
  renderPotFollowup();

  $('#pot-setup').hidden = state.potStageOpen;
  $('#pot-stage').hidden = !state.potStageOpen;

  if (!state.potStageOpen) {
    $('#pot-clear').hidden = active.length === 0;
    $('#pot-viewer-options').innerHTML = profiles.map((profile, index) => `<button type="button" class="chip" data-viewer="${escape(profile.id)}" aria-pressed="${state.profileIds.has(profile.id)}"><span class="viewer-avatar" aria-hidden="true">${escape(profile.name.slice(0, 1).toUpperCase() || index + 1)}</span>${escape(profile.name)}</button>`).join('');

    const selectedProfiles = profiles.filter(profile => state.profileIds.has(profile.id));
    $('#pot-bowl').innerHTML = active.length ? active.map(item => {
      const title = titleById.get(item.titleId);
      if (!title) return '';
      const portion = potSeriesPortion(title, state.potMaxRuntime, []);
      const boosts = selectedProfiles.map(profile => {
        const pressed = (item.boostProfileIds || []).includes(profile.id);
        const initial = escape(profile.name.slice(0, 1).toUpperCase());
        return `<button type="button" class="pot-boost-chip" data-pot-boost="${escape(title.id)}" data-profile-id="${escape(profile.id)}" aria-pressed="${pressed}" title="${escape(profile.name)}: Hab ich heute Bock drauf">${initial} &#9733;</button>`;
      }).join('');
      return `<div class="pot-ticket">${potThumbMarkup(title)}<div class="pot-ticket-copy"><strong>${escape(title.title)}</strong><small>${kindLabel(title.kind)} &middot; ${title.year || 'Jahr offen'} &middot; ${escape(portion.label)}</small></div><div class="pot-boosts" role="group" aria-label="Bock-Stempel">${boosts}</div><button type="button" class="icon-button" data-pot-remove="${escape(title.id)}" aria-label="${escape(title.title)} aus dem Topf nehmen">&times;</button></div>`;
    }).join('') : '<div class="pot-bowl-empty"><strong>Der Topf ist noch leer.</strong><p>Oben Titel suchen oder unten mit einem Tippen aus eurer Merkliste, laufenden Serien oder dem Restetopf reinwerfen.</p></div>';

    const drawers = [];
    const wlChips = (wl || []).filter(entry => !activeIds.has(entry.titleId)).map(entry => titleById.get(entry.titleId)).filter(Boolean).slice(0, 8);
    if (wlChips.length) {
      drawers.push(`<div class="pot-drawer-group"><div class="pot-drawer-head"><p>Interessiert uns</p></div><div class="chip-row">${wlChips.map(title => `<button type="button" class="pot-drawer-chip" data-pot-add="${escape(title.id)}">+ ${escape(title.title)}</button>`).join('')}</div></div>`);
    }
    const watchingIds = [...new Set((viewing || []).filter(item => item.state === 'watching' && !item.blocked && state.profileIds.has(item.profileId) && !activeIds.has(item.titleId)).map(item => item.titleId))];
    const watchingTitles = watchingIds.map(id => titleById.get(id)).filter(Boolean).slice(0, 8);
    if (watchingTitles.length) {
      drawers.push(`<div class="pot-drawer-group"><div class="pot-drawer-head"><p>Laufende Serien</p></div><div class="chip-row">${watchingTitles.map(title => `<button type="button" class="pot-drawer-chip" data-pot-add="${escape(title.id)}">+ ${escape(title.title)}</button>`).join('')}</div></div>`);
    }
    const leftoverItems = leftover.filter(item => !activeIds.has(item.titleId) && titleById.has(item.titleId));
    if (leftoverItems.length) {
      drawers.push(`<div class="pot-drawer-group"><div class="pot-drawer-head"><p>Restetopf vom letzten Mal</p><div><button type="button" class="text-button" id="pot-restore-all">Alle rein</button> &middot; <button type="button" class="text-button" id="pot-clear-leftover">Leeren</button></div></div><div class="chip-row">${leftoverItems.map(item => {
        const title = titleById.get(item.titleId);
        return `<button type="button" class="pot-drawer-chip" data-pot-add="${escape(title.id)}">+ ${escape(title.title)}${item.note ? ` <small>&middot; ${escape(item.note)}</small>` : ''}</button>`;
      }).join('')}</div></div>`);
    }
    $('#pot-drawers').innerHTML = drawers.join('');

    if (potMoods) {
      $('#pot-mood-options').innerHTML = Object.entries(potMoods).map(([key, mood]) =>
        `<button type="button" class="chip" data-pot-mood="${key}" aria-pressed="${state.potMood === key}">${escape(mood.label)}</button>`).join('');
      $('#pot-mood-hint').textContent = potMoods[state.potMood]?.hint || '';
    }
    $('#pot-time-options').innerHTML = POT_SETUP_TIMES.map(item =>
      `<button type="button" class="chip" data-pot-time="${item.value}" aria-pressed="${state.potMaxRuntime === item.value}">${escape(item.label)}</button>`).join('');
    $('#pot-kind-options').innerHTML = POT_KINDS.map(item =>
      `<button type="button" class="chip" data-pot-kind="${item.value}" aria-pressed="${state.potKind === item.value}">${escape(item.label)}</button>`).join('');
    if (potNogos) {
      $('#pot-nogo-options').innerHTML = Object.entries(potNogos).map(([key, nogo]) =>
        `<button type="button" class="chip" data-pot-nogo="${key}" aria-pressed="${state.potNogos.has(key)}" title="${escape(nogo.description)}">${escape(nogo.label)}</button>`).join('');
    }
    $('#pot-note').value = state.potNote;
    const launchBtn = $('#pot-evaluate');
    launchBtn.disabled = state.potBusy || active.length === 0 || state.profileIds.size === 0;
    $('#pot-evaluate span').textContent = state.potBusy ? 'Topf wird gemischt ...' : active.length ? `Vorhang auf (${active.length} im Topf)` : 'Erst Titel reinwerfen';
    $('#pot-engine-hint').textContent = integrations?.decision
      ? 'Nutzt Microsoft Decision automatisch fuer Stimmung & Geschmack (mit stillem lokalem Fallback).'
      : 'Laeuft lokal ueber Genres, Laufzeit, Historie und eure Bock-Stempel.';
    renderPotSearchResults();
  } else {
    renderPotStage();
  }
}

function renderPotStage() {
  const evalData = state.potEval;
  if (!evalData) return;
  const pill = $('#pot-engine-pill');
  pill.classList.toggle('ai', evalData.engine !== 'local');
  pill.textContent = evalData.engine !== 'local'
    ? 'Mit Microsoft Decision bewertet'
    : evalData.fallbackReason ? 'Lokal bewertet (Fallback)' : 'Lokal bewertet';
  pill.title = evalData.fallbackReason || '';

  if (state.potShuffling) {
    $('#pot-stage-main').innerHTML = '<div class="pot-shuffle-card"><div class="pot-shuffle-ticket" aria-hidden="true">&#9654;</div><p>Topf wird gemischt &hellip;</p></div>';
    $('#pot-reflex').hidden = true;
    $('#pot-bold-pick').hidden = true;
    return;
  }

  const tuned = potClientTune(evalData.evaluated, evalData.tuning);
  const winner = tuned.winner;

  if (winner) {
    const poster = safeLink(winner.poster, 'image.tmdb.org');
    const ratings = [];
    if (typeof winner.ratings?.imdb === 'number') ratings.push(`IMDb ${number(winner.ratings.imdb)}`);
    if (typeof winner.ratings?.rottenTomatoes === 'number') ratings.push(`RT ${winner.ratings.rottenTomatoes}%`);
    if (typeof winner.ratings?.tmdb === 'number') ratings.push(`TMDB ${number(winner.ratings.tmdb)}`);
    const reasons = [winner.reason];
    if (evalData.tuning.maxRuntime > 0 && winner.portion.minutes) {
      const spare = evalData.tuning.maxRuntime - winner.portion.minutes;
      reasons.push(spare >= 0 ? `Passt ins Zeitbudget (${winner.portion.label}${spare >= 10 ? `, ~${spare} Min. Puffer` : ''}).` : `Ueberschreitet das Zeitbudget um ${-spare} Min.`);
    }
    const viewerSummary = (winner.viewerScores || []).map(viewer => {
      const verdict = viewer.historyCount < 3
        ? (viewer.boosted ? 'Bock-Stempel + Stimmung' : 'noch wenig Historie, Stimmung zaehlt')
        : viewer.score >= 7.5 ? 'passt super' : viewer.score >= 6 ? 'passt gut' : 'eher Kompromiss';
      return `${viewer.name}: ${verdict}`;
    }).join(' · ');
    if (viewerSummary) reasons.push(viewerSummary);
    const moodInfo = state.data.potMoods?.[evalData.tuning.mood] || null;
    const punchline = moodInfo?.punchline || winner.moodPunchline || '';
    const logos = providerLogos(winner.availability);

    $('#pot-stage-main').innerHTML = `
      <article class="pot-winner-card">
        <div class="pot-winner-art">
          ${poster ? `<img src="${poster}" alt="">` : `<span class="pot-winner-initial" aria-hidden="true">${escape(winner.title.split(' ').map(word => word[0]).slice(0, 2).join(''))}</span>`}
          <span class="pot-winner-tag">Heute Abend</span>
        </div>
        <div class="pot-winner-body">
          ${punchline ? `<p class="pot-punchline">${escape(punchline)}</p>` : ''}
          <h2>${escape(winner.title)}</h2>
          <div class="pot-portion-row">
            <span class="pot-portion-pill">${escape(winner.portion.label)}</span>
            <span class="pot-meta-pill">${kindLabel(winner.kind)} &middot; ${winner.year || 'Jahr offen'}</span>
            ${ratings.map(rating => `<span class="pot-meta-pill">${escape(rating)}</span>`).join('')}
          </div>
          ${winner.overview ? `<p class="film-overview">${escape(winner.overview)}</p>` : ''}
          <ul class="pot-reasons">${reasons.filter(Boolean).map(text => `<li>${escape(text)}</li>`).join('')}</ul>
          ${(winner.caveats || []).map(caveat => `<p class="caveat">${escape(caveat)}</p>`).join('')}
          ${logos ? `<p class="availability"><span class="provider-row">${logos}</span></p>` : ''}
          ${trailerLink(winner) ? `<p class="trailer">${trailerLink(winner)}</p>` : ''}
          <div class="pot-winner-actions">
            <button type="button" class="primary-button" id="pot-commit-pick" data-title-id="${escape(winner.id)}">Schauen wir!</button>
            <button type="button" class="secondary-button" id="pot-reflex-toggle" aria-expanded="${state.potReflexOpen}">Fuehlt sich nicht an</button>
          </div>
        </div>
      </article>`;

    $('#pot-reflex').hidden = !state.potReflexOpen;
    if (state.potReflexOpen) {
      const altKind = winner.kind === 'movie' ? 'tv' : 'movie';
      const altKindLabel = altKind === 'tv' ? 'Doch lieber Serie' : 'Doch lieber Film';
      $('#pot-reflex-options').innerHTML = `
        <button type="button" class="chip" data-pot-reflex="lighter">Zu anstrengend</button>
        <button type="button" class="chip" data-pot-reflex="shorter">Zu lang</button>
        <button type="button" class="chip" data-pot-reflex="flip-kind">${altKindLabel}</button>
        <button type="button" class="chip" data-pot-reflex="next">Naechster im Topf</button>`;
    }
  } else {
    $('#pot-reflex').hidden = true;
    const bn = tuned.bottleneck;
    const actionButton = !bn ? ''
      : bn.type === 'runtime' ? `<button type="button" class="primary-button" data-pot-relax="runtime" data-value="${bn.targetRuntime}">+${bn.addMinutes} Min. erlauben</button>`
      : bn.type === 'kind' ? '<button type="button" class="primary-button" data-pot-relax="kind">Film &amp; Serie zulassen</button>'
      : bn.type === 'no_new_series' ? '<button type="button" class="primary-button" data-pot-relax="no_new_series">Neue Serien zulassen</button>'
      : bn.type === 'no_epic' ? '<button type="button" class="primary-button" data-pot-relax="no_epic">Ueber 2,5h erlauben</button>'
      : bn.type === 'reflex_reset' ? '<button type="button" class="primary-button" data-pot-relax="reset">Alle wieder zeigen</button>' : '';
    $('#pot-stage-main').innerHTML = `
      <div class="pot-bottleneck">
        <p class="eyebrow">EHRLICHER ENGPASS</p>
        <h3>Gerade passt kein Titel sauber durch.</h3>
        <p>${escape(bn?.message || 'Alle Titel im Topf scheitern an Vetos, Reservierungen oder den aktuellen Grenzen.')}</p>
        ${actionButton}
      </div>`;
  }

  const bold = tuned.boldPick;
  if (winner && bold) {
    const addMin = Math.ceil(bold.softBlocks[0].deltaMinutes / 5) * 5;
    $('#pot-bold-pick').hidden = false;
    $('#pot-bold-pick').innerHTML = `<p><strong>Mutiger Wurf:</strong> &bdquo;${escape(bold.title)}&ldquo; liegt ganz vorn, sprengt euer Limit aber um ${bold.softBlocks[0].deltaMinutes} Min.</p><button type="button" class="secondary-button" data-pot-relax="runtime" data-value="${evalData.tuning.maxRuntime + addMin}" data-force-id="${escape(bold.id)}">+${addMin} Min. erlauben</button>`;
  } else {
    $('#pot-bold-pick').hidden = true;
    $('#pot-bold-pick').innerHTML = '';
  }

  $('#pot-tune-time').innerHTML = POT_TUNE_TIMES.map(item =>
    `<button type="button" class="chip" data-pot-tune-time="${item.value}" aria-pressed="${evalData.tuning.maxRuntime === item.value}">${escape(item.label)}</button>`).join('');
  $('#pot-tune-kind').innerHTML = POT_KINDS.map(item =>
    `<button type="button" class="chip" data-pot-tune-kind="${item.value}" aria-pressed="${evalData.tuning.kind === item.value}">${escape(item.label)}</button>`).join('');
  $('#pot-tune-load').innerHTML = POT_LOADS.map(item =>
    `<button type="button" class="chip" data-pot-tune-load="${item.value}" aria-pressed="${evalData.tuning.loadPreference === item.value}">${escape(item.label)}</button>`).join('');
  if (state.data.potNogos) {
    $('#pot-tune-nogos').innerHTML = Object.entries(state.data.potNogos).map(([key, nogo]) =>
      `<button type="button" class="chip" data-pot-tune-nogo="${key}" aria-pressed="${(evalData.tuning.nogos || []).includes(key)}">${escape(nogo.label)}</button>`).join('');
  }

  $('#pot-deck-summary').textContent = `Alle ${tuned.all.length} Titel im Topf ansehen`;
  $('#pot-deck-list').innerHTML = tuned.all.map(item => {
    const isWinner = winner?.id === item.id;
    const hard = item.hardBlocks.length > 0;
    const stamps = [
      ...item.hardBlocks.map(block => `<span class="pot-stamp">${escape(block.label)}</span>`),
      ...item.softBlocks.map(block => `<span class="pot-stamp">${escape(block.label)}</span>`),
      ...(item.skippedByReflex ? ['<span class="pot-stamp">Weitergeschoben</span>'] : []),
      ...(isWinner ? ['<span class="pot-stamp ok">Aktuelle Wahl</span>'] : [])
    ].join(' ');
    return `<div class="pot-deck-item${isWinner ? ' is-winner' : ''}${!item.eligible && !isWinner ? ' is-blocked' : ''}">${potThumbMarkup(item)}<div><strong>${escape(item.title)}</strong><small>${kindLabel(item.kind)} &middot; ${escape(item.portion.label)}</small>${stamps ? `<div>${stamps}</div>` : ''}</div>${!hard && !isWinner ? `<button type="button" class="text-button" data-pot-focus="${escape(item.id)}">Nach vorn</button>` : ''}</div>`;
  }).join('');
}

async function queryPotSuggest(rawQuery, immediate = false) {
  clearTimeout(potSuggestTimer);
  const query = rawQuery.trim();
  state.potSearchQuery = query;
  if (query.length < 2) {
    potSuggestVersion += 1;
    state.potSearch = [];
    renderPotSearchResults();
    return;
  }
  const lower = query.toLowerCase();
  const localHits = (state.data?.catalog || [])
    .filter(title => title.title.toLowerCase().includes(lower))
    .slice(0, 6);
  state.potSearch = localHits;
  renderPotSearchResults();

  const runRemote = async () => {
    const version = ++potSuggestVersion;
    try {
      const data = await api(`/api/pot/suggest?q=${encodeURIComponent(query)}`);
      if (version !== potSuggestVersion || state.potSearchQuery !== query) return;
      state.potSearch = data.titles || [];
      renderPotSearchResults();
    } catch (error) {
      if (immediate && version === potSuggestVersion) notice(error.message, true);
    }
  };

  if (immediate) await runRemote();
  else potSuggestTimer = setTimeout(() => { void runRemote(); }, 300);
}

async function addToPot(payload, switchFeedback = true) {
  const result = await api('/api/pot/items', { method: 'POST', data: payload });
  await load();
  if (switchFeedback) notice('In den Abend-Topf geworfen.');
  return result;
}

async function evaluatePot() {
  if (!state.profileIds.size) throw new Error('Bitte mindestens ein Profil auswaehlen.');
  if (!state.data?.pot?.active?.length) throw new Error('Wirf zuerst mindestens einen Titel in den Abend-Topf.');
  state.potBusy = true;
  state.potReflexOpen = false;
  renderPot();
  try {
    const data = await api('/api/pot/evaluate', {
      method: 'POST',
      data: {
        profileIds: [...state.profileIds],
        mood: state.potMood,
        maxRuntime: state.potMaxRuntime,
        kind: state.potKind,
        nogos: [...state.potNogos],
        note: state.potNote
      }
    });
    state.potEval = {
      engine: data.engine,
      fallbackReason: data.fallbackReason,
      evaluated: data.evaluated,
      tuning: { ...data.tuning, excludedIds: [], forceId: null }
    };
    state.potStageOpen = true;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) {
      state.potShuffling = true;
      renderPot();
      await new Promise(resolve => setTimeout(resolve, 650));
      state.potShuffling = false;
    }
    renderPot();
  } finally {
    state.potBusy = false;
    renderPot();
  }
}

function applyPotReflex(kind) {
  const evalData = state.potEval;
  if (!evalData) return;
  const tuned = potClientTune(evalData.evaluated, evalData.tuning);
  const current = tuned.winner;
  if (!current) return;
  const tuning = evalData.tuning;
  tuning.forceId = null;
  if (kind === 'lighter') {
    tuning.loadPreference = 'lighter';
    tuning.excludedIds = [...new Set([...(tuning.excludedIds || []), current.id])];
  } else if (kind === 'shorter') {
    const curMin = current.portion?.minutes || 120;
    const lower = [150, 110, 90, 60].find(limit => limit < curMin);
    tuning.maxRuntime = lower ?? Math.max(30, curMin - 15);
    tuning.excludedIds = [...new Set([...(tuning.excludedIds || []), current.id])];
  } else if (kind === 'flip-kind') {
    tuning.kind = current.kind === 'movie' ? 'tv' : 'movie';
  } else if (kind === 'next') {
    tuning.excludedIds = [...new Set([...(tuning.excludedIds || []), current.id])];
  }
  state.potReflexOpen = false;
  renderPotStage();
}

async function commitPotPick(titleId) {
  const evalData = state.potEval;
  const tuned = evalData ? potClientTune(evalData.evaluated, evalData.tuning) : null;
  const leftoverNotes = {};
  if (tuned) {
    for (const item of tuned.all) {
      if (item.id === titleId) continue;
      if (tuned.runnerUp?.id === item.id) leftoverNotes[item.id] = 'War knapp';
      else if (item.softBlocks?.[0]?.label) leftoverNotes[item.id] = item.softBlocks[0].label;
      else if (item.hardBlocks?.[0]?.label) leftoverNotes[item.id] = item.hardBlocks[0].label;
      else leftoverNotes[item.id] = 'Im Topf geblieben';
    }
  }
  await api('/api/pot/pick', {
    method: 'POST',
    data: {
      titleId,
      profileIds: [...state.profileIds],
      mood: evalData?.tuning?.mood || state.potMood,
      leftoverNotes
    }
  });
  state.potEval = null;
  state.potStageOpen = false;
  state.potReflexOpen = false;
  await load();
  notice('Viel Spass heute Abend! Die uebrigen Titel warten im Restetopf.');
}

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  if (button.dataset.tab) { showTab(button.dataset.tab); return; }
  if (button.dataset.close) { $(`#${button.dataset.close}`).close(); return; }
  if (!state.data) return;
  if (button.hasAttribute('data-restart-selection')) { void run(() => recommend()); return; }
  if (button.hasAttribute('data-retry-slot')) {
    const index = Number(button.dataset.retrySlot);
    state.slotStates[index] = { ...state.slotStates[index], error: null, failed: false };
    void refillSelection();
    return;
  }
  if (button.dataset.viewingTitle) { void run(() => openViewing(button.dataset.viewingTitle, button.dataset.viewingProfile)); return; }
  if (button.hasAttribute('data-no-open')) {
    const id = button.dataset.titleId;
    state.noAsk = state.noAsk?.titleId === id ? null : { titleId: id, reaction: null };
    renderResults();
    return;
  }
  if (button.dataset.noHow) {
    const reaction = button.dataset.noHow;
    // "Heute Abend nicht" is a shared decision. The personal ones ask who only when several people are selected.
    if (reaction === 'not_today' || state.profileIds.size === 1) {
      void run(() => reactToSuggestion({ dataset: { titleId: button.dataset.titleId, reaction } }));
    } else {
      state.noAsk = { titleId: button.dataset.titleId, reaction };
      renderResults();
    }
    return;
  }
  if (button.hasAttribute('data-no-cancel')) { state.noAsk = null; renderResults(); return; }
  if (button.dataset.thumb) { pressThumb(button.dataset.thumb); return; }
  if (button.dataset.watchNow) {
    state.profileIds = new Set(button.dataset.profileIds.split(','));
    renderControls();
    showTab('tonight');
    $('#results-heading').scrollIntoView({ behavior: 'smooth', block: 'start' });
    void run(() => recommend(false, button.dataset.watchNow));
    return;
  }
  if (button.dataset.reaction) { void run(() => reactToSuggestion(button)); return; }
  if (button.id === 'undo-today') {
    void run(async () => {
      const undo = state.undo;
      if (!undo) return;
      state.slateRevision += 1;
      await api('/api/feedback', { method: 'POST', data: { titleId: undo.card.id, profileIds: undo.profileIds, reaction: `undo_${undo.kind === 'not_today' ? 'today' : undo.kind}` } });
      await load();
      if (state.result === undo.result) {
        const valid = await api('/api/recommendations', { method: 'POST', data: {
          ...undo.result.context, operation: 'reconcile',
          visibleTitles: [{ id: undo.card.id, recommendationType: undo.card.recommendationType, reasonCode: undo.card.reasonCode }]
        } });
        if (state.result === undo.result && valid.titles.some(title => title.id === undo.card.id)) {
          state.result.titles[undo.index] = undo.card;
          state.slotStates[undo.index] = { version: (state.slotStates[undo.index]?.version || 0) + 1, loading: false, error: null };
        }
      }
      state.undo = null;
      await syncSelection();
      notice(undo.kind === 'not_today' ? 'Titel wieder fuer heute zugelassen.' : 'Titel wieder zugelassen.');
    });
    return;
  }
  if (button.dataset.searchSelect) { selectSearchTitle(button.dataset.searchSelect); return; }
  if (button.dataset.searchStep) {
    const index = state.search.findIndex(title => title.id === state.searchSelectedId);
    selectSearchTitle(state.search[(index + Number(button.dataset.searchStep) + state.search.length) % state.search.length].id, true);
    return;
  }
  if (button.id === 'search-clear' || button.hasAttribute('data-search-dismiss')) { clearSearch(); return; }
  if (button.id === 'search-detail-toggle') {
    state.searchExpanded = !state.searchExpanded;
    renderSearch();
    $('#search-detail-toggle').focus({ preventScroll: true });
    return;
  }
  if (button.dataset.viewer) {
    const id = button.dataset.viewer;
    if (state.profileIds.has(id)) state.profileIds.delete(id);
    else state.profileIds.add(id);
    renderControls(); renderPot(); invalidate(); return;
  }
  if (button.dataset.potAdd) { void run(() => addToPot({ titleId: button.dataset.potAdd })); return; }
  if (button.dataset.potAddSource) {
    const sourceId = button.dataset.potAddSource;
    const isLocal = state.data.catalog.some(title => title.id === sourceId);
    void run(async () => {
      clearTimeout(potSuggestTimer);
      potSuggestVersion += 1;
      await addToPot(isLocal ? { titleId: sourceId } : { sourceId });
      state.potSearch = []; state.potSearchQuery = '';
      if ($('#pot-search-input')) $('#pot-search-input').value = '';
      renderPot();
    });
    return;
  }
  if (button.dataset.potAddManual) {
    const kind = button.dataset.potAddManual;
    const title = state.potSearchQuery.trim();
    if (!title) return;
    void run(async () => {
      clearTimeout(potSuggestTimer);
      potSuggestVersion += 1;
      await addToPot({ title, kind });
      state.potSearch = []; state.potSearchQuery = '';
      $('#pot-search-input').value = '';
      renderPot();
    });
    return;
  }
  if (button.id === 'pot-search-clear') {
    clearTimeout(potSuggestTimer);
    potSuggestVersion += 1;
    state.potSearch = []; state.potSearchQuery = '';
    $('#pot-search-input').value = '';
    renderPotSearchResults();
    return;
  }
  if (button.dataset.potRemove) {
    const id = button.dataset.potRemove;
    void run(async () => {
      await api(`/api/pot/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    });
    return;
  }
  if (button.dataset.potBoost) {
    const titleId = button.dataset.potBoost;
    const profileId = button.dataset.profileId;
    const item = (state.data.pot?.active || []).find(entry => entry.titleId === titleId);
    if (!item) return;
    const current = new Set(item.boostProfileIds || []);
    if (!current.delete(profileId)) current.add(profileId);
    void run(async () => {
      await api(`/api/pot/items/${encodeURIComponent(titleId)}`, { method: 'PATCH', data: { boostProfileIds: [...current] } });
      await load();
    });
    return;
  }
  if (button.id === 'pot-clear') {
    void run(async () => { await api('/api/pot/items?status=active', { method: 'DELETE' }); await load(); notice('Topf geleert.'); });
    return;
  }
  if (button.id === 'pot-clear-leftover') {
    void run(async () => { await api('/api/pot/items?status=leftover', { method: 'DELETE' }); await load(); notice('Restetopf geleert.'); });
    return;
  }
  if (button.id === 'pot-restore-all') {
    void run(async () => {
      for (const item of state.data.pot?.leftover || []) {
        await api(`/api/pot/items/${encodeURIComponent(item.titleId)}`, { method: 'PATCH', data: { status: 'active' } });
      }
      await load();
      notice('Restetopf wieder eingeworfen.');
    });
    return;
  }
  if (button.dataset.potMood) { state.potMood = button.dataset.potMood; renderPot(); return; }
  if (button.dataset.potTime !== undefined) { state.potMaxRuntime = Number(button.dataset.potTime); renderPot(); return; }
  if (button.dataset.potKind) { state.potKind = button.dataset.potKind; renderPot(); return; }
  if (button.dataset.potNogo) {
    const key = button.dataset.potNogo;
    if (!state.potNogos.delete(key)) state.potNogos.add(key);
    renderPot(); return;
  }
  if (button.id === 'pot-evaluate') { void run(evaluatePot); return; }
  if (button.id === 'pot-back') { state.potStageOpen = false; state.potReflexOpen = false; renderPot(); return; }
  if (button.id === 'pot-reflex-toggle') { state.potReflexOpen = !state.potReflexOpen; renderPotStage(); return; }
  if (button.dataset.potReflex) { applyPotReflex(button.dataset.potReflex); return; }
  if (button.id === 'pot-commit-pick') { void run(() => commitPotPick(button.dataset.titleId)); return; }
  if (button.dataset.potTuneTime !== undefined && state.potEval) {
    state.potEval.tuning.maxRuntime = Number(button.dataset.potTuneTime);
    state.potEval.tuning.forceId = null;
    renderPotStage(); return;
  }
  if (button.dataset.potTuneKind && state.potEval) {
    state.potEval.tuning.kind = button.dataset.potTuneKind;
    state.potEval.tuning.forceId = null;
    renderPotStage(); return;
  }
  if (button.dataset.potTuneLoad && state.potEval) {
    state.potEval.tuning.loadPreference = button.dataset.potTuneLoad;
    state.potEval.tuning.forceId = null;
    renderPotStage(); return;
  }
  if (button.dataset.potTuneNogo && state.potEval) {
    const key = button.dataset.potTuneNogo;
    const set = new Set(state.potEval.tuning.nogos || []);
    if (!set.delete(key)) set.add(key);
    state.potEval.tuning.nogos = [...set];
    state.potEval.tuning.forceId = null;
    renderPotStage(); return;
  }
  if (button.dataset.potRelax && state.potEval) {
    const type = button.dataset.potRelax;
    const tuning = state.potEval.tuning;
    if (type === 'runtime') tuning.maxRuntime = Number(button.dataset.value);
    else if (type === 'kind') tuning.kind = 'any';
    else if (type === 'no_new_series') tuning.nogos = (tuning.nogos || []).filter(key => key !== 'no_new_series');
    else if (type === 'no_epic') tuning.nogos = (tuning.nogos || []).filter(key => key !== 'no_epic');
    else if (type === 'reset') tuning.excludedIds = [];
    tuning.forceId = button.dataset.forceId || null;
    renderPotStage(); return;
  }
  if (button.dataset.potFocus && state.potEval) {
    state.potEval.tuning.forceId = button.dataset.potFocus;
    state.potReflexOpen = false;
    renderPotStage(); return;
  }
  if (button.dataset.potQuickRate) {
    const rating = Number(button.dataset.potQuickRate);
    const titleId = button.dataset.titleId;
    const profileId = button.dataset.profileId;
    void run(async () => {
      await api('/api/reviews', { method: 'POST', data: { profileId, titleId, rating, status: 'watched', note: '' } });
      await load();
      notice('Bewertung gespeichert.');
    });
    return;
  }
  if (button.id === 'pot-followup-dismiss') {
    void run(async () => { await api('/api/pot/pick/dismiss', { method: 'POST', data: {} }); await load(); });
    return;
  }
  if (button.dataset.mood) { state.mood = button.dataset.mood; renderControls(); invalidate(); return; }
  if (button.dataset.occasion) { applyOccasion(button.dataset.occasion); return; }
  if (button.dataset.genre) {
    const key = button.dataset.genre;
    const next = { '': 'must', must: 'not', not: '' }[state.genreFilter[key] || ''];
    if (next) state.genreFilter[key] = next;
    else delete state.genreFilter[key];
    renderControls(); invalidate(); return;
  }
  if (button.dataset.content) {
    const key = button.dataset.content;
    if (!state.avoidContent.delete(key)) state.avoidContent.add(key);
    renderControls(); invalidate(); return;
  }
  if (button.dataset.provider) {
    const id = Number(button.dataset.provider);
    const current = state.data.settings.providers;
    const next = current.includes(id) ? current.filter(value => value !== id) : [...current, id];
    savingProviders = true;
    renderControls();
    providerSave = api('/api/settings', { method: 'PUT', data: { providers: next } }).then(settings => {
      state.data.settings = settings; renderControls(); invalidate();
    }).catch(error => { notice(error.message, true); }).finally(() => {
      savingProviders = false;
      renderControls();
    });
    return;
  }
  if (button.dataset.profileEdit) { openProfile(button.dataset.profileEdit); return; }
  if (button.dataset.review) { void run(() => openReview(button.dataset.review, button.dataset.profile)); return; }
  if (button.dataset.searchReview) {
    void run(async () => {
      const id = button.dataset.searchReview;
      const profileId = state.searchProfileId;
      state.searchReviewBusy = true;
      renderSearch();
      try {
        const local = state.data.catalog.find(title => title.id === id);
        if (!local || (local.source === 'starter' && state.data.integrations.tmdb)) {
          await api('/api/catalog', { method: 'POST', data: { sourceId: id } });
          await load();
        }
        openReview(id, profileId);
      } finally { state.searchReviewBusy = false; renderSearch(); }
    }); return;
  }
  const actions = {
    recommend: () => recommend(), 'other-three': () => recommend(true),
    'filters-reset': () => { resetFilters(); renderControls(); invalidate(); },
    'reset-round': () => recommend(), 'profile-add': () => openProfile(),
    'profile-add-settings': () => openProfile(), 'manual-open': () => { $('#manual-form').reset(); $('#manual-dialog').showModal(); },
    'viewing-latest': saveLatestEpisode,
    'review-delete': async () => {
      const form = $('#review-form');
      await api('/api/reviews', { method: 'DELETE', data: { profileId: form.elements.profileId.value, titleId: form.elements.titleId.value } });
      $('#review-dialog').close(); await load(); await syncSelection(); notice('Bewertung geloescht.');
    }
  };
  if (actions[button.id]) void run(actions[button.id]);
});

document.addEventListener('change', event => {
  if (event.target.id === 'use-model') {
    const next = Boolean(event.target.checked);
    if (state.data?.settings) state.data.settings.useModel = next;
    providerSave = providerSave.then(() => api('/api/settings', { method: 'PUT', data: { useModel: next } }).then(settings => {
      if (state.data) state.data.settings = settings;
    }).catch(error => { notice(error.message, true); }));
    invalidate();
    return;
  }
  if (['kind', 'max-runtime', 'min-year', 'min-rating', 'language', 'max-fsk', 'ended-only', 'show-seen'].includes(event.target.id)) invalidate();
  if (['history-profile', 'history-sort'].includes(event.target.id)) renderHistory();
  if (event.target.id === 'review-profile') fillReview();
  if (event.target.id === 'viewing-profile') fillViewing();
  if (event.target.closest('#review-viewing') && ['season', 'episode'].includes(event.target.name)) {
    const form = $('#review-form');
    if (!form.elements.viewingState.value) form.elements.viewingState.value = viewingFor(form.elements.titleId.value, form.elements.profileId.value).state;
    syncBinged();
  }
  if (event.target.id === 'review-no-rating') syncNoRating();
  if (event.target.id === 'review-viewing-state') syncBinged();
  if (event.target.id === 'review-binged') $('#review-form').elements.viewingState.value = event.target.checked ? 'caught_up' : '';
  if (event.target.id === 'search-profile') {
    state.searchProfileId = event.target.value;
    renderSearch();
    $('#search-profile').focus({ preventScroll: true });
  }
});

document.addEventListener('input', event => {
  if (event.target.id === 'review-rating') syncThumbs();
  if (event.target.id === 'pot-note') state.potNote = event.target.value;
  if (event.target.id === 'pot-search-input') void queryPotSuggest(event.target.value, false);
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && state.searchExpanded && !document.querySelector('dialog[open]')) {
    state.searchExpanded = false;
    renderSearch();
    $('#search-detail-toggle').focus({ preventScroll: true });
  }
  if (!['ArrowDown', 'ArrowUp'].includes(event.key) || !event.target.closest('[data-search-select]')) return;
  const buttons = [...document.querySelectorAll('[data-search-select]')];
  const next = buttons[buttons.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next) { event.preventDefault(); next.focus(); }
});

document.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target;
  const submit = form.querySelector('[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  void run(async () => {
    try {
      if (form.id === 'profile-form') {
        const id = form.elements.profileId.value;
        const profile = await api(id ? `/api/profiles/${encodeURIComponent(id)}` : '/api/profiles', {
          method: id ? 'PUT' : 'POST', data: { name: form.elements.name.value }
        });
        if (!id) state.profileIds.add(profile.id);
        $('#profile-dialog').close(); await load(); if (!id) invalidate(); else renderResults(); notice('Profil gespeichert.');
      }
      if (form.id === 'review-form') {
        const viewing = form.elements.viewingState.value && !$('#review-viewing').hidden ? {
          ...viewingFor(form.elements.titleId.value, form.elements.profileId.value),
          state: form.elements.viewingState.value,
          season: form.elements.season.value ? Number(form.elements.season.value) : null,
          episode: form.elements.episode.value ? Number(form.elements.episode.value) : null
        } : undefined;
        await api('/api/reviews', { method: 'POST', data: {
          profileId: form.elements.profileId.value, titleId: form.elements.titleId.value,
          rating: form.elements.noRating.checked || form.elements.rating.value === '' ? null : Number(form.elements.rating.value),
          status: form.elements.noRating.checked || form.elements.rating.value === '' ? 'abandoned' : 'watched', note: form.elements.note.value, viewing
        } });
        if (form.elements.titleId.value === state.searchSelectedId) state.searchProfileId = form.elements.profileId.value;
        $('#review-dialog').close(); await load(); await syncSelection(); notice('Gespeichert. Die anderen Vorschlaege bleiben erhalten.');
      }
      if (form.id === 'viewing-form') {
        const title = state.data.catalog.find(title => title.id === form.elements.titleId.value);
        const reservedProfileIds = title.kind === 'tv'
          ? [...document.querySelectorAll('#viewing-co-viewers input:checked')].map(input => input.value) : undefined;
        if (reservedProfileIds?.length === 1) throw new Error('Bitte mindestens zwei Personen reservieren oder die Auswahl leeren.');
        await api('/api/viewing', { method: 'POST', data: {
          titleId: title.id, profileId: form.elements.profileId.value,
          state: title.kind === 'tv' ? form.elements.state.value : 'unknown',
          season: title.kind === 'tv' && form.elements.season.value ? Number(form.elements.season.value) : null,
          episode: title.kind === 'tv' && form.elements.episode.value ? Number(form.elements.episode.value) : null,
          blocked: form.elements.blocked.checked, reservedProfileIds
        } });
        $('#viewing-dialog').close();
        await load();
        await syncSelection();
        notice('Stand gespeichert. Eure Noten und Notizen bleiben unveraendert.');
      }
      if (form.id === 'pot-search-form') {
        const query = $('#pot-search-input').value.trim();
        if (query.length < 2) return;
        submit.textContent = 'Suche ...';
        await queryPotSuggest(query, true);
      }
      if (form.id === 'search-form') {
        const query = $('#search-query').value.trim();
        const version = ++searchRequestVersion;
        submit.textContent = 'Suchen ...';
        $('#search-results').setAttribute('aria-busy', 'true');
        const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
        if (version !== searchRequestVersion) return;
        state.searchQuery = query;
        state.search = data.titles;
        state.searchSelectedId = state.search[0]?.id || null;
        state.searchExpanded = false;
        renderSearch();
      }
      if (form.id === 'manual-form') {
        const values = form.elements;
        const title = await api('/api/catalog', { method: 'POST', data: {
          title: values.title.value, kind: values.kind.value, year: values.year.value ? Number(values.year.value) : null,
          runtime: values.runtime.value ? Number(values.runtime.value) : null, overview: values.overview.value,
          genres: [...values.genres.selectedOptions].map(option => option.value)
        } });
        $('#manual-dialog').close(); await load(); renderResults(); openReview(title.id);
      }
    } finally {
      submit.disabled = false;
      if (form.id === 'search-form') {
        submit.textContent = 'Suchen';
        $('#search-results').removeAttribute('aria-busy');
      }
      if (form.id === 'pot-search-form') submit.textContent = 'Suchen';
    }
  });
});

void run(() => load(true));

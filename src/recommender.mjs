export const MOODS = {
  any: { label: 'Ganz offen', genres: [], description: 'Kein Genre-Bonus. Geschmack und weitere Signale entscheiden.' },
  relaxed: { label: 'Kopf aus', genres: ['comedy', 'family', 'animation', 'adventure'], description: 'Bevorzugt Komoedie, Familie, Animation und Abenteuer. Das garantiert keine entspannte Handlung.' },
  light: { label: 'Leicht, aber nicht belanglos', genres: ['comedy', 'drama', 'family'], description: 'Bevorzugt Komoedie, Drama und Familie, besonders in Kombination. Die Genres allein verraten nicht, wie leicht ein Titel wirklich ist.' },
  thrilling: { label: 'Spannung', genres: ['thriller', 'crime', 'mystery', 'action'], description: 'Bevorzugt Thriller, Krimi, Mystery und Action.' },
  thoughtful: { label: 'Zum Nachdenken', genres: ['drama', 'scifi', 'documentary', 'history'], description: 'Bevorzugt Drama, Science-Fiction, Dokumentation und Geschichte.' },
  warm: { label: 'Etwas fuers Herz', genres: ['romance', 'comedy', 'family'], description: 'Bevorzugt Romantik, Komoedie und Familie. Das garantiert keine warmherzige Handlung.' },
  christmas: { label: 'Weihnachtsfilm', genres: [], description: 'Nur Filme, die TMDB mit dem Stichwort Christmas kennzeichnet. Ohne TMDB-Daten kann die Auswahl leer sein.' }
};

const stopWords = new Set('eine einer einen einem eines der die das den dem des und oder mit sich von fuer ist ein auf im in zu ueber an am um als aus nach wird werden sind nicht the a an of to and is with on for'.split(' '));
const round = value => Math.round(value * 10) / 10;

function words(title) {
  return new Set((title.overview || '').toLowerCase().match(/[\p{L}]{4,}/gu)?.filter(word => !stopWords.has(word)) || []);
}

function similarity(left, right) {
  const genres = left.genres.filter(genre => right.genres.includes(genre)).length /
    Math.max(1, new Set([...left.genres, ...right.genres]).size);
  const a = words(left);
  const b = words(right);
  const content = [...a].filter(word => b.has(word)).length / Math.max(1, Math.min(a.size, b.size));
  return genres * 0.85 + content * 0.15;
}

export const FAVORITE_RATING = 7.5;
const RECENT_YEARS = 10;
// Personal fit varies only by about 0.6 points, so even a small bonus is a strong nudge.
const RECOMMENDATION_BONUS = 0.15;
const RECOMMENDATION_CAP = 0.3;
const INTEREST_BONUS = 0.1;

// Older titles lose a little fit. Only new suggestions are affected, never series someone is already following.
export function agePenalty(title, now = Date.now()) {
  if (!Number.isInteger(title.year)) return 0;
  const age = new Date(now).getUTCFullYear() - title.year;
  return Math.min(0.6, Math.max(0, age - RECENT_YEARS) * 0.03);
}

// TMDB recommendations that point at a title someone in the selection rated highly.
export function recommendedSeeds(title, lookup, reviews, options) {
  const seeds = [];
  for (const seedId of title.recommendedBy || []) {
    const seed = lookup.get(seedId);
    const rating = Math.max(0, ...reviews.filter(review => options.profileIds.includes(review.profileId) &&
      review.titleId === seedId && review.rating >= FAVORITE_RATING).map(review => review.rating));
    if (seed && rating) seeds.push({ title: seed.title, rating });
  }
  return seeds.sort((a, b) => b.rating - a.rating);
}

// Favourites seed TMDB recommendations. Very old ones are skipped, because their neighbours would be old too.
export function favouriteSeeds(catalog, reviews, options, now = Date.now()) {
  const lookup = new Map(catalog.map(title => [title.id, title]));
  const thisYear = new Date(now).getUTCFullYear();
  const best = new Map();
  for (const review of reviews) {
    const title = lookup.get(review.titleId);
    if (!options.profileIds.includes(review.profileId) || !(review.rating >= FAVORITE_RATING) || !title?.tmdbId ||
      !Number.isInteger(title.year) || thisYear - title.year > 15 || (options.kind !== 'any' && title.kind !== options.kind)) continue;
    if (!best.has(title.id) || review.rating > best.get(title.id).rating) best.set(title.id, { title, rating: review.rating });
  }
  return [...best.values()].sort((a, b) => b.rating - a.rating || b.title.year - a.title.year).slice(0, 8)
    .map(({ title }) => ({ id: title.id, kind: title.kind, tmdbId: title.tmdbId }));
}

export const NO_FILTERS = {
  mustGenres: [], avoidGenres: [], minRating: 0, language: 'any', maxCertification: 0,
  avoidContent: [], endedOnly: false, showSeen: false
};

export function eligibleTitles(catalog, reviews, options, now = Date.now()) {
  const filter = key => options[key] ?? NO_FILTERS[key];
  const languages = FILTER_LANGUAGES[filter('language')] || [];
  return catalog.filter(title => {
    const context = viewingContext(title, reviews, options, now);
    if (context.blocked || (context.reviewedMovie && !filter('showSeen')) || context.type === 'caught_up' || options.excludeIds?.includes(title.id)) return false;
    if (context.type === 'rediscovery') {
      if (options.operation === 'refill') return false;
      if (options.operation === 'reconcile') {
        if (!options.preservedRediscoveryIds?.includes(title.id)) return false;
      } else if ((options.round || 1) % 5 !== 0 || context.rediscoveredToday) return false;
    }
    if (options.kind !== 'any' && title.kind !== options.kind) return false;
    if (options.mood === 'christmas' && (title.kind !== 'movie' || title.christmas !== true)) return false;
    // The year filter decides what to start, so series already being followed stay visible.
    const following = ['continue', 'new_episodes'].includes(context.type);
    if (options.minYear && !following && !(title.year >= options.minYear)) return false;
    if (options.maxRuntime && (!title.runtime || title.runtime > options.maxRuntime)) return false;
    if (filter('mustGenres').some(genre => !title.genres.includes(genre)) ||
      filter('avoidGenres').some(genre => title.genres.includes(genre))) return false;
    // Titles without a known value fail an active filter, like titles without a runtime fail a time limit.
    if (filter('minRating') && !((title.ratings?.imdb ?? title.ratings?.tmdb) >= filter('minRating'))) return false;
    if (languages.length && !languages.includes(title.originalLanguage)) return false;
    if (filter('maxCertification') && !(Number.isInteger(title.certification) && title.certification <= filter('maxCertification'))) return false;
    if (filter('avoidContent').some(flag => title.contentFlags?.includes(flag))) return false;
    if (filter('endedOnly') && title.kind === 'tv' && title.status !== 'Ended' && !following) return false;
    if (!options.providers.length) return true;
    const availability = title.availability;
    const age = now - Date.parse(availability?.checkedAt);
    return availability?.region === 'DE' && Number.isFinite(age) && age >= 0 && age < 86400000 &&
      availability.providers.some(provider => options.providers.includes(provider.id));
  });
}

export function groupScore(scores) {
  return 0.7 * Math.min(...scores) + 0.3 * scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

export function reasonChoices(title, catalog, reviews, options, now = Date.now()) {
  const context = viewingContext(title, reviews, options, now);
  const choices = { limited: 'Fuer diesen Vorschlag gibt es keinen eindeutigen persoenlichen Anknuepfungspunkt.' };
  if (options.mood === 'christmas' && title.kind === 'movie' && title.christmas === true) {
    choices.mood = 'TMDB kennzeichnet diesen Film mit dem Stichwort Christmas.';
  }
  if (title.genres.some(genre => MOODS[options.mood].genres.includes(genre))) {
    choices.mood = `Die Genres passen zu eurer heutigen Tagesform "${MOODS[options.mood].label}".`;
  }
  const lookup = new Map(catalog.map(item => [item.id, item]));
  const reference = reviews.filter(review => options.profileIds.includes(review.profileId) && review.rating >= 7 &&
    lookup.has(review.titleId) && review.titleId !== title.id &&
    title.genres.some(genre => lookup.get(review.titleId).genres.includes(genre)))
    .map(review => ({ review, title: lookup.get(review.titleId), match: similarity(title, lookup.get(review.titleId)) }))
    .sort((a, b) => b.match - a.match)[0];
  if (reference) choices.genre = `Ein ausgewaehltes Profil hat "${reference.title.title}" mit ${reference.review.rating.toFixed(1)} / 10 bewertet. Dieser Titel teilt Genres damit.`;
  const [seed] = recommendedSeeds(title, lookup, reviews, options);
  if (seed) choices.recommended = `TMDB empfiehlt diesen Titel zu "${seed.title}", das mit ${seed.rating.toFixed(1)} / 10 bewertet wurde.`;
  if (context.viewers.some(viewer => viewer.interested)) choices.interest = 'In der aktuellen Personenauswahl besteht Interesse an diesem Titel. Das ist noch keine Inhaltsnote.';
  if (context.type === 'rediscovery') choices.rediscovery = 'Gelegentlich ein neuer Blick auf eine bereits ausprobierte oder zurueckgestellte Serie. Die fruehere Inhaltsnote wird dadurch nicht verbessert.';
  if (context.type === 'continue') choices.continue = 'Diese Serie ist als laufend markiert. Ob und wo ihr heute weiterschauen moechtet, entscheidet ihr.';
  if (context.type === 'new_episodes') choices.new_episodes = 'Neuere, bereits ausgestrahlte Folgen wurden seit eurem gespeicherten Stand gemeldet. Die Verfuegbarkeit im Abo bitte pruefen.';
  return choices;
}

function dayHash(id, day) {
  let hash = 2166136261;
  for (const character of `${day}|${id}`) hash = Math.imul(hash ^ character.codePointAt(0), 16777619) >>> 0;
  return hash;
}

// Equal scores rotate daily instead of favouring titles that start with early letters.
export function tieBreak(a, b, now = Date.now()) {
  const day = berlinDay(now);
  return dayHash(a.id, day) - dayHash(b.id, day) || a.title.localeCompare(b.title);
}

export function describeSuggestion(title, catalog, reviews, options, now = Date.now()) {
  const context = viewingContext(title, reviews, options, now);
  const known = new Set(catalog.map(item => item.id));
  const reasonOptions = reasonChoices(title, catalog, reviews, options, now);
  const reasonCode = reasonOptions[context.type] ? context.type : ['recommended', 'genre', 'mood', 'interest'].find(code => reasonOptions[code]) || 'limited';
  const caveats = [];
  if (options.profileIds.some(id => !reviews.some(review => review.profileId === id && known.has(review.titleId)))) caveats.push('Mindestens ein Profil hat noch keine Historie.');
  if (!title.availability) caveats.push('Streamingverfuegbarkeit unbekannt.');
  else if (now - Date.parse(title.availability.checkedAt) >= 86400000) caveats.push('Streamingdaten sind aelter als 24 Stunden.');
  if (options.maxRuntime && title.kind === 'tv') caveats.push('Die Dauer bezieht sich auf eine typische Folge, nicht die ganze Staffel.');
  if (title.kind === 'tv' && context.type !== 'new') {
    caveats.push('Serien-Verfuegbarkeit bestaetigt keine bestimmte Staffel oder Folge. Bitte beim Anbieter pruefen.');
    if (options.profileIds.length > 1) caveats.push('Serienstaende pro Profil beachten; ein gemeinsamer naechster Episodenstand wird nicht angenommen.');
  }
  if (context.type === 'rediscovery') caveats.push('Schon ausprobiert oder zurueckgestellt. Eure alte Bewertung bleibt unveraendert.');
  if (context.reviewedMovie) caveats.push('Schon gesehen: mindestens ein ausgewaehltes Profil hat diesen Film bewertet.');
  return {
    reason: reasonOptions[reasonCode], reasonCode, reasonOptions, caveats,
    moodMatch: options.mood === 'christmas' ? title.kind === 'movie' && title.christmas === true
      : title.genres.some(genre => MOODS[options.mood].genres.includes(genre)),
    recommendationType: context.type, viewerStates: context.viewers, lastRediscoveredDay: context.lastRediscoveredDay
  };
}

export function rankTitles(candidates, catalog, reviews, options, now = Date.now()) {
  const lookup = new Map(catalog.map(title => [title.id, title]));
  return candidates.map(title => {
    const facts = describeSuggestion(title, catalog, reviews, options, now);
    const viewerScores = options.profileIds.map(profileId => {
      const history = reviews.filter(review => review.profileId === profileId && lookup.has(review.titleId));
      const evidence = history.map(review => ({
        review, title: lookup.get(review.titleId), similarity: similarity(title, lookup.get(review.titleId))
      })).filter(item => item.similarity > 0.05);
      const weight = evidence.reduce((sum, item) => sum + item.similarity, 0);
      // "Eher nicht" acts like a fading dislike of similar titles, never as a content grade.
      const leaning = (options.feedback || []).filter(item => item.profileId === profileId && item.titleId !== title.id)
        .map(item => ({ weight: leaningWeight(item.leaningAt, now), other: lookup.get(item.titleId) }))
        .filter(item => item.weight > 0 && item.other)
        .map(item => item.weight * similarity(title, item.other)).filter(value => value > 0.05);
      const leaningTotal = leaning.reduce((sum, value) => sum + value, 0);
      const adjustment = (evidence.reduce((sum, item) =>
        sum + ((item.review.rating ?? 3) - 6.5) * item.similarity, 0) - 3.5 * leaningTotal) / (0.65 + weight + leaningTotal);
      const interest = facts.viewerStates.find(viewer => viewer.profileId === profileId).interested ? INTEREST_BONUS : 0;
      const exact = Math.max(1, Math.min(10, 6.5 + adjustment + interest));
      return { profileId, score: round(exact), exact, historyCount: history.length, evidence };
    });
    const moodHits = title.genres.filter(genre => MOODS[options.mood].genres.includes(genre)).length;
    const moodBonus = Math.min(0.9, moodHits * 0.45);
    // Audience consensus is a small tie-breaker, not a substitute for personal taste.
    const external = title.ratings.imdb ?? title.ratings.tmdb;
    const rt = title.ratings.rottenTomatoes;
    const consensusBonus = (typeof external === 'number' ? (external - 6.5) * 0.08 : 0) +
      (typeof rt === 'number' ? (rt - 60) * 0.002 : 0);
    const recommended = recommendedSeeds(title, lookup, reviews, options).length;
    const fitAdjust = Math.min(RECOMMENDATION_CAP, RECOMMENDATION_BONUS * recommended) - (facts.recommendationType === 'new' ? agePenalty(title, now) : 0);
    const score = groupScore(viewerScores.map(viewer => viewer.score)) + moodBonus + consensusBonus + fitAdjust;
    const sortScore = groupScore(viewerScores.map(viewer => viewer.exact)) + moodBonus + consensusBonus + fitAdjust;
    const caveats = [...facts.caveats];
    // Name the situation correctly: a disagreement between people is not the same as everyone expecting a weak fit.
    const lowFit = viewerScores.filter(viewer => viewer.score < 5).length;
    if (lowFit === viewerScores.length) caveats.push(`Passt voraussichtlich weniger zu ${viewerScores.length > 1 ? 'eurer' : 'deiner'} bisherigen Historie.`);
    else if (lowFit) caveats.push('Moeglicher Geschmackskonflikt in eurer Auswahl.');
    return {
      ...title, ...facts, score: round(score), sortScore, fitAdjust,
      viewerScores: viewerScores.map(({ evidence: unused, exact: unusedExact, ...viewer }) => viewer),
      caveats, engine: 'local'
    };
  }).sort((a, b) => b.sortScore - a.sortScore || tieBreak(a, b, now));
}

function chooseRegular(ranked) {
  if (ranked.length <= 3) return ranked.map((title, index) => ({ ...title, lane: ['Bester Treffer', 'Auch eine gute Idee', 'Zum Entdecken'][index] }));
  const first = ranked[0];
  const second = ranked.slice(1).find(title => title.kind !== first.kind) || ranked[1];
  const remaining = ranked.filter(title => title.id !== first.id && title.id !== second.id);
  const third = remaining.slice().sort((a, b) =>
    (b.score - similarity(b, first) * 1.2) - (a.score - similarity(a, first) * 1.2))[0];
  return [
    { ...first, lane: 'Bester Treffer' },
    { ...second, lane: 'Auch eine gute Idee' },
    { ...third, lane: 'Zum Entdecken' }
  ];
}

function rediscoveryChoice(ranked) {
  return ranked.filter(title => title.recommendationType === 'rediscovery').sort((a, b) =>
    (a.lastRediscoveredDay || '').localeCompare(b.lastRediscoveredDay || '') || b.score - a.score)[0];
}

// The Merkliste seat goes to a not yet started title that someone in the selection marked "Interessiert mich".
function watchlistChoice(ranked) {
  const interested = title => (title.viewerStates || []).filter(viewer => viewer.interested).length;
  return ranked.filter(title => title.recommendationType === 'new' && interested(title))
    .sort((a, b) => interested(b) - interested(a))[0];
}

// Interested profiles per title, without those for whom the title is vetoed, rated (movies) or fully watched.
export function watchlist(catalog, reviews, viewing, feedback, now = Date.now()) {
  const lookup = new Map(catalog.map(title => [title.id, title]));
  const interested = new Map();
  for (const item of feedback) {
    if (item.interested && lookup.has(item.titleId)) interested.set(item.titleId, [...(interested.get(item.titleId) || []), item.profileId]);
  }
  return [...interested].flatMap(([titleId, profileIds]) => {
    const title = lookup.get(titleId);
    const active = profileIds.filter(profileId => {
      const context = viewingContext(title, reviews, { profileIds: [profileId], viewing, feedback, reservations: [] }, now);
      return !context.viewers[0].blocked && !context.reviewedMovie && context.type !== 'caught_up';
    });
    return active.length ? [{ titleId, profileIds: active }] : [];
  }).sort((a, b) => b.profileIds.length - a.profileIds.length || lookup.get(a.titleId).title.localeCompare(lookup.get(b.titleId).title));
}

export function modelCandidates(ranked) {
  const rediscovery = rediscoveryChoice(ranked);
  const limit = rediscovery ? 11 : 12;
  const pool = ranked.filter(title => title.recommendationType !== 'rediscovery');
  let ordinary = pool.slice(0, limit);
  const reserved = watchlistChoice(pool);
  if (reserved && !ordinary.includes(reserved)) ordinary = [...ordinary.slice(0, limit - 1), reserved];
  return rediscovery ? [...ordinary, rediscovery] : ordinary;
}

export function chooseThree(ranked, { reserveWatchlist = false } = {}) {
  const rediscovery = rediscoveryChoice(ranked);
  const pool = ranked.filter(title => title.recommendationType !== 'rediscovery');
  const reserved = reserveWatchlist ? watchlistChoice(pool) : null;
  const normal = chooseRegular(reserved ? pool.filter(title => title.id !== reserved.id) : pool)
    .slice(0, (rediscovery ? 2 : 3) - (reserved ? 1 : 0))
    .map(title => ({
      ...title, lane: title.recommendationType === 'continue' ? 'Weiterschauen?'
        : title.recommendationType === 'new_episodes' ? 'Neue Folgen gemeldet' : title.lane
    }));
  if (reserved) {
    normal.splice(1, 0, { ...reserved, lane: reserved.viewerStates.length > 1 ? 'Von eurer Merkliste' : 'Von deiner Merkliste' });
  }
  return rediscovery ? [...normal, { ...rediscovery, lane: 'Wiederentdecken' }] : normal;
}
import { viewingContext, leaningWeight, berlinDay } from './viewing.mjs';
import { FILTER_LANGUAGES } from './seed.mjs';


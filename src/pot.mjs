import { groupScore, tieBreak } from './recommender.mjs';
import { viewingContext, leaningWeight } from './viewing.mjs';

export const POT_MOODS = {
  any: {
    label: 'Ganz offen',
    hint: 'Kein fester Vibe. Geschmack, Zeit und euer Bauch entscheiden.',
    punchline: 'Ohne feste Vorgabe — der sauberste gemeinsame Nenner.',
    genres: [],
    idealLoad: null,
    decisionPrompt: 'Open mood — no specific vibe constraint. Focus on overall fit for the selected viewers tonight.'
  },
  brainfried: {
    label: 'Brainfried',
    hint: 'Kopf aus, leichter Einstieg, kein Plot-Studium.',
    punchline: 'Brainfried-sicher: sofort drin, null Plot-Hausaufgaben.',
    genres: ['comedy', 'animation', 'family', 'adventure'],
    idealLoad: 0.5,
    decisionPrompt: 'Brainfried mood: viewers are mentally tired and want something easy to follow, light cognitive load, low stress, approachable pacing, no dense plot puzzles or heavy bleakness.'
  },
  fun: {
    label: 'Gut drauf & lustig',
    hint: 'Leichtfuessig, Humor, gute Laune, kein schweres Drama.',
    punchline: 'Gute-Laune-Treffer fuer einen entspannten Abend.',
    genres: ['comedy', 'adventure', 'family', 'animation', 'music'],
    idealLoad: 1.2,
    decisionPrompt: 'Upbeat & funny mood: viewers are in good spirits and want humor, wit, playful energy, or fun entertainment rather than bleak or heavy drama.'
  },
  playful: {
    label: 'Verspielt & schraeg',
    hint: 'Originell, kreativ, unerwartet statt Schema F.',
    punchline: 'Schraeg genug fuer heute, ohne euch zu verlieren.',
    genres: ['comedy', 'fantasy', 'scifi', 'animation', 'mystery'],
    idealLoad: 2.0,
    decisionPrompt: 'Playful & quirky mood: viewers want something inventive, original, witty, or delightfully offbeat instead of generic formulaic fare.'
  },
  gripping: {
    label: 'Bock auf Sog',
    hint: 'Spannung, Mitfiebern, man will einfach dranbleiben.',
    punchline: 'Sog-Garantie: einmal an, Handy bleibt liegen.',
    genres: ['thriller', 'crime', 'mystery', 'action'],
    idealLoad: 2.4,
    decisionPrompt: 'Gripping mood: viewers want momentum, suspense, twists, or strong narrative pull that keeps everyone hooked.'
  },
  cozy: {
    label: 'Warm & gemuetlich',
    hint: 'Herz, Wohlfuehl-Vibe, kein Zynismus oder Stress.',
    punchline: 'Decke drueber, Kopf runter — genau der richtige Ton.',
    genres: ['romance', 'comedy', 'family', 'drama'],
    idealLoad: 1.0,
    decisionPrompt: 'Warm & cozy mood: viewers want warmth, heart, likable characters, and comforting atmosphere without cynicism, cruelty, or harsh tension.'
  },
  deep: {
    label: 'Tief & intensiv',
    hint: 'Grosses Kino, darf fordern und nachhallen.',
    punchline: 'Darf heute fordern — hier bleibt etwas haengen.',
    genres: ['drama', 'scifi', 'documentary', 'history', 'mystery'],
    idealLoad: 3.4,
    decisionPrompt: 'Deep & intense mood: viewers have energy for layered storytelling, emotional depth, craft, or thought-provoking themes that linger afterward.'
  }
};

export const POT_NOGOS = {
  no_new_series: { label: 'Keine neue Serie', description: 'Nur Filme oder Serien, die ihr bereits schaut.' },
  not_dark: { label: 'Nichts Duesteres', description: 'Meidet Horror, Krieg, duestere Krimis und harte Gewalt.' },
  no_epic: { label: 'Kein 3h-Epos', description: 'Schliesst Filme ueber 150 Minuten aus.' }
};

export const POT_TIME_PRESETS = [60, 90, 110, 150, 0];

const DARK_GENRES = new Set(['horror', 'war']);
const DARK_FLAGS = new Set(['violence', 'suicide', 'abuse']);
const LIGHT_GENRES = new Set(['comedy', 'family', 'animation', 'romance', 'music']);
const HEAVY_GENRES = new Set(['documentary', 'history', 'war', 'drama', 'scifi', 'mystery', 'thriller']);
const STOP_WORDS = new Set('eine einer einen einem eines der die das den dem des und oder mit sich von fuer ist ein auf im in zu ueber an am um als aus nach wird werden sind nicht the a an of to and is with on for'.split(' '));

const round = value => Math.round(value * 10) / 10;

function words(title) {
  return new Set((title.overview || '').toLowerCase().match(/[\p{L}]{4,}/gu)?.filter(word => !STOP_WORDS.has(word)) || []);
}

function similarity(left, right) {
  const leftGenres = left.genres || [];
  const rightGenres = right.genres || [];
  const genres = leftGenres.filter(genre => rightGenres.includes(genre)).length /
    Math.max(1, new Set([...leftGenres, ...rightGenres]).size);
  const a = words(left);
  const b = words(right);
  const content = [...a].filter(word => b.has(word)).length / Math.max(1, Math.min(a.size, b.size));
  return genres * 0.85 + content * 0.15;
}

export function localCognitiveLoad(title) {
  const genres = title.genres || [];
  let load = 1.9;
  for (const genre of genres) {
    if (LIGHT_GENRES.has(genre)) load -= 0.55;
    if (HEAVY_GENRES.has(genre)) load += 0.45;
  }
  if (title.kind === 'movie' && title.runtime >= 140) load += 0.5;
  if (title.kind === 'movie' && title.runtime && title.runtime <= 95) load -= 0.25;
  if (title.kind === 'tv' && title.runtime && title.runtime <= 32) load -= 0.35;
  return Math.max(0, Math.min(4, Math.round(load * 10) / 10));
}

export function seriesPortion(title, maxRuntime = 0, viewerStates = []) {
  if (title.kind !== 'tv') {
    const minutes = Number.isInteger(title.runtime) && title.runtime > 0 ? title.runtime : null;
    const overBy = maxRuntime > 0 && minutes && minutes > maxRuntime ? minutes - maxRuntime : 0;
    return {
      kind: 'movie',
      episodes: null,
      minutes,
      overBy,
      label: minutes ? `${minutes} Min.` : 'Dauer offen'
    };
  }
  const ep = Number.isInteger(title.runtime) && title.runtime > 0 ? title.runtime : null;
  let episodes = null;
  let minutes = null;
  let overBy = 0;
  if (ep) {
    if (maxRuntime > 0) {
      const fit = Math.floor(maxRuntime / ep);
      if (fit >= 1) {
        episodes = Math.min(fit, ep <= 35 ? 3 : 2);
        minutes = episodes * ep;
      } else {
        episodes = 1;
        minutes = ep;
        overBy = ep - maxRuntime;
      }
    } else {
      episodes = ep <= 35 ? 2 : ep <= 55 ? 2 : 1;
      minutes = episodes * ep;
    }
  }
  const positions = viewerStates
    .filter(viewer => viewer.season !== null)
    .map(viewer => `S${String(viewer.season).padStart(2, '0')}${viewer.episode !== null ? `E${String(viewer.episode).padStart(2, '0')}` : ''}`);
  const uniquePositions = [...new Set(positions)];
  const progressSuffix = uniquePositions.length === 1 && viewerStates.length > 0 && positions.length === viewerStates.length
    ? ` ab ${uniquePositions[0]}`
    : '';
  const epText = episodes ? `${episodes} ${episodes === 1 ? 'Folge' : 'Folgen'}` : '1–2 Folgen';
  return {
    kind: 'tv',
    episodes,
    minutes,
    overBy,
    label: minutes ? `${epText}${progressSuffix} · ~${minutes} Min.` : `${epText}${progressSuffix} · Dauer offen`
  };
}

function localMoodScore(title, moodKey) {
  const mood = POT_MOODS[moodKey] || POT_MOODS.any;
  if (!mood.genres.length) return 2.2;
  const genres = title.genres || [];
  const hits = genres.filter(genre => mood.genres.includes(genre)).length;
  let score = 1.4 + Math.min(2.2, hits * 1.1);
  if (mood.idealLoad !== null) {
    const loadDiff = Math.abs(localCognitiveLoad(title) - mood.idealLoad);
    score += Math.max(-0.8, 0.5 - loadDiff * 0.4);
  }
  if (moodKey === 'brainfried' && genres.some(genre => DARK_GENRES.has(genre))) score -= 1.2;
  if (moodKey === 'cozy' && genres.some(genre => DARK_GENRES.has(genre) || genre === 'thriller')) score -= 1.0;
  return Math.max(0, Math.min(4, Math.round(score * 10) / 10));
}

function localNogoScore(title, nogos = []) {
  if (!nogos.includes('not_dark')) return 4;
  const genres = title.genres || [];
  const flags = title.contentFlags || [];
  if (genres.some(genre => DARK_GENRES.has(genre)) || flags.some(flag => DARK_FLAGS.has(flag))) return 0.5;
  if (genres.includes('crime') || genres.includes('thriller')) return 2.2;
  return 3.8;
}

export function potReasonChoices(title, context, catalog, reviews, options) {
  const choices = {
    general: 'Liegt in eurem Topf und passt insgesamt am saubersten zu heute.'
  };
  const mood = POT_MOODS[options.mood] || POT_MOODS.any;
  if (options.mood !== 'any') {
    choices.mood = `Passt gut zu eurer heutigen Stimmung "${mood.label}".`;
  }
  const lookup = new Map(catalog.map(item => [item.id, item]));
  const ref = reviews
    .filter(review => options.profileIds.includes(review.profileId) && review.rating >= 7 &&
      lookup.has(review.titleId) && review.titleId !== title.id &&
      (title.genres || []).some(genre => (lookup.get(review.titleId).genres || []).includes(genre)))
    .map(review => ({ review, title: lookup.get(review.titleId), match: similarity(title, lookup.get(review.titleId)) }))
    .sort((a, b) => b.match - a.match)[0];
  if (ref) {
    choices.taste = `Aehnliche Richtung wie "${ref.title.title}" (${ref.review.rating.toFixed(1)} / 10 in eurer Historie).`;
  }
  if (context.type === 'continue') {
    choices.continue = 'Laufende Serie — ihr seid schon drin und muesst nichts neu anfangen.';
  } else if (context.type === 'new_episodes') {
    choices.new_episodes = 'Neuere Folgen sind draussen und warten auf euch.';
  }
  if (options.boostNames?.length) {
    choices.boost = `${options.boostNames.join(' & ')} ${options.boostNames.length > 1 ? 'haben' : 'hat'} heute extra Lust drauf markiert.`;
  }
  return choices;
}

export function evaluatePotLocal(potItems, catalog, reviews, options, now = Date.now()) {
  const lookup = new Map(catalog.map(title => [title.id, title]));
  const profileById = new Map((options.profiles || []).map(profile => [profile.id, profile]));
  const mood = POT_MOODS[options.mood] || POT_MOODS.any;
  const nogos = options.nogos || [];

  return potItems.flatMap(item => {
    const title = lookup.get(item.titleId);
    if (!title) return [];
    const context = viewingContext(title, reviews, options, now);
    const hardBlocks = [];
    for (const viewer of context.viewers) {
      if (viewer.blocked) {
        const name = profileById.get(viewer.profileId)?.name || 'Profil';
        hardBlocks.push({ code: 'veto', label: `Veto von ${name}` });
      }
    }
    if (context.reservedProfileIds.some(id => !options.profileIds.includes(id))) {
      const names = context.reservedProfileIds.map(id => profileById.get(id)?.name || 'Profil').join(' & ');
      hardBlocks.push({ code: 'reserved', label: `Reserviert fuer ${names}` });
    }

    const activeBoosts = (item.boostProfileIds || []).filter(id => options.profileIds.includes(id));
    const boostNames = activeBoosts.map(id => profileById.get(id)?.name || 'Profil');

    const viewerScores = options.profileIds.map(profileId => {
      const history = reviews.filter(review => review.profileId === profileId && lookup.has(review.titleId));
      const evidence = history
        .map(review => ({ review, title: lookup.get(review.titleId), similarity: similarity(title, lookup.get(review.titleId)) }))
        .filter(entry => entry.similarity > 0.05);
      const weight = evidence.reduce((sum, entry) => sum + entry.similarity, 0);
      const leaning = (options.feedback || [])
        .filter(entry => entry.profileId === profileId && entry.titleId !== title.id)
        .map(entry => ({ weight: leaningWeight(entry.leaningAt, now), other: lookup.get(entry.titleId) }))
        .filter(entry => entry.weight > 0 && entry.other)
        .map(entry => entry.weight * similarity(title, entry.other))
        .filter(value => value > 0.05);
      const leaningTotal = leaning.reduce((sum, value) => sum + value, 0);
      const adjustment = (evidence.reduce((sum, entry) => sum + ((entry.review.rating ?? 3) - 6.5) * entry.similarity, 0) - 3.5 * leaningTotal) /
        (0.65 + weight + leaningTotal);
      const interested = context.viewers.find(viewer => viewer.profileId === profileId)?.interested ? 0.15 : 0;
      const exact = Math.max(1, Math.min(10, 6.5 + adjustment + interested));
      return {
        profileId,
        name: profileById.get(profileId)?.name || 'Profil',
        score: round(exact),
        historyCount: history.length,
        boosted: activeBoosts.includes(profileId)
      };
    });

    const moodScore = localMoodScore(title, options.mood);
    const cognitiveLoad = localCognitiveLoad(title);
    const nogoScore = localNogoScore(title, nogos);
    const reasonOptions = potReasonChoices(title, context, catalog, reviews, { ...options, boostNames });
    const reasonCode = reasonOptions.boost ? 'boost'
      : reasonOptions.continue ? 'continue'
        : reasonOptions.new_episodes ? 'new_episodes'
          : (moodScore >= 2.5 && reasonOptions.mood) ? 'mood'
            : reasonOptions.taste ? 'taste'
              : 'general';

    const caveats = [];
    const lowHistoryNames = viewerScores.filter(viewer => viewer.historyCount < 3).map(viewer => viewer.name);
    if (lowHistoryNames.length) {
      caveats.push(`Bei ${lowHistoryNames.join(' & ')} noch wenig Historie — Stimmung${activeBoosts.length ? ' & Bock-Stempel' : ''} zaehlen heute staerker.`);
    }
    if (!title.runtime) caveats.push('Dauer unbekannt — Zeit-Fit geschaetzt.');
    if (context.reviewedMovie) caveats.push('Schon gesehen (als Film bereits bewertet).');
    if (context.type === 'caught_up') caveats.push('Bei dieser Serie seid ihr laut Stand bereits aktuell.');
    if (context.viewers.some(viewer => viewer.leaningAway)) caveats.push('Jemand hatte hier kuerzlich "Eher nicht" markiert.');
    if (title.kind === 'tv' && options.profileIds.length > 1) {
      const states = context.viewers.filter(viewer => viewer.season !== null);
      if (states.length && new Set(states.map(viewer => `${viewer.season}:${viewer.episode}`)).size > 1) {
        caveats.push('Unterschiedliche Serienstaende — kurz pruefen, wo ihr gemeinsam weitermacht.');
      }
    }

    return [{
      id: title.id,
      title: title.title,
      kind: title.kind,
      year: title.year,
      runtime: title.runtime,
      genres: title.genres || [],
      genreNames: title.genreNames || [],
      overview: title.overview || '',
      poster: title.poster || null,
      ratings: title.ratings || {},
      availability: title.availability || null,
      trailer: title.trailer || null,
      status: title.status || null,
      seasons: title.seasons || null,
      episodes: title.episodes || null,
      recommendationType: context.type,
      viewerStates: context.viewers,
      boostProfileIds: activeBoosts,
      hardBlocks,
      viewerScores,
      moodScore,
      cognitiveLoad,
      nogoScore,
      reasonCode,
      reason: reasonOptions[reasonCode],
      reasonOptions,
      caveats,
      moodLabel: mood.label,
      moodPunchline: mood.punchline,
      engine: 'local'
    }];
  });
}

export function applyPotTuning(items, tuning = {}, now = Date.now()) {
  const maxRuntime = Number.isInteger(tuning.maxRuntime) && tuning.maxRuntime >= 0 ? tuning.maxRuntime : 0;
  const kind = ['any', 'movie', 'tv'].includes(tuning.kind) ? tuning.kind : 'any';
  const loadPreference = ['any', 'lighter', 'deeper'].includes(tuning.loadPreference) ? tuning.loadPreference : 'any';
  const nogos = Array.isArray(tuning.nogos) ? tuning.nogos : [];
  const excludedIds = new Set(tuning.excludedIds || []);
  const moodKey = Object.hasOwn(POT_MOODS, tuning.mood) ? tuning.mood : 'any';
  const mood = POT_MOODS[moodKey];

  const scored = items.map(item => {
    const portion = seriesPortion(item, maxRuntime, item.viewerStates || []);
    const softBlocks = [];
    if (kind !== 'any' && item.kind !== kind) {
      softBlocks.push({ code: 'kind', label: kind === 'movie' ? 'Serie statt Film' : 'Film statt Serie' });
    }
    if (nogos.includes('no_new_series') && item.kind === 'tv' && item.recommendationType === 'new') {
      softBlocks.push({ code: 'no_new_series', label: 'Neue Serie (ausgeschlossen)' });
    }
    if (nogos.includes('no_epic') && item.kind === 'movie' && item.runtime && item.runtime > 150) {
      softBlocks.push({ code: 'no_epic', label: `${item.runtime} Min. (ueber 2,5h)` });
    }
    if (maxRuntime > 0 && portion.overBy > 0) {
      softBlocks.push({ code: 'runtime', label: `+${portion.overBy} Min. zu lang`, deltaMinutes: portion.overBy });
    }

    const tasteBase = item.viewerScores?.length
      ? groupScore(item.viewerScores.map(viewer => viewer.score))
      : 6.5;
    const moodContribution = moodKey === 'any' ? 0 : (item.moodScore - 2) * 0.85;
    let loadAdjust = 0;
    if (loadPreference === 'lighter') loadAdjust = (2 - item.cognitiveLoad) * 0.75;
    else if (loadPreference === 'deeper') loadAdjust = (item.cognitiveLoad - 2) * 0.75;
    const nogoPenalty = nogos.includes('not_dark') ? Math.max(0, (3 - (item.nogoScore ?? 4)) * 0.9) : 0;
    const extraNotePenalty = tuning.hasNote ? Math.max(0, (2.5 - (item.nogoScore ?? 4)) * 0.65) : 0;

    // Personal "Hab ich Bock drauf" stamp counts extra when someone has little history yet.
    const boostCount = (item.boostProfileIds || []).length;
    const lowHistoryBoost = (item.viewerScores || []).some(viewer => viewer.boosted && viewer.historyCount < 3);
    const boostBonus = boostCount ? Math.min(1.1, boostCount * 0.55 + (lowHistoryBoost ? 0.2 : 0)) : 0;

    const external = item.ratings?.imdb ?? item.ratings?.tmdb;
    const consensus = typeof external === 'number' ? (external - 6.5) * 0.06 : 0;
    const alreadySeenPenalty = item.recommendationType === 'caught_up' ? 0.8 : 0;
    const totalScore = round(tasteBase + moodContribution + loadAdjust + boostBonus + consensus - nogoPenalty - extraNotePenalty - alreadySeenPenalty);

    const eligible = item.hardBlocks.length === 0 && softBlocks.length === 0 && !excludedIds.has(item.id);
    return {
      ...item,
      portion,
      softBlocks,
      totalScore,
      eligible,
      skippedByReflex: excludedIds.has(item.id)
    };
  });

  const byScore = (a, b) => b.totalScore - a.totalScore || tieBreak(a, b, now);
  const eligible = scored.filter(item => item.eligible).sort(byScore);
  const blocked = scored.filter(item => !item.eligible).sort(byScore);

  const forced = tuning.forceId ? scored.find(item => item.id === tuning.forceId && item.hardBlocks.length === 0) : null;
  const winner = forced || eligible[0] || null;
  const runnerUp = eligible.find(item => item.id !== winner?.id) || null;

  // "Mutiger Wurf": only blocked by a small runtime overrun (<= 25 min), not hard-blocked, and strong score.
  const boldPick = blocked.find(item =>
    item.hardBlocks.length === 0 &&
    !item.skippedByReflex &&
    item.softBlocks.length === 1 &&
    item.softBlocks[0].code === 'runtime' &&
    item.softBlocks[0].deltaMinutes <= 25 &&
    (!winner || item.totalScore >= winner.totalScore - 0.3)
  ) || null;

  let bottleneck = null;
  if (!winner) {
    const softOnly = blocked.filter(item => item.hardBlocks.length === 0 && !item.skippedByReflex && item.softBlocks.length === 1);
    const runtimeCandidate = softOnly
      .filter(item => item.softBlocks[0].code === 'runtime')
      .sort((a, b) => a.softBlocks[0].deltaMinutes - b.softBlocks[0].deltaMinutes || b.totalScore - a.totalScore)[0];
    if (runtimeCandidate) {
      const addMinutes = runtimeCandidate.softBlocks[0].deltaMinutes;
      const roundedAdd = Math.ceil(addMinutes / 5) * 5;
      bottleneck = {
        type: 'runtime',
        addMinutes: roundedAdd,
        targetRuntime: maxRuntime + roundedAdd,
        titleId: runtimeCandidate.id,
        titleName: runtimeCandidate.title,
        message: `Alles im Topf ist heute etwas lang — mit +${roundedAdd} Min. passt "${runtimeCandidate.title}".`
      };
    } else if (softOnly.some(item => item.softBlocks[0].code === 'kind')) {
      const first = softOnly.find(item => item.softBlocks[0].code === 'kind');
      bottleneck = {
        type: 'kind',
        titleId: first.id,
        titleName: first.title,
        message: `Im Topf liegt kein passender ${kind === 'movie' ? 'Film' : 'Serien-Start'} — mit "Film oder Serie" gewinnt "${first.title}".`
      };
    } else if (softOnly.some(item => item.softBlocks[0].code === 'no_new_series')) {
      const first = softOnly.find(item => item.softBlocks[0].code === 'no_new_series');
      bottleneck = {
        type: 'no_new_series',
        titleId: first.id,
        titleName: first.title,
        message: `Alle uebrigen Titel sind neue Serien — ohne "Keine neue Serie" gewinnt "${first.title}".`
      };
    } else if (softOnly.some(item => item.softBlocks[0].code === 'no_epic')) {
      const first = softOnly.find(item => item.softBlocks[0].code === 'no_epic');
      bottleneck = {
        type: 'no_epic',
        titleId: first.id,
        titleName: first.title,
        message: `Alle uebrigen Filme sind ueber 2,5 Stunden — ohne "Kein 3h-Epos" passt "${first.title}".`
      };
    } else if (excludedIds.size > 0 && scored.some(item => item.hardBlocks.length === 0 && item.softBlocks.length === 0)) {
      bottleneck = {
        type: 'reflex_reset',
        message: 'Alle passenden Titel im Topf wurden einmal weitergeschoben. Ihr koennt von vorn schauen oder die Grenzen lockern.'
      };
    }
  }

  return {
    winner,
    runnerUp,
    boldPick,
    bottleneck,
    eligible,
    blocked,
    all: [...eligible, ...blocked],
    mood: { key: moodKey, ...mood }
  };
}

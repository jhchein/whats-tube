export const SERIES_STATES = {
  unknown: 'Stand unbekannt',
  watching: 'Schauen wir gerade',
  paused: 'Pausiert, kommt vielleicht wieder',
  caught_up: 'Alle Folgen gesehen (aktuell)'
};

export function berlinDay(timestamp = Date.now()) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(timestamp));
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export const LEANING_DAYS = 56;

// A soft "eher nicht" fades out linearly. 0 means expired, absent or from the future.
export function leaningWeight(leaningAt, now = Date.now()) {
  const age = now - Date.parse(leaningAt);
  return Number.isFinite(age) && age >= 0 && age < LEANING_DAYS * 86400000 ? 1 - age / (LEANING_DAYS * 86400000) : 0;
}

export function hasNewEpisodes(title, viewing, now = Date.now()) {
  const latest = title.latestEpisode;
  if (!latest || !latest.airDate || latest.airDate > berlinDay(now)) return false;
  return viewing.lastEpisodeId
    ? latest.id !== viewing.lastEpisodeId && latest.airDate >= berlinDay(viewing.updatedAt)
    : latest.airDate > berlinDay(viewing.updatedAt);
}

export function validPublishedEpisode(episode, now = Date.now()) {
  if (!Number.isSafeInteger(episode?.id) || episode.id < 1 ||
    !Number.isInteger(episode.season) || episode.season < 0 || episode.season > 10000 ||
    !Number.isInteger(episode.episode) || episode.episode < 1 || episode.episode > 10000 ||
    typeof episode.airDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(episode.airDate)) return false;
  const date = new Date(`${episode.airDate}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === episode.airDate &&
    episode.airDate >= '1880-01-01' && episode.airDate <= berlinDay(now);
}

export function viewingContext(title, reviews, options, now = Date.now()) {
  const viewing = options.viewing || [];
  const feedback = options.feedback || [];
  const today = berlinDay(now);
  const rediscoveries = feedback.filter(item => item.titleId === title.id);
  const reservation = (options.reservations || []).find(item => item.titleId === title.id);
  const viewers = options.profileIds.map(profileId => {
    const saved = viewing.find(item => item.profileId === profileId && item.titleId === title.id);
    const reaction = feedback.find(item => item.profileId === profileId && item.titleId === title.id);
    const review = reviews.find(item => item.profileId === profileId && item.titleId === title.id);
    return {
      profileId, state: saved?.state || 'unknown', season: saved?.season ?? null, episode: saved?.episode ?? null,
      blocked: Boolean(saved?.blocked), interested: Boolean(reaction?.interested),
      skippedToday: reaction?.skippedDay === today, rediscoveredDay: reaction?.rediscoveredDay || null,
      leaningAway: leaningWeight(reaction?.leaningAt, now) > 0,
      reviewed: Boolean(review), legacyAbandoned: !saved && review?.status === 'abandoned',
      newEpisodes: saved?.state === 'caught_up' && hasNewEpisodes(title, saved, now)
    };
  });
  let type = 'new';
  if (title.kind === 'tv') {
    if (viewers.some(viewer => viewer.state === 'paused' || viewer.legacyAbandoned)) type = 'rediscovery';
    else if (viewers.some(viewer => viewer.state === 'caught_up' && !viewer.newEpisodes)) type = 'caught_up';
    else if (viewers.some(viewer => viewer.newEpisodes)) type = 'new_episodes';
    else if (viewers.some(viewer => viewer.state === 'watching')) type = 'continue';
    else if (viewers.some(viewer => viewer.reviewed || viewer.season !== null)) type = 'rediscovery';
  }
  return {
    type, viewers,
    blocked: viewers.some(viewer => viewer.blocked || viewer.skippedToday || viewer.leaningAway) ||
      Boolean(reservation?.profileIds.some(id => !options.profileIds.includes(id))),
    reservedProfileIds: reservation?.profileIds || [],
    reviewedMovie: title.kind === 'movie' && viewers.some(viewer => viewer.reviewed),
    rediscoveredToday: rediscoveries.some(item => item.rediscoveredDay === today),
    lastRediscoveredDay: rediscoveries.map(item => item.rediscoveredDay || '').sort().at(-1) || ''
  };
}

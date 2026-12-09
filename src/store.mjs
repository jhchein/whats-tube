import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError, requireInput } from './errors.mjs';
import { STARTER_CATALOG } from './seed.mjs';
import { SERIES_STATES, berlinDay, validPublishedEpisode } from './viewing.mjs';

export function openStore(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS titles (
      id TEXT PRIMARY KEY, data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reviews (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      title_id TEXT NOT NULL REFERENCES titles(id),
      rating INTEGER CHECK(rating BETWEEN 10 AND 100),
      status TEXT NOT NULL CHECK(status IN ('watched', 'abandoned')),
      note TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(profile_id, title_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS viewing_states (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      title_id TEXT NOT NULL REFERENCES titles(id),
      state TEXT NOT NULL CHECK(state IN ('unknown','watching','paused','caught_up')),
      season INTEGER, episode INTEGER, blocked INTEGER NOT NULL CHECK(blocked IN (0,1)),
      last_episode_id INTEGER, updated_at TEXT NOT NULL,
      PRIMARY KEY(profile_id,title_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS recommendation_feedback (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      title_id TEXT NOT NULL REFERENCES titles(id),
      interested INTEGER NOT NULL DEFAULT 0 CHECK(interested IN (0,1)),
      skipped_day TEXT, rediscovered_day TEXT, leaning_at TEXT,
      PRIMARY KEY(profile_id,title_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS recommendation_rounds (
      id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO recommendation_rounds VALUES (1,0);
    CREATE TABLE IF NOT EXISTS series_co_viewers (
      title_id TEXT NOT NULL REFERENCES titles(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      PRIMARY KEY(title_id,profile_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pot_items (
      title_id TEXT PRIMARY KEY REFERENCES titles(id),
      status TEXT NOT NULL CHECK(status IN ('active','leftover')),
      boosts TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '',
      added_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pot_picks (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      title_id TEXT NOT NULL REFERENCES titles(id),
      profile_ids TEXT NOT NULL,
      mood TEXT NOT NULL,
      picked_at TEXT NOT NULL,
      dismissed INTEGER NOT NULL DEFAULT 0 CHECK(dismissed IN (0,1))
    ) STRICT;
  `);
  if (!db.prepare('PRAGMA table_info(recommendation_feedback)').all().some(column => column.name === 'leaning_at')) {
    db.exec('ALTER TABLE recommendation_feedback ADD COLUMN leaning_at TEXT');
  }
  if (!db.prepare('SELECT id FROM profiles LIMIT 1').get()) {
    db.prepare('INSERT INTO profiles VALUES (?, ?)').run(randomUUID(), 'Ich');
    db.prepare('INSERT INTO profiles VALUES (?, ?)').run(randomUUID(), 'Person 2');
  }
  const seed = db.prepare('INSERT OR IGNORE INTO titles VALUES (?, ?)');
  for (const title of STARTER_CATALOG) seed.run(title.id, JSON.stringify(title));
  db.prepare('INSERT OR IGNORE INTO settings VALUES (1, ?)').run(JSON.stringify({ providers: [] }));

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = action(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function validateViewing(input) {
    requireInput(typeof input.profileId === 'string' && typeof input.titleId === 'string', 'Profil und Titel fehlen.');
    store.profile(input.profileId);
    const title = store.title(input.titleId);
    requireInput(Object.hasOwn(SERIES_STATES, input.state), 'Ungueltiger Serienstand.');
    requireInput(typeof input.blocked === 'boolean', 'Bitte die Veto-Auswahl angeben.');
    for (const [field, value] of [['season', input.season], ['episode', input.episode]]) {
      requireInput(value === null || (Number.isInteger(value) && value >= (field === 'season' ? 0 : 1) && value <= 10000), 'Staffel und Folge sind optional. Staffel 0 bezeichnet Specials; Folgen muessen positiv sein.');
    }
    requireInput(input.episode === null || input.season !== null, 'Eine Folge braucht eine Staffel.');
    requireInput(title.kind === 'tv' || (input.state === 'unknown' && input.season === null && input.episode === null), 'Serienstand und Position gelten nur fuer Serien.');
    if (input.reservedProfileIds !== undefined) {
      requireInput(title.kind === 'tv' && Array.isArray(input.reservedProfileIds) &&
        (input.reservedProfileIds.length === 0 || input.reservedProfileIds.length >= 2) &&
        input.reservedProfileIds.every(id => typeof id === 'string') &&
        new Set(input.reservedProfileIds).size === input.reservedProfileIds.length,
      'Eine gemeinsame Serie braucht mindestens zwei unterschiedliche Profile oder eine leere Reservierung.');
      input.reservedProfileIds.forEach(id => store.profile(id));
    }
    return title;
  }

  function writeViewing(input, title, now) {
    db.prepare(`
      INSERT INTO viewing_states VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(profile_id,title_id) DO UPDATE SET state=excluded.state,season=excluded.season,
      episode=excluded.episode,blocked=excluded.blocked,last_episode_id=excluded.last_episode_id,updated_at=excluded.updated_at
    `).run(input.profileId, input.titleId, input.state, input.season, input.episode, Number(input.blocked),
      input.state === 'caught_up' ? title.latestEpisode?.id ?? null : null, new Date(now).toISOString());
    if (input.reservedProfileIds !== undefined) {
      db.prepare('DELETE FROM series_co_viewers WHERE title_id=?').run(input.titleId);
      for (const id of input.reservedProfileIds) {
        db.prepare('INSERT INTO series_co_viewers VALUES (?,?)').run(input.titleId, id);
      }
    }
  }

  const store = {
    close: () => db.close(),
    // Consistent copy of the live database, including pending WAL content.
    backupTo: filename => { db.prepare('VACUUM INTO ?').run(filename); },
    profiles: () => db.prepare('SELECT id, name FROM profiles ORDER BY rowid').all().map(row => ({ ...row })),
    catalog: () => db.prepare('SELECT data FROM titles ORDER BY rowid').all().map(row => JSON.parse(row.data)),
    title(id) {
      const row = db.prepare('SELECT data FROM titles WHERE id = ?').get(id);
      if (!row) throw new AppError(404, 'Titel nicht gefunden.');
      return JSON.parse(row.data);
    },
    saveTitle(title) {
      const previous = db.prepare('SELECT data FROM titles WHERE id = ?').get(title.id);
      if (previous) {
        const old = JSON.parse(previous.data);
        if (old.episodeCheckedAt && Date.parse(old.episodeCheckedAt) >= (Date.parse(title.metadataCheckedAt) || 0) &&
          Date.parse(old.episodeCheckedAt) > (Date.parse(title.episodeCheckedAt) || 0)) {
          title = { ...title, latestEpisode: old.latestEpisode, episodeCheckedAt: old.episodeCheckedAt };
        }
        title = { ...old, ...title, ratings: { ...old.ratings, ...title.ratings } };
      }
      db.prepare('INSERT INTO titles VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
        .run(title.id, JSON.stringify(title));
      return title;
    },
    profile(id) {
      const row = db.prepare('SELECT id, name FROM profiles WHERE id = ?').get(id);
      if (!row) throw new AppError(404, 'Profil nicht gefunden.');
      return { ...row };
    },
    saveProfile(input, id = randomUUID()) {
      requireInput(typeof input.name === 'string' && input.name.trim().length > 0 && input.name.trim().length <= 40,
        'Bitte einen Profilnamen mit 1 bis 40 Zeichen angeben.');
      const name = input.name.trim();
      const duplicate = db.prepare('SELECT id FROM profiles WHERE name = ? COLLATE NOCASE AND id != ?').get(name, id);
      requireInput(!duplicate, 'Dieser Profilname ist schon vergeben.');
      db.prepare('INSERT INTO profiles VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name').run(id, name);
      return { id, name };
    },
    reviews: () => db.prepare('SELECT * FROM reviews ORDER BY updated_at DESC').all().map(row => ({
      profileId: row.profile_id, titleId: row.title_id, rating: row.rating === null ? null : row.rating / 10,
      status: row.status, note: row.note, updatedAt: row.updated_at
    })),
    saveReview(input) {
      requireInput(typeof input.profileId === 'string' && typeof input.titleId === 'string', 'Profil und Titel fehlen.');
      store.profile(input.profileId);
      store.title(input.titleId);
      requireInput(['watched', 'abandoned'].includes(input.status), 'Ungueltiger Sehstatus.');
      const rating = input.rating;
      requireInput(
        (rating === null && input.status === 'abandoned') ||
        (typeof rating === 'number' && Number.isFinite(rating) && rating >= 1 && rating <= 10 &&
          Math.abs(rating * 10 - Math.round(rating * 10)) < 1e-8),
        'Die Bewertung muss zwischen 1,0 und 10,0 liegen und darf eine Nachkommastelle haben.'
      );
      requireInput(typeof input.note === 'string' && input.note.length <= 1000, 'Notizen duerfen maximal 1000 Zeichen haben.');
      const viewing = input.viewing === undefined ? null : {
        ...input.viewing, profileId: input.profileId, titleId: input.titleId
      };
      const viewingTitle = viewing ? validateViewing(viewing) : null;
      transaction(() => {
        db.prepare(`
        INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, title_id) DO UPDATE SET
        rating = excluded.rating, status = excluded.status, note = excluded.note, updated_at = excluded.updated_at
      `).run(input.profileId, input.titleId, rating === null ? null : Math.round(rating * 10),
          input.status, input.note.trim(), new Date().toISOString());
        if (viewing) writeViewing(viewing, viewingTitle, Date.now());
      });
    },
    deleteReview(profileId, titleId) {
      const result = db.prepare('DELETE FROM reviews WHERE profile_id = ? AND title_id = ?').run(profileId, titleId);
      if (!result.changes) throw new AppError(404, 'Bewertung nicht gefunden.');
    },
    viewing: () => db.prepare('SELECT * FROM viewing_states ORDER BY updated_at DESC').all().map(row => ({
      profileId: row.profile_id, titleId: row.title_id, state: row.state, season: row.season,
      episode: row.episode, blocked: Boolean(row.blocked), lastEpisodeId: row.last_episode_id, updatedAt: row.updated_at
    })),
    saveViewing(input, now = Date.now()) {
      const title = validateViewing(input);
      transaction(() => writeViewing(input, title, now));
    },
    reservations() {
      const groups = new Map();
      for (const row of db.prepare('SELECT title_id,profile_id FROM series_co_viewers ORDER BY title_id,profile_id').all()) {
        if (!groups.has(row.title_id)) groups.set(row.title_id, { titleId: row.title_id, profileIds: [] });
        groups.get(row.title_id).profileIds.push(row.profile_id);
      }
      return [...groups.values()];
    },
    saveLatest(profileId, titleId, episode, now = Date.now()) {
      store.profile(profileId);
      const title = store.title(titleId);
      requireInput(title.kind === 'tv' && validPublishedEpisode(episode, now), 'Ungueltige veroeffentlichte Folge.');
      const previous = store.viewing().find(item => item.profileId === profileId && item.titleId === titleId);
      transaction(() => {
        const updated = { ...title, latestEpisode: episode, episodeCheckedAt: new Date(now).toISOString() };
        store.saveTitle(updated);
        writeViewing({ profileId, titleId, state: 'caught_up', season: episode.season, episode: episode.episode,
          blocked: previous?.blocked || false }, updated, now);
      });
    },
    feedback: () => db.prepare('SELECT * FROM recommendation_feedback').all().map(row => ({
      profileId: row.profile_id, titleId: row.title_id, interested: Boolean(row.interested),
      skippedDay: row.skipped_day, rediscoveredDay: row.rediscovered_day, leaningAt: row.leaning_at
    })),
    react(input, now = Date.now()) {
      requireInput(typeof input.titleId === 'string', 'Titel fehlt.');
      store.title(input.titleId);
      requireInput(Array.isArray(input.profileIds) && input.profileIds.length > 0 &&
        input.profileIds.every(id => typeof id === 'string') && new Set(input.profileIds).size === input.profileIds.length,
      'Bitte unterschiedliche Profile auswaehlen.');
      input.profileIds.forEach(id => store.profile(id));
      requireInput(['interested', 'undo_interest', 'not_today', 'undo_today', 'leaning_away', 'undo_leaning_away', 'veto', 'undo_veto']
        .includes(input.reaction), 'Ungueltige Vorschlagsreaktion.');
      transaction(() => {
        for (const id of input.profileIds) {
          if (input.reaction === 'veto') {
            // Only the veto flag changes: existing progress and its timestamp stay untouched.
            db.prepare(`
              INSERT INTO viewing_states VALUES (?,?,'unknown',NULL,NULL,1,NULL,?)
              ON CONFLICT(profile_id,title_id) DO UPDATE SET blocked=1
            `).run(id, input.titleId, new Date(now).toISOString());
            continue;
          }
          if (input.reaction === 'undo_veto') {
            db.prepare('UPDATE viewing_states SET blocked=0 WHERE profile_id=? AND title_id=?').run(id, input.titleId);
            continue;
          }
          db.prepare('INSERT OR IGNORE INTO recommendation_feedback(profile_id,title_id) VALUES (?,?)').run(id, input.titleId);
          if (['interested', 'undo_interest'].includes(input.reaction)) {
            db.prepare('UPDATE recommendation_feedback SET interested=? WHERE profile_id=? AND title_id=?')
              .run(Number(input.reaction === 'interested'), id, input.titleId);
          } else if (['leaning_away', 'undo_leaning_away'].includes(input.reaction)) {
            db.prepare('UPDATE recommendation_feedback SET leaning_at=? WHERE profile_id=? AND title_id=?')
              .run(input.reaction === 'leaning_away' ? new Date(now).toISOString() : null, id, input.titleId);
          } else db.prepare('UPDATE recommendation_feedback SET skipped_day=? WHERE profile_id=? AND title_id=?')
            .run(input.reaction === 'not_today' ? berlinDay(now) : null, id, input.titleId);
        }
      });
    },
    recommendationRound: () => db.prepare('SELECT total FROM recommendation_rounds WHERE id=1').get().total,
    recordRecommendations(titles, profileIds, now = Date.now()) {
      transaction(() => {
        db.prepare('UPDATE recommendation_rounds SET total=total+1 WHERE id=1').run();
        for (const title of titles.filter(title => title.recommendationType === 'rediscovery')) {
          for (const id of profileIds) {
            db.prepare(`
              INSERT INTO recommendation_feedback(profile_id,title_id,rediscovered_day) VALUES (?,?,?)
              ON CONFLICT(profile_id,title_id) DO UPDATE SET rediscovered_day=excluded.rediscovered_day
            `).run(id, title.id, berlinDay(now));
          }
        }
      });
    },
    settings: () => JSON.parse(db.prepare('SELECT data FROM settings WHERE id = 1').get().data),
    saveSettings(settings) {
      db.prepare('UPDATE settings SET data = ? WHERE id = 1').run(JSON.stringify(settings));
      return settings;
    },
    pot() {
      const parseList = value => { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; } };
      const rows = db.prepare('SELECT title_id, status, boosts, note, added_at FROM pot_items ORDER BY added_at ASC').all().map(row => ({
        titleId: row.title_id,
        status: row.status,
        boostProfileIds: parseList(row.boosts),
        note: row.note || '',
        addedAt: row.added_at
      }));
      const pickRow = db.prepare('SELECT title_id, profile_ids, mood, picked_at, dismissed FROM pot_picks WHERE id = 1').get();
      const lastPick = pickRow && !pickRow.dismissed ? {
        titleId: pickRow.title_id,
        profileIds: parseList(pickRow.profile_ids),
        mood: pickRow.mood,
        pickedAt: pickRow.picked_at
      } : null;
      return {
        active: rows.filter(item => item.status === 'active'),
        leftover: rows.filter(item => item.status === 'leftover').reverse(),
        lastPick
      };
    },
    addPotItem({ titleId, boostProfileIds = [] }, now = Date.now()) {
      requireInput(typeof titleId === 'string' && titleId.length > 0, 'Titel fehlt.');
      store.title(titleId);
      requireInput(Array.isArray(boostProfileIds) && new Set(boostProfileIds).size === boostProfileIds.length &&
        boostProfileIds.every(id => typeof id === 'string'), 'Ungueltige Profilauswahl.');
      boostProfileIds.forEach(id => store.profile(id));
      const existing = db.prepare('SELECT status, boosts FROM pot_items WHERE title_id = ?').get(titleId);
      const activeCount = db.prepare("SELECT COUNT(*) AS n FROM pot_items WHERE status = 'active'").get().n;
      requireInput(existing?.status === 'active' || activeCount < 20, 'Im Topf koennen hoechstens 20 aktive Titel liegen.');
      const nextBoosts = existing && !boostProfileIds.length ? existing.boosts : JSON.stringify(boostProfileIds);
      db.prepare(`
        INSERT INTO pot_items(title_id, status, boosts, note, added_at) VALUES (?, 'active', ?, '', ?)
        ON CONFLICT(title_id) DO UPDATE SET status = 'active', boosts = excluded.boosts, note = '', added_at = excluded.added_at
      `).run(titleId, nextBoosts, new Date(now).toISOString());
      return store.pot();
    },
    updatePotItem(titleId, { boostProfileIds, status } = {}, now = Date.now()) {
      requireInput(typeof titleId === 'string' && titleId.length > 0, 'Titel fehlt.');
      const existing = db.prepare('SELECT status, boosts, note FROM pot_items WHERE title_id = ?').get(titleId);
      if (!existing) throw new AppError(404, 'Titel ist nicht im Topf.');
      let nextBoosts = existing.boosts;
      if (boostProfileIds !== undefined) {
        requireInput(Array.isArray(boostProfileIds) && new Set(boostProfileIds).size === boostProfileIds.length &&
          boostProfileIds.every(id => typeof id === 'string'), 'Ungueltige Profilauswahl.');
        boostProfileIds.forEach(id => store.profile(id));
        nextBoosts = JSON.stringify(boostProfileIds);
      }
      let nextStatus = existing.status;
      let nextNote = existing.note;
      if (status !== undefined) {
        requireInput(['active', 'leftover'].includes(status), 'Ungueltiger Topf-Status.');
        if (status === 'active' && existing.status !== 'active') {
          const activeCount = db.prepare("SELECT COUNT(*) AS n FROM pot_items WHERE status = 'active'").get().n;
          requireInput(activeCount < 20, 'Im Topf koennen hoechstens 20 aktive Titel liegen.');
          nextNote = '';
        }
        nextStatus = status;
      }
      db.prepare('UPDATE pot_items SET status = ?, boosts = ?, note = ?, added_at = ? WHERE title_id = ?')
        .run(nextStatus, nextBoosts, nextNote, new Date(now).toISOString(), titleId);
      return store.pot();
    },
    removePotItem(titleId) {
      db.prepare('DELETE FROM pot_items WHERE title_id = ?').run(titleId);
      return store.pot();
    },
    clearPot(status = 'active') {
      requireInput(['active', 'leftover'].includes(status), 'Ungueltiger Topf-Status.');
      db.prepare('DELETE FROM pot_items WHERE status = ?').run(status);
      return store.pot();
    },
    pickFromPot({ titleId, profileIds, mood, leftoverNotes = {} }, now = Date.now()) {
      requireInput(typeof titleId === 'string' && titleId.length > 0, 'Titel fehlt.');
      store.title(titleId);
      requireInput(Array.isArray(profileIds) && profileIds.length > 0 &&
        profileIds.every(id => typeof id === 'string') && new Set(profileIds).size === profileIds.length,
      'Bitte mindestens ein Profil auswaehlen.');
      profileIds.forEach(id => store.profile(id));
      requireInput(typeof mood === 'string' && mood.length > 0 && mood.length <= 40, 'Ungueltige Stimmung.');
      requireInput(leftoverNotes !== null && typeof leftoverNotes === 'object' && !Array.isArray(leftoverNotes), 'Ungueltige Restetopf-Notizen.');
      const timestamp = new Date(now).toISOString();
      transaction(() => {
        db.prepare('DELETE FROM pot_items WHERE title_id = ?').run(titleId);
        const remaining = db.prepare("SELECT title_id FROM pot_items WHERE status = 'active'").all();
        for (const row of remaining) {
          const rawNote = typeof leftoverNotes[row.title_id] === 'string' ? leftoverNotes[row.title_id].trim().slice(0, 80) : '';
          db.prepare("UPDATE pot_items SET status = 'leftover', boosts = '[]', note = ?, added_at = ? WHERE title_id = ?")
            .run(rawNote || 'War im Topf', timestamp, row.title_id);
        }
        // Keep only the 12 most recent leftover items so the Restetopf stays light.
        db.prepare(`
          DELETE FROM pot_items WHERE status = 'leftover' AND title_id NOT IN (
            SELECT title_id FROM pot_items WHERE status = 'leftover' ORDER BY added_at DESC LIMIT 12
          )
        `).run();
        db.prepare(`
          INSERT INTO pot_picks(id, title_id, profile_ids, mood, picked_at, dismissed) VALUES (1, ?, ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET title_id = excluded.title_id, profile_ids = excluded.profile_ids,
            mood = excluded.mood, picked_at = excluded.picked_at, dismissed = 0
        `).run(titleId, JSON.stringify(profileIds), mood, timestamp);
      });
      return store.pot();
    },
    dismissPotPick() {
      db.prepare('UPDATE pot_picks SET dismissed = 1 WHERE id = 1').run();
      return store.pot();
    }
  };
  return store;
}

// Offline helpers for moving the database. Prints counts and hashes only, never personal content.
//   node scripts/data.mjs export <quelle.sqlite> <ziel.sqlite>   konsistente Kopie (auch bei WAL)
//   node scripts/data.mjs digest <datei.sqlite>                  Zeilenzahlen und Pruefsumme
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const PERSONAL = ['profiles', 'reviews', 'viewing_states', 'recommendation_feedback', 'series_co_viewers', 'settings', 'recommendation_rounds', 'pot_items', 'pot_picks'];

const canonical = row => JSON.stringify(Object.keys(row).sort().map(key => [key, row[key]]));
const hash = values => createHash('sha256').update(values.join('\n')).digest('hex').slice(0, 16);

export function digest(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const rows = name => tables.has(name) ? db.prepare(`SELECT * FROM ${name}`).all().map(canonical).sort() : [];
    const counts = Object.fromEntries([...PERSONAL, 'titles'].map(name => [name, rows(name).length]));
    // Rows are sorted by content because VACUUM may renumber rowids.
    const personal = hash(PERSONAL.map(name => `${name}:${hash(rows(name))}`));
    return { counts, personal };
  } finally { db.close(); }
}

export function exportCopy(source, target) {
  if (!existsSync(source)) throw new Error('Quelldatei nicht gefunden.');
  if (existsSync(target)) throw new Error('Zieldatei existiert bereits. Bitte einen neuen Namen waehlen.');
  const db = new DatabaseSync(source, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(target); } finally { db.close(); }
  return digest(target);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, first, second] = process.argv.slice(2);
  try {
    if (command === 'digest' && first) console.log(JSON.stringify(digest(first), null, 2));
    else if (command === 'export' && first && second) console.log(JSON.stringify(exportCopy(first, second), null, 2));
    else throw new Error('Aufruf: node scripts/data.mjs export <quelle> <ziel> | digest <datei>');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

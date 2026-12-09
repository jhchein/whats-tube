import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const NAME = /^whats-tube-(\d{8})-(\d{6})\.sqlite$/;
const DAY = 86400000;
export const KEEP_BACKUPS = 14;

const stamp = now => new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

function listBackups(dir) {
  return readdirSync(dir).filter(name => NAME.test(name)).sort().reverse();
}

function backupTime(name) {
  const [, date, time] = NAME.exec(name);
  return Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}Z`);
}

// Writes a consistent copy under a temporary name first, so a crash never leaves a half-written backup in the list.
export function backupNow(store, dir, { now = Date.now(), keep = KEEP_BACKUPS } = {}) {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir).filter(name => name.endsWith('.partial'))) rmSync(join(dir, name), { force: true });
  const name = `whats-tube-${stamp(now)}.sqlite`;
  const partial = join(dir, `${name}.partial`);
  store.backupTo(partial);
  renameSync(partial, join(dir, name));
  for (const old of listBackups(dir).slice(keep)) rmSync(join(dir, old), { force: true });
  return name;
}

// Checks hourly and writes at most one backup per 23 hours, so restarts do not push old days out of the retention.
export function startBackups(store, dir, { now = Date.now, log = console.error, intervalMs = 3600000 } = {}) {
  const tick = () => {
    try {
      mkdirSync(dir, { recursive: true });
      const newest = listBackups(dir)[0];
      if (newest && now() - backupTime(newest) < 23 * 3600000) return;
      backupNow(store, dir, { now: now() });
    } catch (error) {
      log(`[whats-tube] Backup fehlgeschlagen: ${error.code || error.name}.`);
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

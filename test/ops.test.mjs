import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rootCertificates } from 'node:tls';
import { createApp, readConfig } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { createSources } from '../src/sources.mjs';
import { parseAllowedHosts, hostMatcher, originAllowed } from '../src/access.mjs';
import { backupNow, startBackups } from '../src/backup.mjs';

const emptyConfig = { tmdbToken: '', omdbKey: '', decisionKey: '', decisionEndpoint: '', decisionDeployment: '' };
const tempDir = t => {
  const directory = mkdtempSync(join(tmpdir(), 'whats-tube-ops-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

// fetch cannot set the Host header, so the access rules are tested with raw requests.
async function serverFor(t, allowedHosts) {
  const app = createApp({ filename: ':memory:', config: { ...emptyConfig, allowedHosts } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => { await new Promise(resolve => app.server.close(resolve)); app.store.close(); });
  const port = app.server.address().port;
  const send = (headers, { method = 'GET', path = '/healthz', body } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  return { ...app, port, send };
}

test('ALLOWED_HOSTS accepts host and host:port, rejects anything else', () => {
  assert.deepEqual(parseAllowedHosts(' 192.168.1.10:4317 , MyBox.TS.net,mybox.ts.net'), ['192.168.1.10:4317', 'mybox.ts.net']);
  assert.deepEqual(parseAllowedHosts(''), []);
  for (const bad of ['http://mybox', 'mybox:99999', 'mybox:0', 'a b', '*', 'mybox/path']) {
    assert.throws(() => parseAllowedHosts(bad), /ALLOWED_HOSTS/, bad);
  }
  assert.deepEqual(readConfig({ ALLOWED_HOSTS: 'nas.lan:4317' }).allowedHosts, ['nas.lan:4317']);
  const allowed = hostMatcher(4317, ['nas.lan:4317', 'mybox.ts.net']);
  assert(allowed('127.0.0.1:4317') && allowed('LOCALHOST:4317') && allowed('nas.lan:4317'));
  assert(allowed('mybox.ts.net') && allowed('mybox.ts.net:8443'), 'a host without a port matches any port');
  assert(!allowed('nas.lan:9999') && !allowed('127.0.0.1:1') && !allowed('evil.example') && !allowed(undefined));
  assert(originAllowed(undefined, allowed) && originAllowed('https://mybox.ts.net:8443', allowed));
  assert(!originAllowed('https://evil.example', allowed) && !originAllowed('null', allowed) && !originAllowed('ftp://nas.lan:4317', allowed));
});

test('only listed hosts are served, https origins from them are accepted, others get 403', async t => {
  const app = await serverFor(t, ['nas.lan:4317', 'mybox.ts.net']);
  const local = `127.0.0.1:${app.port}`;
  assert.equal(await app.send({ Host: local }), 200, 'loopback stays allowed');
  assert.equal(await app.send({ Host: 'nas.lan:4317' }), 200);
  assert.equal(await app.send({ Host: 'mybox.ts.net' }), 200);
  assert.equal(await app.send({ Host: 'evil.example' }), 403, 'unknown host, for example DNS rebinding');
  assert.equal(await app.send({ Host: 'nas.lan:9999' }), 403);
  const write = name => ({ method: 'POST', path: '/api/profiles', body: { name } });
  assert.equal(await app.send({ Host: 'mybox.ts.net', Origin: 'https://mybox.ts.net:8443' }, write('Gast eins')), 201, 'https behind Tailscale Serve');
  assert.equal(await app.send({ Host: 'nas.lan:4317', Origin: 'http://nas.lan:4317' }, write('Gast zwei')), 201);
  assert.equal(await app.send({ Host: 'nas.lan:4317', Origin: 'https://evil.example' }, write('Gast drei')), 403);
  assert.equal(await app.send({ Host: 'nas.lan:4317', 'Sec-Fetch-Site': 'cross-site' }, write('Gast vier')), 403);
  assert.equal(app.store.profiles().length, 4);
});

test('the default accepts loopback only and /healthz reveals no data', async t => {
  const app = await serverFor(t, undefined);
  assert.equal(await app.send({ Host: 'nas.lan:4317' }), 403);
  const body = await fetch(`http://127.0.0.1:${app.port}/healthz`).then(response => response.text());
  assert.equal(body, '{"ok":true}');
});

test('a backup is a readable consistent copy, partial files are cleaned up and only the newest 14 stay', t => {
  const dir = tempDir(t);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const [profile] = store.profiles();
  store.saveReview({ profileId: profile.id, titleId: store.catalog()[0].id, rating: 8.2, status: 'watched', note: 'Private note.' });
  writeFileSync(join(dir, 'whats-tube-20200101-000000.sqlite.partial'), 'half');
  const start = Date.parse('2026-11-01T03:00:00Z');
  let last;
  for (let day = 0; day < 16; day += 1) last = backupNow(store, dir, { now: start + day * 86400000 });
  const files = readdirSync(dir).sort();
  assert.equal(files.length, 14);
  assert(!files.some(name => name.endsWith('.partial')));
  assert.equal(files[0], 'whats-tube-20261103-030000.sqlite', 'the two oldest were removed');
  assert.equal(files.at(-1), last);
  const copy = new DatabaseSync(join(dir, last), { readOnly: true });
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM reviews').get().n, 1);
  copy.close();
});

test('scheduled backups write at most one per 23 hours, survive restarts and report failures without stopping', t => {
  const dir = tempDir(t);
  const store = openStore(':memory:');
  t.after(() => store.close());
  let clock = Date.parse('2026-11-12T10:00:00Z');
  const logs = [];
  const options = { now: () => clock, log: message => logs.push(message), intervalMs: 3600000 };
  startBackups(store, dir, options)();
  assert.equal(readdirSync(dir).length, 1);
  clock += 3600000;
  startBackups(store, dir, options)();
  assert.equal(readdirSync(dir).length, 1, 'a restart an hour later adds nothing');
  clock += 23 * 3600000;
  startBackups(store, dir, options)();
  assert.equal(readdirSync(dir).length, 2);
  const blocked = join(tempDir(t), 'file');
  writeFileSync(blocked, 'not a directory');
  startBackups(store, join(blocked, 'sub'), options)();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Backup fehlgeschlagen/);
  assert.doesNotMatch(logs[0], /Private|sub/);
});

test('data script exports a consistent copy and its digest ignores row order, not content', t => {
  const dir = tempDir(t);
  const source = join(dir, 'source.sqlite');
  const store = openStore(source);
  const [one, two] = store.profiles();
  const title = store.catalog()[0];
  store.saveReview({ profileId: one.id, titleId: title.id, rating: 7.4, status: 'watched', note: 'Secret opinion.' });
  store.react({ profileIds: [one.id, two.id], titleId: title.id, reaction: 'interested' });
  const script = join(import.meta.dirname, '..', 'scripts', 'data.mjs');
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));
  const target = join(dir, 'copy.sqlite');
  const exported = run('export', source, target);
  assert.deepEqual(run('digest', source), exported);
  assert.equal(exported.counts.reviews, 1);
  assert.equal(exported.counts.recommendation_feedback, 2);
  assert(!JSON.stringify(exported).includes('Secret'));
  assert(existsSync(target));
  assert.throws(() => execFileSync(process.execPath, [script, 'export', source, target], { stdio: 'pipe' }), /Command failed|existiert/);
  store.saveReview({ profileId: two.id, titleId: title.id, rating: 5.1, status: 'watched', note: '' });
  assert.notEqual(run('digest', source).personal, exported.personal);
  store.close();
});

test('backupNow copies an on-disk WAL database consistently and real fetch enforces redirect:error, timeout and TLS root certs', async t => {
  assert(rootCertificates.length > 0, 'Node runtime must ship or load TLS root certificates');

  // On-disk WAL backup (not :memory:)
  const dir = tempDir(t);
  const dbPath = join(dir, 'live.sqlite');
  const backupDir = join(dir, 'backups');
  const store = openStore(dbPath);
  const [profile] = store.profiles();
  store.saveReview({ profileId: profile.id, titleId: store.catalog()[0].id, rating: 8.7, status: 'watched', note: 'WAL check.' });
  const backupFile = backupNow(store, backupDir, { now: Date.parse('2026-12-09T12:00:00Z') });
  store.close();
  const copy = new DatabaseSync(join(backupDir, backupFile), { readOnly: true });
  assert.equal(copy.prepare('SELECT rating FROM reviews').get().rating, 87);
  copy.close();

  // Real globalThis.fetch transport check against a loopback HTTP server
  let targetHits = 0;
  let slowResponse;
  const stub = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/decision-ok' });
      res.end();
      return;
    }
    if (req.url === '/decision-ok') {
      targetHits += 1;
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const answers = Object.fromEntries(Object.entries(payload.questions).map(([key, question]) =>
          [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 3 }]));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answers }));
      });
      return;
    }
    if (req.url === '/slow') {
      slowResponse = res;
      return;
    }
    res.writeHead(404).end();
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  stub.unref();
  t.after(() => {
    slowResponse?.destroy();
    stub.close();
    stub.closeAllConnections?.();
  });
  const baseUrl = `http://127.0.0.1:${stub.address().port}`;
  const candidate = {
    id: 'fixture', title: 'Transport test', genres: ['comedy'], overview: 'Real fetch check.',
    ratings: {}, viewerScores: [{ profileId: 'p1', score: 6.5 }]
  };
  const opts = { profileIds: ['p1'], mood: 'relaxed', kind: 'movie', maxRuntime: 100 };

  const redirectSources = createSources({
    ...emptyConfig, decisionAuth: 'api-key', decisionKey: 'fixture-key',
    decisionEndpoint: `${baseUrl}/redirect`, decisionDeployment: 'Decision-1'
  }, fetch);
  await assert.rejects(redirectSources.decision([candidate], [candidate], [], opts), error => error.status === 502);
  assert.equal(targetHits, 0, 'redirect: error must block 302 redirects without following them');

  const okSources = createSources({
    ...emptyConfig, decisionAuth: 'api-key', decisionKey: 'fixture-key',
    decisionEndpoint: `${baseUrl}/decision-ok`, decisionDeployment: 'Decision-1'
  }, fetch);
  const ranked = await okSources.decision([candidate], [candidate], [], opts);
  assert.equal(targetHits, 1);
  assert.equal(ranked[0].engine, 'microsoft-decision-1');

  await assert.rejects(
    fetch(`${baseUrl}/slow`, { signal: AbortSignal.timeout(75) }),
    error => error.name === 'TimeoutError' || error.name === 'AbortError'
  );
});

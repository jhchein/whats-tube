import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDecisionAuth } from '../src/decision-auth.mjs';
import { createApp, readConfig } from '../src/server.mjs';
import { createSources } from '../src/sources.mjs';
import { AppError } from '../src/errors.mjs';

const FIXTURE_TARGET = Object.freeze({
  tenant: '11111111-1111-1111-1111-111111111111',
  subscription: '22222222-2222-2222-2222-222222222222',
  endpoint: 'https://example-foundry.services.ai.azure.com/providers/microsoft/v1/systemone'
});
const config = {
  decisionAuth: 'azure-cli', decisionEndpoint: FIXTURE_TARGET.endpoint,
  decisionDeployment: 'Decision-1', decisionKey: '',
  decisionAzureTenant: FIXTURE_TARGET.tenant,
  decisionAzureSubscription: FIXTURE_TARGET.subscription
};
const account = {
  subscription: 'Example-Nonprod-Subscription',
  subscriptionId: FIXTURE_TARGET.subscription, tenant: FIXTURE_TARGET.tenant
};
const start = Date.parse('2026-11-12T08:00:00Z');
const fakeToken = (expires, claims = {}) => [
  Buffer.from(JSON.stringify({ alg: 'fixture-only' })).toString('base64url'),
  Buffer.from(JSON.stringify({
    tid: FIXTURE_TARGET.tenant, aud: 'https://cognitiveservices.azure.com',
    exp: expires / 1000, ...claims
  })).toString('base64url'),
  'not-a-real-signature'
].join('.');

test('CLI tokens are reused in memory, renewed before expiry and guarded before every request', async () => {
  let time = start;
  const calls = [];
  let acquisitions = 0;
  const auth = createDecisionAuth(config, {
    now: () => time,
    runAzure: async args => {
      calls.push(args);
      if (args[1] === 'show') return account;
      acquisitions += 1;
      return { accessToken: fakeToken(time + 3600000) };
    }
  });
  const first = await auth.headers();
  assert.match(first.Authorization, /^Bearer /);
  assert.equal(first['api-key'], undefined);
  time += 1000;
  assert.deepEqual(await auth.headers(), first);
  assert.equal(acquisitions, 1);
  time = start + 3600000 - 120000;
  assert.notDeepEqual(await auth.headers(), first);
  assert.equal(acquisitions, 2);
  assert.deepEqual(calls.map(args => args[1]), ['show', 'get-access-token', 'show', 'show', 'get-access-token']);
  const tokenCall = calls.find(args => args[1] === 'get-access-token');
  assert.equal(tokenCall[tokenCall.indexOf('--subscription') + 1], FIXTURE_TARGET.subscription);
  assert.equal(tokenCall[tokenCall.indexOf('--resource') + 1], 'https://cognitiveservices.azure.com');
});

test('azure-cli works without explicit tenant/subscription guards and invalidates cache when the active session changes', async () => {
  const unguarded = {
    decisionAuth: 'azure-cli', decisionEndpoint: 'https://custom-foundry.services.ai.azure.com/providers/microsoft/v1/systemone',
    decisionDeployment: 'decision-1-1', decisionKey: ''
  };
  const otherTenant = '33333333-3333-3333-3333-333333333333';
  const otherSub = '44444444-4444-4444-4444-444444444444';
  let active = account;
  let acquisitions = 0;
  const auth = createDecisionAuth(unguarded, {
    now: () => start,
    runAzure: async args => {
      if (args[1] === 'show') return active;
      acquisitions += 1;
      return { accessToken: fakeToken(start + 3600000, { tid: active.tenant }) };
    }
  });
  const first = await auth.headers();
  assert.equal(acquisitions, 1);
  active = { subscription: 'Other-Sub', subscriptionId: otherSub, tenant: otherTenant };
  const second = await auth.headers();
  assert.equal(acquisitions, 2);
  assert.notDeepEqual(second, first);
});

test('a failed token request is not cached', async () => {
  let fail = true;
  const flaky = createDecisionAuth(config, { now: () => start, runAzure: async args => {
    if (fail) throw new AppError(409, 'Fixture session is unavailable.');
    return args[1] === 'show' ? account : { accessToken: fakeToken(start + 3600000) };
  } });
  await assert.rejects(flaky.headers(), error => error.status === 409);
  fail = false;
  assert.match((await flaky.headers()).Authorization, /^Bearer /);
});

test('a changed tenant or subscription blocks even a cached token when guards are configured', async () => {
  const wrongTenant = '99999999-9999-9999-9999-999999999999';
  const wrongSub = '88888888-8888-8888-8888-888888888888';
  for (const change of [{ tenant: wrongTenant }, { subscriptionId: wrongSub }]) {
    let active = account;
    const calls = [];
    const auth = createDecisionAuth(config, {
      now: () => start,
      runAzure: async args => {
        calls.push(args[1]);
        return args[1] === 'show' ? active : { accessToken: fakeToken(start + 3600000) };
      }
    });
    await auth.headers();
    active = { ...account, ...change };
    await assert.rejects(auth.headers(), error => error.status === 409 && /Tenant oder Subscription/.test(error.message));
    active = account;
    await auth.headers();
    assert.deepEqual(calls, ['show', 'get-access-token', 'show', 'show', 'get-access-token']);
  }
});

test('uppercase UUID guards match lowercase az output and non-UUID az output is rejected before token acquisition', async () => {
  const upperAuth = createDecisionAuth({
    ...config,
    decisionAzureTenant: FIXTURE_TARGET.tenant.toUpperCase(),
    decisionAzureSubscription: FIXTURE_TARGET.subscription.toUpperCase()
  }, {
    now: () => start,
    runAzure: async args => args[1] === 'show' ? account : { accessToken: fakeToken(start + 3600000, { tid: FIXTURE_TARGET.tenant.toUpperCase() }) }
  });
  assert.match((await upperAuth.headers()).Authorization, /^Bearer /);

  for (const badAccount of [{ tenant: 'not-a-uuid', subscriptionId: FIXTURE_TARGET.subscription }, { tenant: FIXTURE_TARGET.tenant, subscriptionId: 'bad" & calc' }]) {
    const auth = createDecisionAuth({ ...config, decisionAzureTenant: '', decisionAzureSubscription: '' }, {
      now: () => start,
      runAzure: async args => {
        if (args[1] === 'get-access-token') assert.fail('must not invoke get-access-token with unvalidated subscriptionId');
        return badAccount;
      }
    });
    await assert.rejects(auth.headers(), error => error.status === 409);
  }
});

test('readConfig validates decision auth, endpoint host/path, optional Azure UUID guards and *_FILE secrets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whats-tube-secrets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmdbFile = join(dir, 'tmdb.txt');
  const decisionFile = join(dir, 'decision.txt');
  writeFileSync(tmdbFile, '  fixture-file-tmdb  \n');
  writeFileSync(decisionFile, 'fixture-file-decision\n');

  const loaded = readConfig({
    TMDB_READ_TOKEN_FILE: tmdbFile,
    DECISION_API_KEY_FILE: decisionFile,
    DECISION_AUTH: 'azure-cli',
    DECISION_ENDPOINT: 'https://any-foundry.services.ai.azure.com/providers/microsoft/v1/systemone',
    DECISION_DEPLOYMENT: 'decision-1-1',
    DECISION_AZURE_TENANT: FIXTURE_TARGET.tenant.toUpperCase(),
    DECISION_AZURE_SUBSCRIPTION: FIXTURE_TARGET.subscription.toUpperCase()
  });
  assert.equal(loaded.tmdbToken, 'fixture-file-tmdb');
  assert.equal(loaded.decisionKey, 'fixture-file-decision');
  assert.equal(loaded.decisionAzureTenant, FIXTURE_TARGET.tenant);
  assert.equal(loaded.decisionAzureSubscription, FIXTURE_TARGET.subscription);

  // Direct env value overrides *_FILE.
  const direct = readConfig({ TMDB_READ_TOKEN: 'direct-token', TMDB_READ_TOKEN_FILE: join(dir, 'missing.txt') });
  assert.equal(direct.tmdbToken, 'direct-token');

  assert.throws(() => readConfig({ TMDB_READ_TOKEN_FILE: join(dir, 'missing.txt') }), /TMDB_READ_TOKEN_FILE/);
  assert.throws(() => readConfig({ DECISION_AUTH: 'unknown' }), /DECISION_AUTH/);
  assert.throws(() => readConfig({ DECISION_AZURE_TENANT: 'not-a-uuid' }), /DECISION_AZURE_TENANT/);
  assert.throws(() => readConfig({ DECISION_AZURE_SUBSCRIPTION: 'not-a-uuid' }), /DECISION_AZURE_SUBSCRIPTION/);
  assert.throws(() => readConfig({ DECISION_ENDPOINT: 'https://example.invalid/wrong/path' }), /systemone/);
  assert.throws(() => readConfig({
    DECISION_AUTH: 'azure-cli',
    DECISION_ENDPOINT: 'https://evil.example/providers/microsoft/v1/systemone'
  }), /Azure-AI-Host/);
});

test('wrong-tenant, wrong-audience, malformed and expired tokens cannot reach the model', async () => {
  for (const accessToken of [
    fakeToken(start + 3600000, { tid: 'wrong-tenant' }),
    fakeToken(start + 3600000, { aud: 'https://management.azure.com' }),
    fakeToken(start - 1000),
    fakeToken(start + 60000),
    'fixture-invalid-token'
  ]) {
    const auth = createDecisionAuth(config, {
      now: () => start,
      runAzure: async args => args[1] === 'show' ? account : { accessToken }
    });
    await assert.rejects(auth.headers(), error => error.status === 409 && !error.message.includes(accessToken));
  }
});

const candidate = {
  id: 'fixture', title: 'Synthetic comedy', genres: ['comedy'], overview: 'A warm comedy.',
  ratings: {}, viewerScores: [{ profileId: 'fixture-viewer', score: 6.5 }]
};
const options = { profileIds: ['fixture-viewer'], mood: 'relaxed', kind: 'movie', maxRuntime: 100 };

test('the adapter sends a Bearer token and drops cached credentials after a model failure', async () => {
  let acquisitions = 0;
  let requests = 0;
  const sources = createSources(config, async (url, init) => {
    requests += 1;
    assert.equal(url, FIXTURE_TARGET.endpoint);
    assert.match(init.headers.Authorization, /^Bearer /);
    assert.equal(init.headers['api-key'], undefined);
    const payload = JSON.parse(init.body);
    assert.equal(payload.model, 'Decision-1');
    return requests === 1 ? new Response('denied', { status: 401 })
      : Response.json({ answers: Object.fromEntries(Object.entries(payload.questions).map(([key, question]) =>
        [key, question.type === 'choice' ? { type: 'choice', choice: 'limited' } : { type: 'score', score: 3 }])) });
  }, {
    now: () => start,
    runAzure: async args => {
      if (args[1] === 'show') return account;
      acquisitions += 1;
      return { accessToken: fakeToken(start + 3600000) };
    }
  });
  await assert.rejects(sources.decision([candidate], [candidate], [], options), error => error.status === 502);
  assert.equal(requests, 1, 'no automatic fallback or retry');
  const result = await sources.decision([candidate], [candidate], [], options);
  assert.equal(acquisitions, 2);
  assert.equal(result[0].engine, 'microsoft-decision-1');
  assert.equal(result[0].score, 7.8);
});

test('CLI-session failure surfaces without a model request or API-key fallback', async () => {
  const sources = createSources({ ...config, decisionKey: 'fixture-ignored-key' },
    async () => assert.fail('No inference may occur'), {
      runAzure: async () => { throw new AppError(409, 'Fixture session is unavailable.'); }
    });
  await assert.rejects(sources.decision([candidate], [candidate], [], options), error => error.status === 409);
});

test('explicit API-key mode remains supported and never touches the CLI', async () => {
  const auth = createDecisionAuth({
    decisionAuth: 'api-key', decisionEndpoint: 'https://fixture.invalid', decisionDeployment: 'fixture', decisionKey: 'fixture-only-key'
  }, { runAzure: async () => assert.fail('API-key mode must not run CLI') });
  assert.deepEqual(await auth.headers(), { 'api-key': 'fixture-only-key' });
});

test('configured CLI mode is visible without probing Azure or invoking the model in local mode', async t => {
  const app = createApp({
    filename: ':memory:', config,
    fetcher: async () => assert.fail('Local mode must not call any external API')
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    app.store.close();
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.integrations.decision, true);
  assert.equal(state.integrations.decisionAuth, 'azure-cli');
  assert.equal(state.integrations.decisionPartial, false);
  assert(!JSON.stringify(state).includes('accessToken'));
  const response = await fetch(`${base}/api/recommendations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileIds: state.profiles.map(profile => profile.id), mood: 'any', kind: 'any',
      maxRuntime: 0, useModel: false, excludeIds: []
    })
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).engine, 'local');
});

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from './errors.mjs';

const execute = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const accountArgs = ['account', 'show', '--query', '{subscription:name, subscriptionId:id, tenant:tenantId}', '-o', 'json'];

export function decisionConfigured(config) {
  return Boolean(config.decisionEndpoint && config.decisionDeployment &&
    (config.decisionAuth === 'azure-cli' || config.decisionKey));
}

async function azureJson(args) {
  try {
    // Windows installs Azure CLI as az.cmd. All command arguments here are fixed literals or UUID-validated values.
    const { stdout } = process.platform === 'win32'
      ? await execute(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `az ${args.map(arg => `"${arg}"`).join(' ')}`],
        { windowsHide: true, windowsVerbatimArguments: true, timeout: 20000, maxBuffer: 65536 })
      : await execute('az', args, { timeout: 20000, maxBuffer: 65536 });
    return JSON.parse(stdout);
  } catch {
    // Process errors can contain token stdout or account details. Never expose the original error.
    throw new AppError(409, 'Azure-CLI-Zugang nicht verfuegbar. Installation, bestehende Anmeldung und Profil pruefen. Es wurde keine Anmeldung oder Profilumschaltung versucht.');
  }
}

export function createDecisionAuth(config, { runAzure = azureJson, now = Date.now } = {}) {
  let cached = null;
  const expectedTenant = config.decisionAzureTenant ? String(config.decisionAzureTenant).toLowerCase() : '';
  const expectedSubscription = config.decisionAzureSubscription ? String(config.decisionAzureSubscription).toLowerCase() : '';
  async function acquire() {
    if (!decisionConfigured(config)) throw new AppError(409, 'Microsoft Decision ist noch nicht vollstaendig konfiguriert.');
    if ((config.decisionAuth || 'api-key') === 'api-key') return { 'api-key': config.decisionKey };
    if (config.decisionAuth !== 'azure-cli') throw new AppError(409, 'Ungueltige Microsoft-Decision-Authentifizierung.');

    const account = await runAzure(accountArgs);
    const tenant = typeof account?.tenant === 'string' && UUID.test(account.tenant) ? account.tenant.toLowerCase() : '';
    const subscription = typeof account?.subscriptionId === 'string' && UUID.test(account.subscriptionId) ? account.subscriptionId.toLowerCase() : '';
    if (!tenant || !subscription) {
      cached = null;
      throw new AppError(409, 'Azure CLI meldet keinen gueltigen aktiven Tenant oder keine gueltige Subscription. Bitte Anmeldung pruefen.');
    }
    if ((expectedTenant && tenant !== expectedTenant) ||
      (expectedSubscription && subscription !== expectedSubscription)) {
      cached = null;
      throw new AppError(409, 'Azure-Tenant oder Subscription passt nicht zu DECISION_AZURE_TENANT / DECISION_AZURE_SUBSCRIPTION. Kein Profil wurde gewechselt.');
    }
    if (!cached || cached.tenant !== tenant || cached.subscription !== subscription || cached.expiresAt <= now() + 120000) {
      cached = null;
      const token = await runAzure([
        'account', 'get-access-token', '--subscription', subscription,
        '--resource', 'https://cognitiveservices.azure.com', '-o', 'json'
      ]);
      let claims;
      try {
        if (typeof token?.accessToken !== 'string' || token.accessToken.split('.').length !== 3) throw new Error();
        claims = JSON.parse(Buffer.from(token.accessToken.split('.')[1], 'base64url').toString('utf8'));
      } catch {
        throw new AppError(409, 'Azure CLI hat kein gueltiges Entra-Zugriffstoken geliefert.');
      }
      if (typeof claims?.tid !== 'string' || claims.tid.toLowerCase() !== tenant ||
        !['https://cognitiveservices.azure.com', 'https://cognitiveservices.azure.com/'].includes(claims?.aud) ||
        typeof claims?.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now() + 120000) {
        throw new AppError(409, 'Entra-Token hat einen falschen Tenant, eine falsche Zielgruppe oder ist bereits abgelaufen. Kein Modellaufruf wurde gesendet.');
      }
      cached = { value: token.accessToken, expiresAt: claims.exp * 1000, tenant, subscription };
    }
    return { Authorization: `Bearer ${cached.value}` };
  }

  return {
    invalidate() { cached = null; },
    headers: acquire
  };
}

const ENTRY = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;

// "host" matches that host on any port, "host:port" only that port. Case-insensitive.
export function parseAllowedHosts(value = '') {
  const entries = String(value).split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
  for (const entry of entries) {
    const port = entry.includes(':') ? Number(entry.split(':')[1]) : 1;
    if (!ENTRY.test(entry) || port < 1 || port > 65535) {
      throw new Error('ALLOWED_HOSTS erwartet kommagetrennt host oder host:port, zum Beispiel 192.168.1.10:4317.');
    }
  }
  return [...new Set(entries)];
}

export function hostMatcher(port, extra = []) {
  const local = [`127.0.0.1:${port}`, `localhost:${port}`];
  return value => {
    const host = String(value || '').toLowerCase();
    if (!host) return false;
    return local.includes(host) || extra.some(entry => entry.includes(':') ? entry === host : entry === host.split(':')[0]);
  };
}

// The Origin must itself be an allowed host. It may differ from the Host header behind a proxy and may use https.
export function originAllowed(origin, allowed) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && allowed(url.host);
  } catch { return false; }
}

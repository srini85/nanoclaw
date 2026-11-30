/**
 * Outlook refresh-token keep-alive.
 *
 * Microsoft refresh tokens expire after 90 days of inactivity (AADSTS700082),
 * and lifetime can't be extended by config. But every redemption returns a
 * fresh refresh token with a new 90-day window — so redeeming it periodically
 * and saving the rotated token keeps the login alive indefinitely.
 *
 * Run: npx tsx scripts/outlook-token-refresh.ts
 * Scheduled weekly via systemd user timer `nanoclaw-outlook-refresh.timer`.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');

const SCOPES =
  'https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.ReadWrite offline_access openid';

function readEnv(): Record<string, string> {
  if (!fs.existsSync(ENV_FILE)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(ENV_FILE, 'utf-8')
      .split('\n')
      .filter((l) => l.includes('=') && !l.startsWith('#'))
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
      }),
  );
}

function setEnvVar(key: string, value: string): void {
  const content = fs.readFileSync(ENV_FILE, 'utf-8');
  const regex = new RegExp(`^${key}=.*$`, 'm');
  const next = regex.test(content)
    ? content.replace(regex, () => `${key}=${value}`)
    : content + (content.endsWith('\n') ? '' : '\n') + `${key}=${value}\n`;
  // Atomic write so a crash never leaves a truncated .env
  const tmp = `${ENV_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, ENV_FILE);
}

async function main() {
  const env = readEnv();
  const clientId = env.MICROSOFT_CLIENT_ID;
  const clientSecret = env.MICROSOFT_CLIENT_SECRET;
  const tenantId = env.MICROSOFT_TENANT_ID || 'organizations';
  const refreshToken = env.MICROSOFT_REFRESH_TOKEN;

  if (!clientId || !refreshToken) {
    throw new Error('MICROSOFT_CLIENT_ID / MICROSOFT_REFRESH_TOKEN not set in .env');
  }

  const params: Record<string, string> = {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: SCOPES,
  };
  if (clientSecret) params.client_secret = clientSecret;

  const res = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = (await res.json()) as {
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!data.refresh_token) {
    throw new Error(
      `Refresh failed: ${data.error_description || data.error}\n` +
        'Re-login with: npx tsx scripts/outlook-auth-headless.ts',
    );
  }

  setEnvVar('MICROSOFT_REFRESH_TOKEN', data.refresh_token);

  const dataEnv = path.join(ROOT, 'data', 'env', 'env');
  if (fs.existsSync(path.dirname(dataEnv))) fs.copyFileSync(ENV_FILE, dataEnv);

  console.log(`✓ Outlook refresh token rotated (${new Date().toISOString()})`);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});

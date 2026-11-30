/**
 * Outlook OAuth2 setup for headless/remote hosts — authorization code + PKCE,
 * split into two steps so the browser can live on a different machine.
 *
 * Step 1:  npx tsx scripts/outlook-auth-headless.ts
 *            Prints a sign-in URL and stashes the PKCE verifier.
 *          Open the URL in any browser, sign in. The browser will land on
 *          http://localhost:3333/callback and fail to connect — that is expected.
 *          Copy the whole URL out of the address bar.
 *
 * Step 2:  npx tsx scripts/outlook-auth-headless.ts '<pasted-url-or-code>'
 *            Exchanges the code and writes MICROSOFT_REFRESH_TOKEN to .env.
 *
 * Requires MICROSOFT_CLIENT_ID (and optionally MICROSOFT_TENANT_ID,
 * MICROSOFT_CLIENT_SECRET) in .env.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');
const STATE_FILE = path.join(os.tmpdir(), 'nanoclaw-outlook-pkce.json');

const REDIRECT_URI = 'http://localhost:3333/callback';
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
  let content = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf-8') : '';
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(content)) {
    content = content.replace(regex, `${key}=${value}`);
  } else {
    content = content.endsWith('\n') || content === '' ? content : content + '\n';
    content += `${key}=${value}\n`;
  }
  fs.writeFileSync(ENV_FILE, content);
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function begin(clientId: string, tenantId: string): void {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = base64url(crypto.randomBytes(16));

  fs.writeFileSync(STATE_FILE, JSON.stringify({ verifier, state, tenantId }), { mode: 0o600 });

  const authUrl =
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize?` +
    new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: REDIRECT_URI,
      scope: SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });

  console.log('\n1. Open this URL in a browser on any machine and sign in:\n');
  console.log(authUrl);
  console.log(
    '\n2. The browser will end up on http://localhost:3333/callback and show a' +
      '\n   connection error. That is expected — the code is in the address bar.' +
      '\n\n3. Copy the whole URL and run:\n' +
      "\n   npx tsx scripts/outlook-auth-headless.ts '<pasted-url>'\n",
  );
}

function extractCode(input: string): { code: string; state: string | null } {
  const trimmed = input.trim().replace(/^['"]|['"]$/g, '');
  if (trimmed.includes('?') || trimmed.includes('code=')) {
    const qs = trimmed.slice(trimmed.indexOf('?') + 1);
    const params = new URLSearchParams(qs);
    const error = params.get('error');
    if (error) {
      throw new Error(`${error}: ${params.get('error_description') || 'no description'}`);
    }
    const code = params.get('code');
    if (!code) throw new Error('No "code" parameter found in the pasted URL.');
    return { code, state: params.get('state') };
  }
  return { code: trimmed, state: null };
}

async function finish(
  clientId: string,
  clientSecret: string | undefined,
  input: string,
): Promise<void> {
  if (!fs.existsSync(STATE_FILE)) {
    throw new Error(
      'No PKCE verifier found — run step 1 (no arguments) first, then paste the URL.',
    );
  }
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as {
    verifier: string;
    state: string;
    tenantId: string;
  };

  const { code, state } = extractCode(input);
  if (state !== null && state !== saved.state) {
    throw new Error('State mismatch — possible CSRF, or a stale URL. Re-run step 1.');
  }

  const tokenParams: Record<string, string> = {
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: saved.verifier,
    scope: SCOPES,
  };
  if (clientSecret) tokenParams.client_secret = clientSecret;

  const res = await fetch(
    `https://login.microsoftonline.com/${saved.tenantId}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(tokenParams).toString(),
    },
  );
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!data.refresh_token) {
    throw new Error(`Token exchange failed: ${data.error_description || data.error}`);
  }

  setEnvVar('MICROSOFT_REFRESH_TOKEN', data.refresh_token);
  console.log('\n✓ MICROSOFT_REFRESH_TOKEN saved to .env');

  const dataEnvDir = path.join(ROOT, 'data', 'env');
  if (fs.existsSync(dataEnvDir)) {
    fs.copyFileSync(ENV_FILE, path.join(dataEnvDir, 'env'));
    console.log('✓ Synced to data/env/env');
  }

  // Confirm the mailbox we actually got, so a wrong-account sign-in is caught here.
  if (data.access_token) {
    const me = await fetch('https://graph.microsoft.com/v1.0/me', {
      headers: { Authorization: `Bearer ${data.access_token}` },
    });
    if (me.ok) {
      const who = (await me.json()) as { mail?: string; userPrincipalName?: string };
      const addr = who.mail || who.userPrincipalName;
      console.log(`✓ Authenticated as ${addr}`);
      const expected = readEnv().MICROSOFT_EXPECTED_EMAIL;
      if (expected && addr && addr.toLowerCase() !== expected.toLowerCase()) {
        console.warn(
          `\n⚠  Expected ${expected} (MICROSOFT_EXPECTED_EMAIL) — you signed in as a different account.`,
        );
      }
    }
  }

  fs.unlinkSync(STATE_FILE);
  console.log('\nDone. Restart the service for changes to take effect.');
}

async function main() {
  const env = readEnv();
  const clientId = env.MICROSOFT_CLIENT_ID || process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = env.MICROSOFT_CLIENT_SECRET || process.env.MICROSOFT_CLIENT_SECRET;
  const tenantId = env.MICROSOFT_TENANT_ID || process.env.MICROSOFT_TENANT_ID || 'organizations';

  if (!clientId) {
    throw new Error('MICROSOFT_CLIENT_ID not set in .env — see scripts/outlook-auth.ts for setup.');
  }

  const arg = process.argv[2];
  if (arg) await finish(clientId, clientSecret, arg);
  else begin(clientId, tenantId);
}

main().catch((err) => {
  console.error('\nError:', err.message);
  process.exit(1);
});

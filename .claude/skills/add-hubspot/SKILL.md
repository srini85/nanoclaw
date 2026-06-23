---
name: add-hubspot
description: Add HubSpot CRM integration. Enables agents to read/write contacts, deals, and companies, and to log emails or notes against a contact as HubSpot engagements. Tool-only integration (no channel).
---

# Add HubSpot Integration

Adds a HubSpot CRM tool so the container agent can query and manage contacts,
companies, and deals, and log emails or notes as engagements. Authenticates
with a HubSpot Private App access token.

**API docs:** https://developers.hubspot.com/docs/api/overview
**Private Apps:** https://developers.hubspot.com/docs/api/private-apps

---

## Phase 1: Pre-flight

1. Check if `container/tools/hubspot.mjs` already exists. If so, tell the user
   the integration is already applied and offer to reconfigure (re-prompt for
   the token).
2. Check if `.env` already has `HUBSPOT_TOKEN` set. If so, credentials are
   already configured — skip to Phase 4 (Build and verify).

## Phase 2: Collect credentials

The user needs to create a HubSpot Private App and paste in the access token.

Tell the user:

> I need a HubSpot Private App access token:
>
> 1. Open HubSpot → **Settings → Integrations → Private Apps**
> 2. Click **Create a private app**
> 3. Name it (e.g., "NanoClaw")
> 4. On the **Scopes** tab, enable:
>    - `crm.objects.contacts.read` + `crm.objects.contacts.write`
>    - `crm.objects.companies.read` + `crm.objects.companies.write`
>    - `crm.objects.deals.read` + `crm.objects.deals.write`
>    - `crm.schemas.deals.read` (so we can read pipeline/stage IDs)
>    - `sales-email-read` (lets us log email engagements)
> 5. Click **Create app**, confirm, then copy the **Access token**.
>
> Paste the token here.

Once the user pastes the token, append it to `.env`:

```bash
cat >> .env << 'EOF'

# HubSpot CRM
HUBSPOT_TOKEN=<token-from-user>
EOF
```

## Phase 3: Apply code changes

The skill ships three pieces of code that need to be in place. If any are
missing (e.g. someone applied the skill partially), put them in.

### 3a. Container CLI tool

`container/tools/hubspot.mjs` — Node.js CLI exposing the HubSpot REST API to
the agent. Commands: `me`, `pipelines`, contact/company/deal CRUD, and
engagement logging (`log-email`, `log-note`, `get-engagements`). The full
file ships with this skill. If it's missing on the target install, copy it
from the upstream `skill/add-hubspot` branch.

### 3b. Env injection

In `src/container-runner.ts`, after the Lookout block, ensure this block is
present:

```typescript
// Pass HubSpot credentials if configured
const hubspotEnv = readEnvFile(['HUBSPOT_TOKEN', 'HUBSPOT_BASE_URL']);
for (const key of ['HUBSPOT_TOKEN', 'HUBSPOT_BASE_URL']) {
  const val = hubspotEnv[key] || process.env[key];
  if (val) args.push('-e', `${key}=${val}`);
}
```

### 3c. Agent-facing docs

- `groups/global/skills/hubspot.md` — full command reference and rules (the
  agent reads this when HubSpot work is requested).
- A new row in `groups/global/CLAUDE.md`:
  `| HubSpot CRM | /workspace/global/skills/hubspot.md | Reading/writing contacts, deals, companies; logging emails or notes against a contact |`
- A new section in `.env.example` documenting `HUBSPOT_TOKEN` and required
  scopes.

## Phase 4: Build and verify

```bash
# 1. Sanity-check the tool against HubSpot directly (host side)
HUBSPOT_TOKEN=<token> node container/tools/hubspot.mjs me

# 2. Rebuild the container so the new tool is baked in
./container/build.sh

# 3. Sync env into the container env dir
mkdir -p data/env && cp .env data/env/env

# 4. Rebuild host TypeScript
npm run build

# 5. Restart the service
#    Linux:
systemctl --user restart nanoclaw
#    macOS:
launchctl kickstart -k gui/$(id -u)/com.nanoclaw
```

If `hubspot me` in step 1 returns a JSON object with `portalId`, auth is
working. If it returns `401`, the token is wrong or missing scopes.

## Phase 5: First-use test

Tell the user to send this in their main channel:

> `@<bot> list my hubspot contacts` — verifies read access
> `@<bot> what deal stages do I have?` — runs `hubspot pipelines`

Once those work, you can offer to:

- Sync a specific lead from their Obsidian notes to HubSpot (creates contact +
  deal + note)
- Log a recent email as an engagement on the right contact

## Removal

1. Delete `container/tools/hubspot.mjs`
2. Remove the `HubSpot` env-injection block from `src/container-runner.ts`
3. Delete `groups/global/skills/hubspot.md` and remove the table row from
   `groups/global/CLAUDE.md`
4. Remove `HUBSPOT_TOKEN` from `.env` (and revoke the Private App in HubSpot
   if no longer needed)
5. Rebuild and restart:
   ```bash
   ./container/build.sh
   npm run build
   systemctl --user restart nanoclaw   # or launchctl kickstart on macOS
   ```

## Troubleshooting

### `HubSpot API 401`

The token is missing or wrong. Verify with:

```bash
HUBSPOT_TOKEN=<token> node container/tools/hubspot.mjs me
```

If that works but the container still 401s, the env wasn't injected. Check
`src/container-runner.ts` has the HubSpot block, then rebuild and restart.

### `HubSpot API 403 — missing scope`

The Private App needs the scope listed in the error. Edit the app in
HubSpot, add the scope, click **Update app**. The token does not change.

### Associations not appearing

Engagements (emails, notes) are created with the default association type to
the contact. If you don't see them in the HubSpot UI on the contact's
timeline, run `get-engagements --contact-id <id>` to confirm they exist —
the timeline can lag a few minutes.

---
name: add-linkedin
description: Add LinkedIn integration so the container agent can look up people and companies, search jobs, and read the feed/inbox (and optionally message) via the stickerdaniel/linkedin-mcp-server. Tool-only integration (no channel). Triggers on "add linkedin", "linkedin", "linkedin mcp".
---

# Add LinkedIn Integration

Adds LinkedIn tools to the container agent, backed by the
[stickerdaniel/linkedin-mcp-server](https://github.com/stickerdaniel/linkedin-mcp-server).

That server is **not** a simple API client — it drives a real LinkedIn session
through a Patchright/Chromium browser with a persistent profile and authenticates
via an **interactive browser login** (there is no API key or cookie env var). It
can't run inside the ephemeral, headless agent container. Instead it runs as a
long-lived **host-side service** in streamable-HTTP mode, and the container agent
connects to it over HTTP at `http://host.docker.internal:8000/mcp` (the container
already gets `--add-host=host.docker.internal:host-gateway`).

Tools default to **read-only**. The two write tools (`send_message`,
`connect_with_person`) are gated behind `LINKEDIN_ALLOW_WRITE=true`.

> ⚠️ **Heads-up for the user:** automating LinkedIn through a browser session
> violates LinkedIn's Terms of Service and can get the account restricted or
> banned. This uses the user's own logged-in session — proceed only if they
> accept that risk. Keep automated activity low-volume.

**Architecture:** `host: uvx linkedin-mcp (systemd) ──HTTP──> container agent`

---

## Phase 1: Pre-flight

1. If `LINKEDIN_MCP_URL` is already in `.env` **and**
   `~/.config/systemd/user/linkedin-mcp.service` exists, the integration is
   applied — skip to Phase 5 (Verify), or offer to re-run the login.
2. Confirm the host has a desktop/browser session available for the one-time
   login. **This step needs a real browser** — on a headless server the user
   must do it over a graphical session (VNC/X forwarding/RDP) or use the Docker
   fallback in Troubleshooting. If headless with no display, stop and explain.
3. Surface the ToS caveat above and get a clear go-ahead.

## Phase 2: Host service (uvx + systemd)

### 2a. Ensure `uv`/`uvx`

```bash
command -v uvx || curl -LsSf https://astral.sh/uv/install.sh | sh
```

`uvx` installs to `~/.local/bin/uvx` (referenced by the unit via `%h`).

### 2b. Authenticate once (interactive browser)

Run this **as the user** in a session with a browser; it opens LinkedIn, has the
user log in, and saves the profile to `~/.linkedin-mcp`:

```bash
uvx mcp-server-linkedin@latest --login
```

Wait for it to report a saved profile, then close it (Ctrl-C if it stays up).

### 2c. Install and start the systemd unit

Copy the unit template shipped with this skill and enable it:

```bash
mkdir -p ~/.config/systemd/user
cp "${CLAUDE_SKILL_DIR}/linkedin-mcp.service" ~/.config/systemd/user/linkedin-mcp.service
loginctl enable-linger "$USER"          # survive logout
systemctl --user daemon-reload
systemctl --user enable --now linkedin-mcp
systemctl --user status linkedin-mcp --no-pager
```

The unit binds `--host 0.0.0.0 --port 8000` so the Docker bridge gateway can
reach it. **Caveat:** `0.0.0.0` also exposes port 8000 on the LAN. On an
untrusted network, restrict it — e.g. `sudo ufw deny 8000` (the container reaches
it through the docker bridge, which UFW's default forward rules still permit), or
bind to the docker gateway IP instead.

## Phase 3: Apply code changes

These wire the host service into the container agent. If any are already present
(partial apply), leave them. The full implementation ships with this skill's repo
state; if a piece is missing, recreate it from this description.

### 3a. Agent-runner MCP wiring — `container/agent-runner/src/index.ts`

- A `linkedinUrl = process.env.LINKEDIN_MCP_URL` guard plus a `linkedinTools`
  array (read tools always; `send_message`/`connect_with_person` only when
  `LINKEDIN_ALLOW_WRITE === 'true'`), each mapped to `mcp__linkedin__<tool>`.
- `...linkedinTools` spread into `allowedTools`.
- A conditional `linkedin: { type: 'http', url: linkedinUrl }` entry in
  `mcpServers` (alongside `nanoclaw`), added only when `linkedinUrl` is set.
- Read-only is enforced by listing explicit tools (no `mcp__linkedin__*`
  wildcard), so the write tools simply aren't allowed unless opted in.

### 3b. Env injection — `src/container-runner.ts`

After the HubSpot block, a block that reads `LINKEDIN_MCP_URL` and
`LINKEDIN_ALLOW_WRITE` via `readEnvFile` and pushes them as `-e` args.

### 3c. Agent-facing docs

- `groups/global/skills/linkedin.md` — tool reference and rules.
- A row in `groups/global/CLAUDE.md` pointing at it.
- A LinkedIn section in `.env.example`.

### 3d. Sync per-group agent-runner source

Existing groups cache the agent-runner source; copy the updated file in:

```bash
for dir in data/sessions/*/agent-runner-src; do
  cp container/agent-runner/src/index.ts "$dir/"
done
```

## Phase 4: Configure and build

Add to `.env` (the URL both enables the integration and tells the container
where to connect):

```bash
cat >> .env << 'EOF'

# LinkedIn MCP (host-side streamable-http server)
LINKEDIN_MCP_URL=http://host.docker.internal:8000/mcp
# LINKEDIN_ALLOW_WRITE=true   # uncomment to allow send_message / connect_with_person
EOF
```

Then build and restart:

```bash
npm run build
./container/build.sh
mkdir -p data/env && cp .env data/env/env
systemctl --user restart nanoclaw     # Linux
# macOS: launchctl kickstart -k gui/$(id -u)/com.nanoclaw
```

## Phase 5: Verify

```bash
# 1. Host service is up and answering
systemctl --user status linkedin-mcp --no-pager
curl -sS -o /dev/null -w 'host: %{http_code}\n' http://127.0.0.1:8000/mcp

# 2. Container can reach the host service (mirrors how the agent connects)
docker run --rm --add-host=host.docker.internal:host-gateway curlimages/curl \
  -sS -o /dev/null -w 'container: %{http_code}\n' http://host.docker.internal:8000/mcp
```

A non-zero HTTP status (e.g. 400/406, not a connection error) means the endpoint
is reachable — MCP rejects a bare GET, which is expected.

Then test end-to-end from the main channel:

> `@<bot> look up my LinkedIn profile` → agent calls `mcp__linkedin__get_my_profile`
> `@<bot> search LinkedIn for ML engineers in Sydney` → `search_people`

If write tools are **not** enabled, `@<bot> send a LinkedIn message to …` should
be declined (the tool isn't in `allowedTools`).

## Removal

```bash
systemctl --user disable --now linkedin-mcp
rm ~/.config/systemd/user/linkedin-mcp.service
systemctl --user daemon-reload
```

Then remove the `LINKEDIN_*` lines from `.env`, the env-injection block from
`src/container-runner.ts`, the `linkedin` wiring from
`container/agent-runner/src/index.ts`, `groups/global/skills/linkedin.md` and its
`CLAUDE.md` row, re-run `npm run build && ./container/build.sh`, and restart.
Optionally `rm -rf ~/.linkedin-mcp` to drop the saved login.

## Troubleshooting

### Container can't reach the server / agent says LinkedIn isn't available
1. `systemctl --user status linkedin-mcp` — is it active? Check `journalctl --user -u linkedin-mcp`.
2. Confirm it binds `0.0.0.0`, not `127.0.0.1` (the unit's `--host 0.0.0.0`). A
   loopback bind is unreachable from the container.
3. Confirm `LINKEDIN_MCP_URL` is in `data/env/env` (run `cp .env data/env/env`
   after edits) and the container was rebuilt.

### Endpoint path
The server serves streamable-http at `/mcp`. If connections fail with 404, try a
trailing slash: `LINKEDIN_MCP_URL=http://host.docker.internal:8000/mcp/`.

### Login / session expired
LinkedIn sessions expire and can hit security checkpoints. Re-run
`uvx mcp-server-linkedin@latest --login`, then `systemctl --user restart linkedin-mcp`.

### Extra tools (`linkedin_mcp_extras.py`)
The unit launches the server through `linkedin_mcp_extras.py`, which registers
NanoClaw-specific tools on the same in-process browser session:

- `get_recent_connections(limit, check_messages)` — newest 1st-degree
  connections from My Network > Connections; with `check_messages=true` each
  entry gets `has_conversation` (messaging search per person, ~5 s each).
  Used by the `linkedin-new-connections` container skill.

Install/update: `mkdir -p ~/.config/linkedin-mcp && cp
.claude/skills/add-linkedin/linkedin_mcp_extras.py ~/.config/linkedin-mcp/`
then restart the unit. The server version is **pinned** in the unit
(`--from mcp-server-linkedin==X.Y.Z`) because the extras use server internals
(`get_ready_extractor`, `extractor._person._navigator/_session`) and because
`@latest` upgrades have broken startup before. To upgrade: bump the pin,
restart, and run `get_recent_connections(limit=5, check_messages=true)`.

### Server crash-loops: "HTTP transport on 0.0.0.0 ... no client token is set"
Newer `mcp-server-linkedin` releases require a bearer token when bound to a
non-loopback host. The shipped unit passes `--http-token-file
%h/.config/linkedin-mcp/http-token`; create it once:

```bash
mkdir -p ~/.config/linkedin-mcp && chmod 700 ~/.config/linkedin-mcp
(umask 077; openssl rand -hex 32 > ~/.config/linkedin-mcp/http-token)
```

`src/container-runner.ts` reads that file and passes it to the container as
`LINKEDIN_MCP_TOKEN`; the agent-runner sends it as `Authorization: Bearer`.

### Container gets 421 Misdirected Request
FastMCP's DNS-rebinding protection rejects `Host: host.docker.internal:8000`.
The unit sets `FASTMCP_HTTP_ALLOWED_HOSTS` (a JSON list; the whole
`Environment=` line must be single-quoted so systemd keeps the inner quotes).

### Login on a headless host reached over Tailscale
Tailscale SSH (`tailscale up --ssh`) does not support X11 forwarding. For the
one-time `--login`, SSH to the host's LAN IP (OpenSSH) with X11 forwarding
instead of the `*.ts.net` name.

### Headless host (no browser for login)
Do the `--login` on any machine with a browser, then copy `~/.linkedin-mcp` to
the server. Or run the server via Docker with the profile mounted:
`docker run --rm -i -p 8000:8000 -v ~/.linkedin-mcp:/home/pwuser/.linkedin-mcp stickerdaniel/linkedin-mcp-server:latest --transport streamable-http --host 0.0.0.0 --port 8000`
(still requires a pre-authenticated profile).

### Service didn't survive logout
Run `loginctl enable-linger "$USER"` so `systemd --user` keeps running when the
user isn't logged in.

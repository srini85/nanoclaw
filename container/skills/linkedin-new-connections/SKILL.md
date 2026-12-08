---
name: linkedin-new-connections
description: Review the user's most recently added LinkedIn connections that they haven't messaged yet, with each person's current role, company and work history. Use when asked about new/recent LinkedIn connections, who to reach out to, who hasn't been messaged, or for a connection follow-up list.
allowed-tools: mcp__linkedin__get_recent_connections, mcp__linkedin__get_person_profile, mcp__linkedin__get_company_profile
---

# LinkedIn: new connections not yet messaged

Requires the LinkedIn MCP server (`mcp__linkedin__*` tools). If those tools are
missing, say LinkedIn isn't connected and stop.

## Steps

1. **List recent connections with a message check** (one call):

   ```
   mcp__linkedin__get_recent_connections(limit=20, check_messages=true)
   ```

   - Newest first. Each item: `name`, `username`, `profile_url`, `headline`,
     `connected_on`, `has_conversation`.
   - Use the user's window if they gave one ("this week", "last 30") — raise
     `limit` to cover it, max ~40 (the check costs ~5 s per person). Drop
     anyone whose `connected_on` falls outside the window.
   - `has_conversation: false` → no messages either way → include.
     `true` → skip. `null` → couldn't tell; include but mark "unverified".

2. **Get work details for each unmessaged person** — one call each, sequential
   (the server runs one browser; parallel calls just queue):

   ```
   mcp__linkedin__get_person_profile(linkedin_username=<username>, sections="experience")
   ```

   Extract: current title, current company, time in role, location, the
   previous 1–2 roles, and anything notable in About (focus areas, what
   they're building). Add `education` to sections only if the user asks.
   For more than ~10 people, do the first 10 and offer to continue.

3. **Report** — one block per person, newest connection first:

   ```
   *Jane Example* — connected 7 Dec
   Head of Operations, ANZ @ Acme Corp (2 yrs 3 mos) · Sydney
   Before: Ops Director @ Example Group (4 yrs), FM Manager @ Sample Co
   Focus: integrated facilities management, asset services
   linkedin.com/in/jane-example
   ```

   End with a one-line count ("8 of 12 recent connections not yet messaged")
   and offer next steps: draft intro messages, or look up their companies
   (`get_company_profile`).

## Rules

- Read-only. Never send a message or connection request from this skill; if
  the user wants outreach, draft the text and wait for explicit approval of
  each message before using `send_message`.
- Don't invent details: if a profile section didn't load, say so.
- Keep the user's own channel formatting (see the formatting skill for the
  current channel).

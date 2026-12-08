"""Launch mcp-server-linkedin with NanoClaw's extra tools registered.

Run via uvx against a pinned server version (see linkedin-mcp.service):

    uvx --from mcp-server-linkedin==X.Y.Z python linkedin_mcp_extras.py <server args>

The extra tools reuse the server's own browser session (in-process), so they
share its login, rate limiting and sequential-tool locking. They depend on
server internals (get_ready_extractor, extractor._person._navigator/_session),
which is why the version is pinned; re-test after bumping it.
"""

from __future__ import annotations

import logging
from typing import Annotated, Any
from urllib.parse import quote_plus

from fastmcp import Context, FastMCP
from pydantic import Field

import linkedin_mcp_server.server as _server
from linkedin_mcp_server.dependencies import get_ready_extractor, tool_errors

logger = logging.getLogger("linkedin_mcp_extras")

CONNECTIONS_URL = "https://www.linkedin.com/mynetwork/invite-connect/connections/"

# Each connection card links to /in/<slug>/ (usually twice: photo + name) and
# shows "Connected on <date>". Group anchors by profile path and read the
# smallest ancestor that holds the whole card.
_CONNECTIONS_JS = """(limit) => {
  const root = document.querySelector('main') || document.body;
  const slugOf = href => {
    try {
      const u = new URL(href, location.origin);
      const m = u.pathname.match(/^\\/in\\/([^\\/]+)\\/?/);
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) { return null; }
  };
  const order = [];
  const anchors = new Map();
  for (const a of root.querySelectorAll('a[href*="/in/"]')) {
    const slug = slugOf(a.getAttribute('href'));
    if (!slug) continue;
    if (!anchors.has(slug)) { anchors.set(slug, []); order.push(slug); }
    anchors.get(slug).push(a);
  }
  const out = [];
  for (const slug of order) {
    if (out.length >= limit) break;
    let card = anchors.get(slug)[0];
    while (card && card !== root && !/Connected on/i.test(card.innerText || '')) {
      card = card.parentElement;
    }
    if (!card || card === root) continue;
    // Reject an ancestor that spans several people's cards.
    const others = [...card.querySelectorAll('a[href*="/in/"]')]
      .map(a => slugOf(a.getAttribute('href')))
      .filter(s => s && s !== slug);
    if (others.length) continue;
    const lines = (card.innerText || '').split('\\n').map(s => s.trim())
      .filter(s => s && !/^(Message|Remove connection|More actions|…|\\.\\.\\.)$/i.test(s));
    const connectedLine = lines.find(l => /^Connected on/i.test(l)) || null;
    const rest = lines.filter(l => l !== connectedLine && !/^Member[’']s name$/i.test(l)
      && !/^Member[’']s occupation$/i.test(l));
    out.push({
      username: slug,
      profile_url: 'https://www.linkedin.com/in/' + slug + '/',
      name: rest[0] || null,
      headline: rest[1] || null,
      connected_on: connectedLine ? connectedLine.replace(/^Connected on\\s*/i, '') : null,
    });
  }
  return { count: out.length, connections: out };
}"""

_LOAD_MORE_JS = """() => {
  const root = document.querySelector('main') || document.body;
  const links = root.querySelectorAll('a[href*="/in/"]');
  if (links.length) links[links.length - 1].scrollIntoView({block: 'end'});
  window.scrollTo(0, document.body.scrollHeight);
  for (const b of root.querySelectorAll('button, [role="button"]')) {
    if (/^(show|load) more/i.test((b.innerText || '').trim())) { b.click(); return 'clicked'; }
  }
  return 'scrolled';
}"""

# State of a /messaging/?searchTerm=<name> page: "none" when LinkedIn says it
# found nothing, "found" when a conversation row's title line is exactly the
# name (search also matches message bodies, so a loose hit is not enough),
# "other" when results exist but none is titled with the name, "pending"
# while results are still loading.
_MESSAGE_SEARCH_STATE_JS = """(name) => {
  const text = (document.querySelector('main') || document.body).innerText || '';
  if (/didn[’']t find anything/i.test(text)) return 'none';
  const norm = s => s.replace(/\\s+/g, ' ').trim().toLowerCase();
  const want = norm(name);
  const lines = text.split('\\n').map(norm);
  const listStart = lines.findIndex(l => l === 'conversation list');
  if (listStart === -1) return 'pending';
  const rows = lines.slice(listStart + 1);
  // Allow credential suffixes either way ("Danika Head GAICD" vs "Danika Head").
  const firstTwo = want.split(' ').slice(0, 2).join(' ');
  if (rows.some(l => l === want || (l.length > 3 && (l.startsWith(firstTwo) || want.startsWith(l)) && !l.startsWith('you:'))))
    return 'found';
  if (rows.some(l => l.startsWith('open the options list in your conversation'))) return 'other';
  return 'pending';
}"""

_RAW_JS = """() => {
  const root = document.querySelector('main') || document.body;
  const a = root.querySelector('a[href*="/in/"]');
  let card = a;
  for (let i = 0; card && i < 8; i++) card = card.parentElement;
  return {
    url: location.href,
    text: (root.innerText || '').slice(0, 4000),
    first_card_html: card ? card.outerHTML.slice(0, 4000) : null,
  };
}"""


async def _has_conversation(session: Any, person: Any, name: str | None) -> bool | None:
    """True/False if a messaging thread titled with `name` exists, None if unknown."""
    if not name:
        return None
    url = "https://www.linkedin.com/messaging/?searchTerm=" + quote_plus(name)
    try:
        await session.page.wait_for_timeout(1500)  # pace page loads
        await person._navigator._navigate_to_page(url)
        await session.check_rate_limit()
        for _ in range(16):
            state = await session.run_on_linkedin(_MESSAGE_SEARCH_STATE_JS, name)
            if state == "found":
                return True
            if state in ("none", "other"):
                # "other": results matched message text, not a thread with them.
                return False
            await session.page.wait_for_timeout(500)
    except Exception as e:  # noqa: BLE001 - one bad lookup shouldn't sink the list
        logger.warning("Message check failed for %s: %s", name, e)
    return None


def register_extra_tools(mcp: FastMCP, tool_timeout: float) -> None:
    @mcp.tool(
        # check_messages costs ~5 s per person; the server default (180 s) is too short.
        timeout=max(tool_timeout, 600),
        title="Get Recent Connections",
        annotations={"readOnlyHint": True, "openWorldHint": True},
        tags={"person"},
    )
    @tool_errors
    async def get_recent_connections(
        ctx: Context,
        limit: Annotated[int, Field(ge=1, le=100)] = 20,
        check_messages: bool = False,
        debug: bool = False,
    ) -> dict[str, Any]:
        """
        List the authenticated user's most recently added 1st-degree connections.

        Reads LinkedIn's "My Network > Connections" page, which is sorted by
        "Recently added", scrolling until `limit` cards are loaded.

        Args:
            ctx: FastMCP context for progress reporting
            limit: Maximum number of connections to return (1-100, default 20)
            check_messages: Also search the messaging inbox for each person and
                set has_conversation (true / false / null when undetermined).
                One page load per person, so keep limit modest (~25).
            debug: Return raw page text instead of parsed results (diagnostics)

        Returns:
            Dict with url, count and connections: a list of {username,
            profile_url, name, headline, connected_on[, has_conversation]},
            newest first, plus unmessaged_count when check_messages is set.
            Pass username to get_person_profile for work history.
        """
        extractor = await get_ready_extractor(ctx, tool_name="get_recent_connections")
        person = extractor._person
        session = person._session
        await ctx.report_progress(progress=0, total=100, message="Opening connections")

        await person._navigator._navigate_to_page(CONNECTIONS_URL)
        await session.check_rate_limit()
        try:
            await session.page.wait_for_selector('main a[href*="/in/"]', timeout=15000)
        except Exception:
            logger.debug("No profile links appeared on %s", CONNECTIONS_URL)
        await session.dismiss_modal()

        if debug:
            return await session.run_on_linkedin(_RAW_JS)

        result: dict[str, Any] = await session.run_on_linkedin(_CONNECTIONS_JS, limit)
        for i in range(15):
            if result.get("count", 0) >= limit:
                break
            before = result.get("count", 0)
            # The list may live in an inner scroll container, so bring the last
            # card into view (fires the lazy-load observer) and press any
            # "Show/Load more" button LinkedIn renders below the list.
            await session.run_on_linkedin(_LOAD_MORE_JS)
            await session.page.wait_for_timeout(2000)
            result = await session.run_on_linkedin(_CONNECTIONS_JS, limit)
            await ctx.report_progress(
                progress=min(90, 10 + i * 6), total=100, message="Loading more"
            )
            if result.get("count", 0) == before and i >= 2:
                break

        if check_messages:
            conns = result.get("connections", [])
            for n, c in enumerate(conns):
                await ctx.report_progress(
                    progress=50 + int(45 * n / max(1, len(conns))),
                    total=100,
                    message=f"Checking messages with {c.get('name')}",
                )
                c["has_conversation"] = await _has_conversation(session, person, c.get("name"))
            result["unmessaged_count"] = sum(
                1 for c in conns if c.get("has_conversation") is False
            )

        await ctx.report_progress(progress=100, total=100, message="Complete")
        return {"url": CONNECTIONS_URL, **result}


_original_register_post_tools = _server.register_post_tools


def _register_post_tools_and_extras(mcp: FastMCP, *args: Any, **kwargs: Any) -> None:
    _original_register_post_tools(mcp, *args, **kwargs)
    register_extra_tools(mcp, kwargs.get("tool_timeout") or (args[0] if args else 300))


_server.register_post_tools = _register_post_tools_and_extras


if __name__ == "__main__":
    from linkedin_mcp_server.__main__ import main

    main()

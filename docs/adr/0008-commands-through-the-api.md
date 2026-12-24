# 0008: Commands go through the API, and the site collects them

**Status:** accepted, 2026-12-24. Replaces the limit in 0005.

**Context.** The owner wants to change a few things about the night charge from the app. Nothing connects in
to a site (0001), and until now the agent could only read (0005).

**Decision.** The API stores a command for 2 minutes, the site's agent asks for it, checks it, carries it out
and reports how it ended. A command names the state to end up in, from a fixed list, so doing it twice does
no harm. The agent gets one new function that can set exactly the configured helpers, and checks everything
again itself. A switch in Home Assistant, off by default, shuts remote control out from the house's side.

**Who may.** Reading a house does not include changing it: that takes the group `batteryflow:<tenant>:control`
as well. The password must have been given in the last 15 minutes, which the provider has to show with
`auth_time`, and the request has to come from our own page. A house that is public takes no commands from the
public.

**Record.** Commands and an audit row for every attempt and every outcome are in PostgreSQL, and the database
allows one open command per control. A command that was never collected is `expired`; one collected and not
reported on is `unanswered`, because then nobody knows.

**When the database is down** there are no commands. Telemetry and pages carry on.

**Remaining risk.** Home Assistant cannot limit a token, so whoever takes over the agent itself has what its
user has. These limits stop a compromised website, API or login, not that.

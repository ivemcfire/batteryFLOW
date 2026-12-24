# 0009: The edge agent sets a few Home Assistant helpers

**Status:** accepted, 2026-12-24. Supersedes 0005 where it says the agent only reads

**Context.** The owner wants to change three things about the night charge from the app. The agent is the
only part that reaches Home Assistant.

**Decision.** One file writes, and it can make four calls: switch one helper on or off, set one time, set
one number. Which helpers is configuration, fixed at start-up and checked to be of the right kind, so no
command can name an entity or a service. The reader still only sends GET. Without a `controls` block the
agent asks for nothing and writes nothing. A test records every request and fails on any other.

**Checks at the site.** The agent trusts no check made before it: the command is one it knows, within
limits of its own, not expired by its own clock, not seen before, at most ten an hour, and the house's
switch reads `on` at that moment. It writes once, then reads back: only a state that lasts counts, as the
house switches back what it refuses.

**Restarts.** Ids seen and the hourly count are held in memory. A restart replays nothing, because the
platform hands a command out once and a command lives two minutes; one that claims longer is refused. A
command cut off by a restart is never tried again, and the platform does not learn how it ended.

**Remaining risk.** Home Assistant cannot limit a token. Whoever takes over the agent or reads its token
can do everything its user can, the inverter included: none of the checks above stand in their way, and
neither does the house switch. Those checks protect against a wrong or hostile platform and against our own
mistakes. Against a stolen token there is only keeping it in the agent's namespace and being able to
revoke it.

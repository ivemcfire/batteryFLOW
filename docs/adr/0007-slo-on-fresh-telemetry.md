# 0007: The service level objective is fresh telemetry

**Status:** accepted, 2026-12-23

**Context.** The page can load quickly and still show a house as it was an hour ago. "Is the API up" does
not answer the question a customer has: are these figures from now?

**Decision.** For each site, 99.5% of the minutes in a rolling 7 days have telemetry newer than 2 minutes.
That allows 50.4 bad minutes. Prometheus records each minute as good or bad, and the rules and the Grafana
dashboard come with the chart.

**Why freshness.** One figure covers the whole way: the house, its agent, the network and the API. It says
that something is broken, not which part. Request rate, errors and latency are on the dashboard for that,
without an objective of their own.

**Why 7 days.** It is as far back as a small Prometheus commonly keeps its data. A longer window would
need longer retention, and would quietly measure less than it claims without it.

**Why missing counts as bad.** When the API is down, or a site has not reported since it started, there is
no age to compare. A rule that only looks at existing series would call that healthy. So the sites that
must report are listed in the chart's values, and silence from one of them is a bad minute.

**Alerts.** Two, each on a long window and confirmed by a short one, so that they end soon after recovery:
10% of the budget within 1 hour (16.8 times the sustainable rate, confirmed over 5 minutes), and 25% within
6 hours (7 times, confirmed over 30 minutes).

**Cost.** The API runs as one replica that is replaced, not rolled, so a deploy can spend a minute or more
of the budget. Several deploys within an hour can fire the fast alert.

**What it cannot see.** While Prometheus itself is down, no minute is recorded, neither good nor bad, and
no alert fires: that needs a watcher outside it. Gaps that the agent fills in later still count as bad,
and wrong figures that arrive on time count as good.

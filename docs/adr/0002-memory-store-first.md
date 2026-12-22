# 0002: Telemetry in memory until real data arrives

**Status:** accepted, 2026-12-22; to be superseded in phase 3

**Context.** The first release proves the path from commit to cluster using simulated data only.

**Decision.** Keep 48 hours in the API's memory, behind a `Store` interface whose every call names the
tenant. A restart loses the data, and the sender refills the last 24 hours within one interval.

**Cost.** The API is limited to one replica, and a deploy causes a short outage.

**Next.** VictoriaMetrics behind the same interface, which removes both limits.

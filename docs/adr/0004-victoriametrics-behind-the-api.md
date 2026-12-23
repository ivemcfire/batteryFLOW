# 0004: Telemetry in VictoriaMetrics, behind the API

**Status:** accepted, 2026-12-22; supersedes 0002

**Context.** Weekly to yearly totals need history that survives a restart. A site sends about 50 values
every 10 seconds.

**Decision.** Single-node VictoriaMetrics, 400 days. The API stores each sample as time series and, next to
them, the power in every flow (solar to house, import, export and so on), so totals are a plain sum.
Import and export are split per sample, so they no longer cancel out within a 5-minute step.

**Tenancy.** VictoriaMetrics has no tenants in the single-node version. Every write and query carries the
tenant as a label, set by the API from its own site list, and a network policy lets only the API connect.

**Gaps.** A site asks for the newest sample held, then sends what is missing, oldest first, before live
data. The newest sample therefore always marks how far it got, and a crash halfway leaves no hole.

**An invented past.** The simulator also has a year that was never sent. It asks for the oldest sample held and
fills in what came before, backwards and with pauses, beside its live data. The oldest sample then marks how far it
got, so a restart sends nothing twice. Its samples depend on the time alone. The API refuses anything older than
the 400 days that are kept.

**Cost.** One replica on one node: while it is down there are no totals, and sites catch up afterwards.
Year totals are added up in 30-day pieces to stay within 512 MB.

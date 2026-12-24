# 0005: The edge agent can only read Home Assistant

**Status:** accepted, 2026-12-22. Where it says the agent only reads, superseded by 0009, 2026-12-24

**Context.** Home Assistant cannot limit a token to reading: a token that can read a sensor can also
switch what its user can switch. The agent holds such a token.

**Decision.** The agent has one function that talks to Home Assistant, and it only sends GET. Everything
that changes something there needs POST. A test records every request the agent makes and fails on
anything else. The token belongs to its own user, without administrator rights, and only the agent's
namespace holds it.

**Mapping.** Which entity holds which figure is configuration, so the code knows nothing about a
particular house. A figure that is unavailable is never replaced by zero: the sample is left out.

**Gaps.** After an outage of the agent or the platform, the missing minutes are rebuilt from Home
Assistant's own recorder, up to nine days back. While Home Assistant itself is down nothing is recorded,
and that gap stays.

**Limit.** This protects against mistakes in our code, not against someone who takes over the agent and
its token. Remote control will be a separate decision.

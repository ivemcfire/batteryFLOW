# 0001: Sites connect out, nothing connects in

**Status:** accepted, 2026-12-22

**Context.** Telemetry comes from equipment in people's homes. Opening a port on each home network would
make every site a target and a support problem.

**Decision.** Each site runs a process that sends samples to the API over HTTPS with its own key.
The API derives tenant and site from the key, never from the request body. Each response states the
newest sample already held, so the sender can find and fill a gap after an outage.

**Cost.** The platform cannot ask a site for data; it waits. Commands will need the site to poll.

**Rejected.** A VPN to every site: more to operate, and it exposes whole networks to the platform.

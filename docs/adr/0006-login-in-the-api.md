# 0006: The API holds the login, in a stateless cookie

**Status:** accepted, 2026-12-22

**Context.** Real houses need readers to sign in, and each reader may see only their own. An identity
provider that speaks OpenID Connect already knows the people and their groups.

**Decision.** The API runs the authorization code flow, with PKCE, state and nonce, and checks the
signature of the ID token itself. A group named `batteryflow:<tenant>` in that token lets its members read
that tenant. Nothing else in a request can name a tenant. One function decides whose data a reader sees,
and a test walks every route the API has to prove it.

**Why the API.** The browser never holds a token, so a script on the page cannot steal one. The decision
sits next to the data, and does not trust a header set by a proxy in front that someone could go around.

**Why a stateless cookie.** The user's id, name and tenants are encrypted in the cookie itself, HttpOnly
and for this host only. There is no session table to run, back up or lose, and a restart signs nobody out.

**When the provider is down** the API still starts and serves. Whoever is signed in stays so, and new
logins get a 503 until it is back.

**One issuer, two ways to it.** Browsers use the provider's public address, which may be guarded by a proxy
that would turn the API away. The API can be given an address inside the cluster for its own requests. The
issuer stays the public one, and tokens are checked against it either way.

**Cost.** The server cannot take a session back. Removing someone from a group takes effect at their next
login, 12 hours at most, and a copied cookie works that long even after signing out. Changing the session
key ends every session at once. Signing out here does not sign out of the identity provider.

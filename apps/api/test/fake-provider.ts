import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const newKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 });

export const CLIENT = { id: 'batteryflow', secret: 'test-client-secret' };
export interface Person { sub: string; name?: string; groups?: unknown }

/** A small OpenID provider: real HTTP, real codes, real signatures. Whoever is `person` gets signed in. */
export async function startProvider(redirectUri: string, port = 0) {
  const key = newKey();
  const codes = new Map<string, URLSearchParams>();
  const provider = {
    issuer: '',
    /** Where it really listens; the issuer may be another, public name. */
    url: '',
    forwardedHosts: [] as unknown[],
    person: { sub: 'nobody' } as Person,
    /** What the last visit to the login page asked for. */
    asked: new URLSearchParams(),
    /** Claims to get wrong on purpose. */
    override: {} as Record<string, unknown>,
    /** Signs with a key the provider never published. */
    forge: false,
    close: () => new Promise((done) => server.close(done)),
  };

  const token = (nonce: string | null) => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: provider.issuer, aud: CLIENT.id, iat: now, exp: now + 300, nonce, ...provider.person, ...provider.override };
    const body = `${base64({ alg: 'RS256', kid: 'k1' })}.${base64(claims)}`;
    return `${body}.${sign('sha256', Buffer.from(body), (provider.forge ? newKey() : key).privateKey).toString('base64url')}`;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, provider.issuer);
    provider.forwardedHosts.push(req.headers['x-forwarded-host']);
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: provider.issuer,
        authorization_endpoint: `${provider.issuer}/authorize`,
        token_endpoint: `${provider.issuer}/token`,
        jwks_uri: `${provider.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') {
      return json(200, { keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const right = q.get('client_id') === CLIENT.id && q.get('redirect_uri') === redirectUri && q.get('response_type') === 'code'
        && q.get('code_challenge_method') === 'S256' && q.get('state') && q.get('nonce');
      if (!right) return json(400, { error: 'invalid_request' });
      provider.asked = q;
      const code = randomUUID();
      codes.set(code, q);
      return res.writeHead(302, { location: `${redirectUri}?${new URLSearchParams({ code, state: q.get('state')! })}` }).end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const asked = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      const right = asked && asked.get('code_challenge') === challenge && form.get('redirect_uri') === redirectUri
        && form.get('client_id') === CLIENT.id && form.get('client_secret') === CLIENT.secret;
      if (!right) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: randomUUID(), token_type: 'Bearer', expires_in: 300, id_token: token(asked.get('nonce')) });
    }
    return json(404, {});
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  provider.issuer = provider.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
}

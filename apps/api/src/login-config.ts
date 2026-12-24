import { hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

export interface LoginConfig {
  issuer: URL;
  /** Where this server reaches the provider, when that is not the issuer's own address. */
  internalUrl?: URL;
  clientId: string;
  clientSecret: string;
  /** Origin the browser uses. Redirects are built from this, never from the Host header. */
  publicUrl: URL;
  /** One key per cookie, so one can never be passed off as the other. */
  sessionKey: Buffer;
  attemptKey: Buffer;
}

const LOGIN_ONLY = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET_FILE', 'SESSION_KEY_FILE'] as const;

/** Nothing set means no login. Half a configuration is a mistake, so it stops the start. */
export function loginConfig(env: Record<string, string | undefined>): LoginConfig | undefined {
  if (LOGIN_ONLY.every((name) => !env[name])) return undefined;
  const missing = [...LOGIN_ONLY, 'PUBLIC_URL'].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`login is only partly configured, missing: ${missing.join(', ')}`);

  const publicUrl = secureUrl('PUBLIC_URL', env.PUBLIC_URL!);
  if (publicUrl.href !== `${publicUrl.origin}/`) throw new Error('PUBLIC_URL must be an origin, without a path');
  const internalUrl = env.OIDC_INTERNAL_URL ? URL.parse(env.OIDC_INTERNAL_URL) : undefined;
  if (internalUrl === null) throw new Error('OIDC_INTERNAL_URL is not a URL');
  const secret = readSecret('SESSION_KEY_FILE', env.SESSION_KEY_FILE!);
  if (secret.length < 32) throw new Error('the session key must be at least 32 random characters');
  const key = (purpose: string) => Buffer.from(hkdfSync('sha256', secret, '', `batteryflow ${purpose}`, 32));
  return {
    issuer: secureUrl('OIDC_ISSUER', env.OIDC_ISSUER!),
    ...(internalUrl && { internalUrl }),
    clientId: env.OIDC_CLIENT_ID!,
    clientSecret: readSecret('OIDC_CLIENT_SECRET_FILE', env.OIDC_CLIENT_SECRET_FILE!),
    publicUrl,
    sessionKey: key('session'),
    attemptKey: key('login attempt'),
  };
}

export function readSecret(name: string, file: string) {
  const value = readFileSync(file, 'utf8').trim();
  if (!value) throw new Error(`the file in ${name} is empty`);
  return value;
}

/** Plain HTTP is for development on this machine only. */
export const isLoopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

function secureUrl(name: string, value: string) {
  const url = URL.parse(value);
  if (!url) throw new Error(`${name} is not a URL`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) throw new Error(`${name} must use https`);
  return url;
}

import type { Me } from '@batteryflow/contract';
import { useState } from 'react';

/** Sign in, or the name and sign out. Both load the page afresh, so nothing of the previous reader stays on it. */
export function Account({ user }: { user: Me['user'] }) {
  const [failed, setFailed] = useState(false);
  if (!user) return <p className="account"><a href="/api/v1/auth/login">Sign in</a></p>;

  const signOut = async () => {
    const res = await fetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => null);
    if (res?.ok) location.reload();
    else setFailed(true);
  };
  return (
    <p className="account">
      {failed ? <span role="alert">Still signed in. Try again.</span> : <span className="name">{user.name}</span>}
      <button type="button" onClick={signOut}>Sign out</button>
    </p>
  );
}

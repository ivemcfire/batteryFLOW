export interface State {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
}

export interface Change {
  ts: number;
  state: string;
}

/**
 * Reads from Home Assistant, and can do nothing else: `get` is the only way out of this file and it only
 * sends GET, while everything that switches or changes something needs POST. Its token could do more.
 * The few writes there are have a file of their own, `home-assistant-writer.ts`.
 */
export class HomeAssistant {
  #url: string;
  #token: string;

  constructor(url: string, token: string) {
    this.#url = url;
    this.#token = token;
  }

  async #get(path: string, query: Record<string, string> = {}) {
    const url = new URL(path, this.#url);
    url.search = new URLSearchParams(query).toString();
    const res = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${this.#token}` },
      redirect: 'error', // the token goes to this address only
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Home Assistant returned ${res.status} for ${path}`);
    return res.json();
  }

  async states() {
    const states = (await this.#get('/api/states')) as State[];
    return new Map(states.map((s) => [s.entity_id, s]));
  }

  /** Every recorded change between two moments, starting with the state each entity had at `from`. */
  async history(entities: string[], from: number, to: number) {
    const rows = (await this.#get(`/api/history/period/${new Date(from).toISOString()}`, {
      filter_entity_id: entities.join(','),
      end_time: new Date(to).toISOString(),
      minimal_response: '',
      no_attributes: '',
      significant_changes_only: '0',
    })) as { entity_id: string; state: string; last_changed: string }[][];
    return new Map(rows.filter((r) => r.length > 0).map((changes): [string, Change[]] =>
      [changes[0]!.entity_id, changes.map((c) => ({ ts: Date.parse(c.last_changed), state: c.state }))]));
  }
}

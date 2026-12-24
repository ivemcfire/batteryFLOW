/**
 * Everything the agent can change in Home Assistant: the three helpers named in the config. The entities are
 * fixed when it is made and no method takes a service or an entity, so no command can name one.
 */
export class HomeAssistantWriter {
  #url: string;
  #token: string;
  #entities: { chargeFull: string; finishBy: string; nightTarget: string };
  #timeoutMs: number;

  constructor(url: string, token: string, entities: { chargeFull: string; finishBy: string; nightTarget: string }, timeoutMs = 10_000) {
    this.#url = url;
    this.#token = token;
    this.#entities = entities;
    this.#timeoutMs = timeoutMs;
  }

  async #post(path: string, body: Record<string, string | number>) {
    const res = await fetch(new URL(path, this.#url), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error', // the token goes to this address only
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`Home Assistant returned ${res.status} for ${path}`);
  }

  setChargeFull(on: boolean) {
    return this.#post(`/api/services/input_boolean/${on ? 'turn_on' : 'turn_off'}`, { entity_id: this.#entities.chargeFull });
  }

  setFinishBy(time: string) {
    return this.#post('/api/services/input_datetime/set_datetime', { entity_id: this.#entities.finishBy, time: `${time}:00` });
  }

  setNightTarget(percent: number) {
    return this.#post('/api/services/input_number/set_value', { entity_id: this.#entities.nightTarget, value: percent });
  }
}

/**
 * redis-store.js
 * User state in Upstash Redis, using its REST API with plain fetch (no packages).
 * Used on Vercel, where functions have no lasting disk.
 *
 * Keys (prefix "mywater:"):
 *   user:<id>     JSON state
 *   rev:<id>      revision number, for compare-and-set
 *   users         set of all user ids (for the reminder check)
 *   upd:<id>      Telegram update ids already handled (expire after 1 day)
 *
 * Writes use a small Lua script that saves only if nobody else saved the same
 * user since we read it; otherwise update() reads again and retries. So a
 * reminder check, a button tap and a Mini App upload at the same moment never
 * overwrite each other.
 *
 * Environment (either pair — Vercel's Upstash integration sets the KV_* names):
 *   KV_REST_API_URL + KV_REST_API_TOKEN
 *   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 */

import { applyUpdate } from './store.js';

const CAS_SCRIPT = `
local current = redis.call('GET', KEYS[2])
if (current or '0') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[3])
redis.call('SADD', KEYS[3], ARGV[4])
return 1
`;
const MAX_ATTEMPTS = 5;

export function redisConfigFromEnv(env = process.env) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null;
}

export class RedisStore {
  #url;
  #token;
  #fetch;
  #prefix;

  constructor({ url, token, prefix = 'mywater:', fetchImpl = globalThis.fetch }) {
    if (!url || !token) throw new Error('RedisStore needs the Upstash REST url and token.');
    this.#url = url;
    this.#token = token;
    this.#prefix = prefix;
    this.#fetch = fetchImpl;
  }

  async #request(pathname, body) {
    const res = await this.#fetch(`${this.#url}${pathname}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.#token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) throw new Error(`Redis request failed: ${res.status} ${json?.error ?? res.statusText}`);
    return json;
  }

  /** One command, e.g. ['GET', 'key']. */
  async command(args) {
    const json = await this.#request('', args);
    if (json.error) throw new Error(`Redis ${args[0]} failed: ${json.error}`);
    return json.result;
  }

  /** Several commands in one round trip. */
  async pipeline(commands) {
    const json = await this.#request('/pipeline', commands);
    return json.map((item, i) => {
      if (item.error) throw new Error(`Redis ${commands[i][0]} failed: ${item.error}`);
      return item.result;
    });
  }

  #keys(userId) {
    return {
      user: `${this.#prefix}user:${userId}`,
      rev: `${this.#prefix}rev:${userId}`,
      users: `${this.#prefix}users`,
    };
  }

  async #read(userId) {
    const keys = this.#keys(userId);
    const [raw, rev] = await this.pipeline([['GET', keys.user], ['GET', keys.rev]]);
    return { state: raw ? JSON.parse(raw) : null, rev: Number(rev) || 0 };
  }

  async get(userId) {
    return (await this.#read(userId)).state;
  }

  /** All states in one MGET (one Redis command, however many users). */
  async getMany(userIds) {
    if (!userIds.length) return [];
    const raws = await this.command(['MGET', ...userIds.map((id) => this.#keys(id).user)]);
    return raws.map((raw) => (raw ? JSON.parse(raw) : null));
  }

  async update(userId, fn) {
    const keys = this.#keys(userId);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const { state: current, rev } = await this.#read(userId);
      const outcome = applyUpdate(userId, current, fn);
      if (!outcome.changed) return outcome;
      const saved = await this.command([
        'EVAL', CAS_SCRIPT, '3', keys.user, keys.rev, keys.users,
        String(rev), JSON.stringify(outcome.state), String(rev + 1), String(userId),
      ]);
      if (Number(saved) === 1) return outcome;
      await new Promise((resolve) => { setTimeout(resolve, 20 * attempt + Math.random() * 30); });
    }
    throw new Error(`Could not save user ${userId}: too many concurrent changes.`);
  }

  async listUserIds() {
    const ids = await this.command(['SMEMBERS', this.#keys(0).users]);
    return (ids ?? []).map(Number).filter(Number.isSafeInteger);
  }

  async claimUpdate(updateId) {
    const ok = await this.command(['SET', `${this.#prefix}upd:${updateId}`, '1', 'NX', 'EX', '86400']);
    return ok === 'OK';
  }
}

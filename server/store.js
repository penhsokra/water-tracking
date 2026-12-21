/**
 * store.js
 * Per-user state storage. Two implementations share one async interface:
 *
 *   get(userId)            -> state | null
 *   update(userId, fn)     -> { state, result, changed }
 *       fn(state) receives a copy of the user's state (a new one if the user
 *       is unknown), changes it synchronously and may return a result. The copy
 *       is saved only if it changed. fn may run more than once when another
 *       request changed the same user at the same time, so it must not have
 *       side effects (send Telegram messages AFTER update() returns).
 *   getMany(userIds)       -> (state | null)[]   (one round trip on Redis)
 *   listUserIds()          -> number[]
 *   claimUpdate(updateId)  -> true the first time, false for a repeated Telegram update
 *
 * FileStore   — one JSON file per user in DATA_DIR (VPS / Render / Docker with a disk).
 * RedisStore  — Upstash Redis over its REST API (Vercel and other serverless hosts),
 *               see redis-store.js.
 */

import {
  mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createUserState } from './core.js';

/** Run fn on a copy of state; tell whether it changed. */
export function applyUpdate(userId, current, fn) {
  const before = current ? JSON.stringify(current) : null;
  const state = current ? structuredClone(current) : createUserState(userId);
  const result = fn(state);
  const changed = JSON.stringify(state) !== before;
  return { state, result, changed };
}

export class FileStore {
  #dir;
  #users = new Map();
  #seenUpdates = new Set();

  constructor(dir) {
    this.#dir = path.resolve(dir);
    mkdirSync(this.#dir, { recursive: true });
    for (const file of readdirSync(this.#dir)) {
      if (!/^\d+\.json$/.test(file)) continue;
      try {
        const state = JSON.parse(readFileSync(path.join(this.#dir, file), 'utf8'));
        this.#users.set(state.userId, { ...createUserState(state.userId), ...state });
      } catch (error) {
        console.error(`[store] Skipping unreadable ${file}:`, error.message);
      }
    }
  }

  get size() { return this.#users.size; }

  async get(userId) {
    const state = this.#users.get(userId);
    return state ? structuredClone(state) : null;
  }

  async getMany(userIds) { return Promise.all(userIds.map((id) => this.get(id))); }

  /** Synchronous between read and write, so it is atomic within this process. */
  async update(userId, fn) {
    const outcome = applyUpdate(userId, this.#users.get(userId) ?? null, fn);
    if (outcome.changed) {
      this.#users.set(userId, outcome.state);
      const file = path.join(this.#dir, `${userId}.json`);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(outcome.state));
      renameSync(tmp, file); // atomic: never a half-written file
    }
    return { ...outcome, state: structuredClone(outcome.state) };
  }

  async listUserIds() { return [...this.#users.keys()]; }

  async claimUpdate(updateId) {
    if (this.#seenUpdates.has(updateId)) return false;
    this.#seenUpdates.add(updateId);
    if (this.#seenUpdates.size > 1000) this.#seenUpdates.delete(this.#seenUpdates.values().next().value);
    return true;
  }
}

/** In-memory store for tests and local experiments. */
export class MemoryStore {
  #users = new Map();
  #seenUpdates = new Set();

  async get(userId) {
    const state = this.#users.get(userId);
    return state ? structuredClone(state) : null;
  }

  async getMany(userIds) { return Promise.all(userIds.map((id) => this.get(id))); }

  async update(userId, fn) {
    const outcome = applyUpdate(userId, this.#users.get(userId) ?? null, fn);
    if (outcome.changed) this.#users.set(userId, outcome.state);
    return { ...outcome, state: structuredClone(outcome.state) };
  }

  async listUserIds() { return [...this.#users.keys()]; }

  async claimUpdate(updateId) {
    if (this.#seenUpdates.has(updateId)) return false;
    this.#seenUpdates.add(updateId);
    return true;
  }
}

/** Backwards-compatible name. */
export { FileStore as UserStore };

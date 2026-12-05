// Durable daily allowance, reserved before any provider call.
//
// The count lives in a file written with write-then-rename, so a crash cannot
// leave a half-written counter. reserve() is the only way to spend; release()
// returns a reservation that never reached the provider.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AllowanceExhausted } from './analyze.mjs';

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

export function createFileAllowance({ path, limitPerDay, now = () => Date.now() }) {
  const read = () => {
    if (!existsSync(path)) return { day: dayKey(now()), used: 0, reserved: [] };
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return { day: dayKey(now()), used: 0, reserved: [] }; }
  };
  const write = (state) => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`);
    renameSync(tmp, path);
  };

  return {
    async reserve() {
      const state = read();
      const day = dayKey(now());
      if (state.day !== day) { state.day = day; state.used = 0; state.reserved = []; }
      if (state.used >= limitPerDay) {
        const resetAt = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
        throw new AllowanceExhausted(resetAt);
      }
      state.used += 1;
      const id = randomUUID();
      state.reserved.push(id);
      write(state);
      return { id, remaining: limitPerDay - state.used };
    },
    async release(id) {
      const state = read();
      if (!state.reserved.includes(id)) return;
      state.reserved = state.reserved.filter((r) => r !== id);
      state.used = Math.max(0, state.used - 1);
      write(state);
    },
    async status() {
      const state = read();
      const day = dayKey(now());
      const used = state.day === day ? state.used : 0;
      return { day, used, limit: limitPerDay, remaining: Math.max(0, limitPerDay - used) };
    },
  };
}

// TEST-ONLY file allowance. Production uses the Durable Object counter in
// worker.mjs, which is transactional and shared. This adapter exists so the
// handler can be tested offline; it fails closed on a corrupt ledger rather than
// starting from zero.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AllowanceExhausted } from './analyze.mjs';

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

export class LedgerCorrupt extends Error {}

export function createFileAllowance({ path, limitPerDay, maxTotal = Infinity, now = () => Date.now() }) {
  const read = () => {
    if (!existsSync(path)) return { day: dayKey(now()), used: 0, total: 0, reserved: [] };
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof parsed?.used !== 'number' || typeof parsed?.day !== 'string') throw new Error('shape');
      if (typeof parsed.total !== 'number') parsed.total = 0;
      return parsed;
    } catch {
      throw new LedgerCorrupt(`ledger at ${path} is unreadable; refusing to spend`);
    }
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
      if (state.total >= maxTotal) {
        throw new AllowanceExhausted(null);
      }
      if (state.used >= limitPerDay) {
        const resetAt = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
        throw new AllowanceExhausted(resetAt);
      }
      state.used += 1;
      state.total += 1;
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
      state.total = Math.max(0, state.total - 1);
      write(state);
    },
    async status() {
      const state = read();
      const day = dayKey(now());
      const used = state.day === day ? state.used : 0;
      return { day, used, limit: limitPerDay, remaining: Math.max(0, limitPerDay - used), total: state.total ?? 0, maxTotal };
    },
  };
}

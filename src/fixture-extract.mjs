// Fixture-backed extraction: no model key is used in this run.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export function extractByFixture(path) {
  const proposed = JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
  return { proposed, noticeHash: createHash('sha256').update(String(proposed.sourcePassage ?? '')).digest('hex') };
}

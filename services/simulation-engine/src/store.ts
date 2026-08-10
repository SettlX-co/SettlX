// Durable state for background simulations. A run can span real days, far
// outliving any single `tsx watch` process, so its progress is written to
// disk after every step and reloaded on boot — a restart mid-wait resumes
// exactly where it left off (or catches up immediately if the due time
// already passed while the process was down).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type SimStatus = 'pending' | 'running' | 'completed' | 'error';

export interface SimRecord {
  id: string;
  reference: string;
  scenario: string;
  delayProfile: string;
  status: SimStatus;
  /** Human-readable state label shown in the dashboard, e.g. "MILESTONE_2_INSPECTION". */
  state: string;
  stepIndex: number;
  /** Epoch ms — the scheduler will not run the next step before this. */
  nextRunAt: number;
  buyer: any;
  seller: any;
  /** Free-form data accumulated across steps: dealId, milestone seqs, controllerId, etc. */
  ctx: Record<string, any>;
  logs: string[];
  createdAt: number;
  updatedAt: number;
}

const DATA_DIR = join(__dirname, '..', 'data');
const DATA_FILE = join(DATA_DIR, 'simulations.json');

let cache: SimRecord[] = [];

function load(): SimRecord[] {
  if (!existsSync(DATA_FILE)) return [];
  try {
    return JSON.parse(readFileSync(DATA_FILE, 'utf8'));
  } catch {
    console.error(`[store] ${DATA_FILE} is corrupt — starting from an empty simulation history`);
    return [];
  }
}

function persist() {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(DATA_FILE, JSON.stringify(cache, null, 2));
}

export function initStore() {
  cache = load();
}

export function allSims(): SimRecord[] {
  return cache;
}

export function getSim(id: string): SimRecord | undefined {
  return cache.find(s => s.id === id);
}

export function createSim(rec: SimRecord) {
  cache.push(rec);
  persist();
}

export function updateSim(id: string, patch: Partial<SimRecord>) {
  const s = getSim(id);
  if (!s) return;
  Object.assign(s, patch, { updatedAt: Date.now() });
  persist();
}

export function appendLog(id: string, message: string) {
  const s = getSim(id);
  if (!s) return;
  console.log(`[${id}] ${message}`);
  s.logs.push(message);
  s.updatedAt = Date.now();
  persist();
}

/** Every sim whose next step is due, oldest first — what the scheduler tick processes. */
export function dueSims(now = Date.now()): SimRecord[] {
  return cache
    .filter(s => s.status === 'pending' && s.nextRunAt <= now)
    .sort((a, b) => a.nextRunAt - b.nextRunAt);
}

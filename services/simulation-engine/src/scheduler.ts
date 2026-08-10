import { randomUUID } from 'node:crypto';
import { DataFactory } from './DataFactory.js';
import { getSteps } from './scenarios.js';
import { delayMs } from './delayProfiles.js';
import type { ScenarioParams } from './scenarioMeta.js';
import { allSims, appendLog, createSim, dueSims, getSim, updateSim, type SimRecord } from './store.js';

const TICK_INTERVAL_MS = 15_000;
let ticking = false;

let apiUrlForKick: string;

export function startScheduler(apiUrl: string) {
  apiUrlForKick = apiUrl;
  setInterval(() => tick(apiUrl).catch(e => console.error('[scheduler] tick failed', e)), TICK_INTERVAL_MS);
  // Run one immediately on boot so anything that came due while the process
  // was down (or a step queued moments before a restart) resumes right away.
  tick(apiUrl).catch(e => console.error('[scheduler] initial tick failed', e));
}

/** Runs a tick right away rather than waiting for the next interval — used
 * right after launching a simulation so the dashboard sees its first step
 * (usually delay-free, e.g. deal creation) within a second or two instead of
 * up to TICK_INTERVAL_MS later. */
export function kickScheduler() {
  tick(apiUrlForKick).catch(e => console.error('[scheduler] kicked tick failed', e));
}

async function tick(apiUrl: string) {
  if (ticking) return; // a previous tick (e.g. a slow on-chain call) is still running
  ticking = true;
  try {
    for (const sim of dueSims()) {
      // Chain steps with no real wait between them (e.g. "create deal" then
      // "submit") within the same tick, so a zero-delay run doesn't stall on
      // TICK_INTERVAL_MS per step — only a step with a genuine delayBefore
      // should ever make the caller wait for the next tick.
      let current: SimRecord | undefined = sim;
      while (current && current.status === 'pending' && current.nextRunAt <= Date.now()) {
        await runOneStep(apiUrl, current);
        current = getSim(current.id);
      }
    }
  } finally {
    ticking = false;
  }
}

async function runOneStep(apiUrl: string, sim: SimRecord) {
  const steps = getSteps(sim.scenario);
  const step = steps[sim.stepIndex];
  updateSim(sim.id, { status: 'running', state: step.name });

  try {
    const patch = await step.run({
      apiUrl,
      ctx: sim.ctx,
      params: sim.ctx.__params as ScenarioParams,
      buyerCountry: sim.buyer.country,
      amount: sim.ctx.__amount,
      log: (msg: string) => appendLog(sim.id, `[SIM] ${msg}`),
    });

    const { __final, ...ctxPatch } = patch ?? {};
    const nextCtx = { ...sim.ctx, ...ctxPatch };
    const nextIndex = sim.stepIndex + 1;

    if (__final || nextIndex >= steps.length) {
      updateSim(sim.id, {
        ctx: nextCtx, stepIndex: nextIndex, status: 'completed',
        state: __final ?? 'COMPLETED', nextRunAt: 0,
      });
      return;
    }

    const wait = delayMs(sim.delayProfile, steps[nextIndex].delayBefore ?? 'operatorAction');
    updateSim(sim.id, {
      ctx: nextCtx, stepIndex: nextIndex, status: 'pending',
      state: steps[nextIndex].name, nextRunAt: Date.now() + (steps[nextIndex].delayBefore ? wait : 0),
    });
  } catch (e: any) {
    appendLog(sim.id, `[ERROR] Simulation failed: ${e.message}`);
    updateSim(sim.id, { status: 'error', state: 'ERROR' });
  }
}

export function launchSimulation(scenario: string, params: ScenarioParams, delayProfile: string): SimRecord {
  const buyerInfo = DataFactory.createClient(params.buyerCountry?.toUpperCase() || 'FR');
  const sellerInfo = DataFactory.createClient(params.sellerCountry?.toUpperCase() || 'US');
  const dealCtx = DataFactory.createDealContext(params.amount);

  const steps = getSteps(scenario); // throws on an unknown scenario before we persist anything
  const now = Date.now();
  const sim: SimRecord = {
    id: `sim-${now}-${randomUUID().slice(0, 8)}`,
    reference: dealCtx.reference,
    scenario,
    delayProfile,
    status: 'pending',
    state: steps[0].name,
    stepIndex: 0,
    nextRunAt: now,
    buyer: buyerInfo,
    seller: sellerInfo,
    ctx: { __params: params, __amount: dealCtx.amount },
    logs: [],
    createdAt: now,
    updatedAt: now,
  };
  createSim(sim);
  appendLog(sim.id, `[SIM] Starting scenario: ${scenario} (timing: ${delayProfile})`);
  appendLog(sim.id, `[SIM] Corridor: ${buyerInfo.country} -> ${sellerInfo.country}, ${dealCtx.amount} ${params.fundingCurrency ?? 'EURC'}${params.productType ? `, product: ${params.productType}` : ''}${params.incoterm ? `, incoterm: ${params.incoterm}` : ''}`);
  return sim;
}

export function listSimulations() {
  return allSims();
}

export function getSimulation(id: string) {
  return getSim(id);
}

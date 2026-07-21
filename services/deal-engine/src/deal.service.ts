import { transition, DealState, DealEvent, DealContext } from '@settlx/shared';

export interface DealRecord {
  id: string;
  state: DealState;
  context: DealContext;
}

// In-memory store for now — replaced by Postgres repository later.
const store = new Map<string, DealRecord>();

export class DealService {
  create(id: string, context: DealContext): DealRecord {
    const record: DealRecord = { id, state: 'DRAFT', context };
    store.set(id, record);
    return record;
  }

  get(id: string): DealRecord | undefined {
    return store.get(id);
  }

  // Apply an event: validate via the state machine, persist new state,
  // (later: write an audit event here).
  apply(id: string, event: DealEvent): DealRecord {
    const record = store.get(id);
    if (!record) throw new Error(`Deal ${id} not found`);
    const next = transition(record.state, event, record.context);
    record.state = next;
    store.set(id, record);
    return record;
  }

  // Test/helper to mutate context (in real life this comes from
  // compliance, settlement listeners, inspection gateway, etc.)
  updateContext(id: string, patch: Partial<DealContext>): DealRecord {
    const record = store.get(id);
    if (!record) throw new Error(`Deal ${id} not found`);
    record.context = { ...record.context, ...patch };
    store.set(id, record);
    return record;
  }
}

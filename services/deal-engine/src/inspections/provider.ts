import type { InspectionOrder, ProviderName } from './types';

/**
 * Who carries an order to the inspection companies. `manual`: nothing is
 * sent anywhere; the order waits in the SettlX operator console and the
 * operator posts it on outspection.com by hand. `outspection` (later): their
 * API. Either way what comes back (offers, status, the report) goes through
 * the order machine, so the buyer's and seller's screens do not change.
 */
export interface InspectionProvider {
  readonly name: ProviderName;
  submit(order: InspectionOrder): Promise<void>;
  cancel(order: InspectionOrder): Promise<void>;
}

export const manualProvider: InspectionProvider = {
  name: 'manual',
  // The operator queue is the submission: GET /v1/inspections/queue lists the order.
  async submit() {},
  // The operator withdraws the request on outspection.com by hand.
  async cancel() {},
};

/** The provider new orders get: manual until Outspection offers an API. */
export const DEFAULT_PROVIDER: ProviderName = 'manual';

export function providerFor(name: ProviderName): InspectionProvider {
  if (name === 'manual') return manualProvider;
  throw new Error(`the ${name} provider is not built yet: orders use the manual provider`);
}

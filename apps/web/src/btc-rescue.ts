/**
 * What an operator gives up on the Bitcoin rail by hand (BtcRescue.tsx): the
 * identifier each action takes, and the server's refusals in words. The rules
 * are the engine's (rails/bitcoin/operator.ts), which checks the chain itself.
 */
type T = (key: string, opts?: Record<string, unknown>) => string;

export const RESCUES = ['sweep', 'unsigned', 'conflicted'] as const;
export type Rescue = (typeof RESCUES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYOUT_REF = /^0x[0-9a-fA-F]{64}$/;

/** A sweep is named by its id, a payment by its payout's reference: a slip is caught before the passkey is asked. */
export function rescueIdOk(action: Rescue, id: string): boolean {
  return (action === 'sweep' ? UUID : PAYOUT_REF).test(id);
}

/** Why nothing was given up. NOT_ABANDONED and WRONG_WITHDRAWAL_STATUS carry the server's own finding. */
export function rescueRefusal(e: unknown, t: T): string {
  const err = e as { body?: { code?: string; error?: string }; message?: string } | null;
  const detail = err?.body?.error ?? err?.message ?? String(e);
  switch (err?.body?.code) {
    case 'BITCOIN_PASS_RUNNING': return t('btc.rescue.refusal.BITCOIN_PASS_RUNNING');
    case 'NOT_ABANDONED': return t('btc.rescue.refusal.NOT_ABANDONED', { detail });
    case 'WRONG_WITHDRAWAL_STATUS': return t('btc.rescue.refusal.WRONG_WITHDRAWAL_STATUS', { detail });
    default: return detail;
  }
}

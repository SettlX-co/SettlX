/**
 * What an operator gives up on the Bitcoin rail by hand (BtcOperator.tsx), and
 * the server's refusals in words. The server proves on the chain that a
 * transaction is dead, or changes nothing (rails/bitcoin/operator.ts).
 */
type T = (key: string, opts?: Record<string, unknown>) => string;

export const RESCUES = ['sweep', 'unsigned', 'conflicted'] as const;
export type Rescue = (typeof RESCUES)[number];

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

/**
 * BTC_AMOUNT_TOO_SMALL in the reader's language (mode-refusal.ts calls this):
 * an amount a deal in BTC could owe someone under what Bitcoin can carry now.
 * The server sends its figures as fields beside its sentence
 * (rails/bitcoin/minimum.ts); without them the sentence is shown as it came.
 */
type T = (key: string, opts?: Record<string, unknown>) => string;

/** What is too small; FUND is what is left of the guaranty fund at the end. */
const PAYMENTS = ['FUND', 'PRICE', 'TRANCHE', 'REFUND', 'DEPOSIT'];

export function btcTooSmall(body: Record<string, unknown> | undefined, t: T): string {
  const { payment, given, minimum, minerFee, enoughPrice } = body ?? {};
  const known = PAYMENTS.includes(String(payment)) && [given, minimum, minerFee, ...(payment === 'FUND' ? [enoughPrice] : [])].every((x) => typeof x === 'string');
  if (!known) return t('btc.refusal.tooSmall.OTHER', { detail: String(body?.error ?? '') });
  return payment === 'FUND'
    ? t('btc.refusal.tooSmall.FUND', { left: given, least: minimum, miner: minerFee, price: enoughPrice })
    : t(`btc.refusal.tooSmall.${payment}`, { amount: given, least: minimum, miner: minerFee });
}

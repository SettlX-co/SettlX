/**
 * The server's refusals of a deal in BTC, in the reader's language
 * (mode-refusal.ts calls this for the codes below).
 *
 * BTC_AMOUNT_TOO_SMALL is the one whose figures matter: how much it is, the
 * least Bitcoin can carry now, and the miner fee in it. The server gives them
 * only inside its sentence (rails/bitcoin/minimum.ts), so they are read out of
 * it; a sentence that is not known is shown as it came, behind ours. The test
 * web-btc-refusal.test.ts reads the server's own sentences.
 */
type T = (key: string, opts?: Record<string, unknown>) => string;

/** What the server calls the payment that is too small, and ours for it. */
const PAYMENT: Array<[string, 'PRICE' | 'TRANCHE' | 'REFUND' | 'DEPOSIT']> = [
  ['the price of this deal', 'PRICE'],
  ['the smallest payment of this deal', 'TRANCHE'],
  ['the smallest refund of this deal', 'REFUND'],
  ['what the buyer would have paid into this deal', 'DEPOSIT'],
];

export function btcTooSmall(sentence: string, t: T): string {
  const figure = (pattern: RegExp) => pattern.exec(sentence)?.[1];
  const least = figure(/takes at least (\d+(?:\.\d+)?) BTC/);
  const miner = figure(/(\d+(?:\.\d+)?) BTC of miner fee/);
  if (least && miner) {
    const left = figure(/the (\d+(?:\.\d+)?) BTC left goes back/);
    const price = figure(/A price of (\d+(?:\.\d+)?) BTC/);
    if (left && price) return t('btc.refusal.tooSmall.FUND', { left, least, miner, price });
    const kind = PAYMENT.find(([words]) => sentence.startsWith(words))?.[1];
    const amount = figure(/ is (\d+(?:\.\d+)?) BTC, and a payment/);
    if (kind && amount) return t(`btc.refusal.tooSmall.${kind}`, { amount, least, miner });
  }
  return t('btc.refusal.tooSmall.OTHER', { detail: sentence });
}

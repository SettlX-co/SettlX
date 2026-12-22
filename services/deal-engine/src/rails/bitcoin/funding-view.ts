import { BITCOIN_CREDIT_WINDOW_DAYS } from './deposits';
import { bip21, btcDecimal, btcDepositSats, btcDepositSplit } from './fees';
import { comesTooLate, type SeenPayment } from './deposit-progress';

/**
 * What the buyer of a BTC deal is to do now, and what its open deposits still
 * bring: worked out from the deposits and the payments the deposit pass has
 * recorded, all of them together. At any moment it is one of: open an address,
 * send exactly this to this address, wait (a payment is on its way and nothing
 * more is to be sent), or stop paying an address that lapsed and get another.
 *
 * THE DEADLINE. The pass credits a payment first SEEN within
 * BITCOIN_CREDIT_WINDOW_DAYS of its deposit's opening (deposits.ts); one seen
 * later is EXPIRED_INTENT, for an operator. A payment sent in the last hours
 * could be seen too late (an explorer down, a wallet that broadcasts late), so
 * an address stops being shown, and its deposit stops being counted on,
 * PAY_MARGIN_MS before. What is seen in between is credited all the same, and
 * counted as on its way from its first sighting.
 *
 * Read only: no credit is decided here. Each payment is credited once whatever
 * address it went to (its reference is its transaction's output).
 */
export const PAY_MARGIN_MS = 86_400_000;
/** The least a common wallet agrees to send (the network's own floor is a few hundred). */
export const LEAST_SENDABLE_SATS = 1_000n;

export interface BtcDepositFacts {
  id: string; network: string; address: string; openedAt: Date;
  /** The intent was closed by hand. */
  closed: boolean;
  /** What it was opened to land, in mBTC units. */
  net: bigint;
  payments: SeenPayment[];
}

export function bitcoinDeadlines(openedAt: Date): { payBy: Date; creditUntil: Date } {
  const until = openedAt.getTime() + BITCOIN_CREDIT_WINDOW_DAYS * 86_400_000;
  return { payBy: new Date(until - PAY_MARGIN_MS), creditUntil: new Date(until) };
}

const payable = (d: BtcDepositFacts, now: Date) => !d.closed && now.getTime() < bitcoinDeadlines(d.openedAt).payBy.getTime();
const late = (d: BtcDepositFacts, p: SeenPayment) => p.state === 'EXPIRED_INTENT' || comesTooLate(p, d);
/** Seen, not credited yet, and going to be. */
const inFlight = (d: BtcDepositFacts) => d.payments.filter((p) => ['PENDING', 'HELD', 'MINTING'].includes(p.state) && !late(d, p));
const netOf = (ps: SeenPayment[]) => ps.reduce((s, p) => s + btcDepositSplit(p.sats).net, 0n);
const credited = (d: BtcDepositFacts) => netOf(d.payments.filter((p) => p.state === 'CREDITED' || p.state === 'REORGED_AFTER_CREDIT'));
const over0 = (v: bigint) => (v > 0n ? v : 0n);

/** What the deposits still bring, in mBTC units: what a live one asked and has not had, or what was seen if that is more; of a lapsed one, only what was seen in time. */
export function bitcoinOnItsWay(deposits: BtcDepositFacts[], now: Date): bigint {
  return deposits.reduce((s, d) => {
    const flying = netOf(inFlight(d));
    const asked = payable(d, now) ? over0(d.net - credited(d)) : 0n;
    return s + (flying > asked ? flying : asked);
  }, 0n);
}

/** Payments that came and are not credited, in BTC: after their address lapsed (an operator decides), or too small to be. */
export interface BitcoinUncredited {
  late: Array<{ txid: string; amount: string }>;
  tooSmall: Array<{ txid: string; amount: string }>;
}

/** Every one of them on a deal's deposits, credited ones included: the buyer is told whatever became of the deal since. */
export function bitcoinUncredited(deposits: BtcDepositFacts[]): BitcoinUncredited {
  const named = (keep: (d: BtcDepositFacts, p: SeenPayment) => boolean) =>
    deposits.flatMap((d) => d.payments.filter((p) => keep(d, p)).map((p) => ({ txid: p.txid, amount: btcDecimal(p.sats) })));
  return { late: named(late), tooSmall: named((_d, p) => p.state === 'DUST') };
}

export interface BitcoinFunding extends BitcoinUncredited {
  step: 'funded' | 'open' | 'pay' | 'wait' | 'new_address';
  /** `pay` only: the address to pay, exactly what to send now, the link that says both, and until when. `rest`: a part has come already. */
  pay: {
    depositId: string; address: string; sats: string; amount: string; paymentRequest: string; rest: boolean; payBy: string; creditUntil: string;
  } | null;
  /** The deposit whose payment is on its way, to be followed; null when none is. */
  following: string | null;
  /** What was seen and is not credited yet, in BTC. */
  onItsWay: string;
}

/**
 * The funding as `party` may see it: what came too late or too small is the buyer's own money, still to be settled with them,
 * so the seller is not told of it (GET /payouts says it to the buyer and the operators only, too).
 */
export function fundingSeenBy(party: string | null, f: BitcoinFunding): BitcoinFunding {
  return party === 'SELLER' ? { ...f, late: [], tooSmall: [] } : f;
}

/** `deposits` newest first; `shortfall` what the deal address still lacks, in mBTC units. */
export function bitcoinFunding(i: { deposits: BtcDepositFacts[]; shortfall: bigint; now: Date }): BitcoinFunding {
  const flying = i.deposits.flatMap(inFlight);
  const view = {
    pay: null, following: i.deposits.find((d) => inFlight(d).length)?.id ?? null,
    onItsWay: btcDecimal(flying.reduce((s, p) => s + p.sats, 0n)),
    ...bitcoinUncredited(i.deposits),
  };
  if (i.shortfall <= 0n) return { ...view, step: 'funded' };
  const missing = i.shortfall - netOf(flying);
  if (missing <= 0n) return { ...view, step: 'wait' };
  const live = i.deposits.filter((d) => payable(d, i.now));
  for (const d of live) {
    // A deposit opened for a part asks for no more than its part.
    const left = d.net - credited(d) - netOf(inFlight(d));
    const net = left < missing ? left : missing;
    if (net <= 0n) continue;
    const asked = btcDepositSats(net);
    const sats = asked < LEAST_SENDABLE_SATS ? LEAST_SENDABLE_SATS : asked;
    const { payBy, creditUntil } = bitcoinDeadlines(d.openedAt);
    return {
      ...view, step: 'pay',
      pay: {
        depositId: d.id, address: d.address, sats: sats.toString(), amount: btcDecimal(sats), paymentRequest: bip21(d.network, d.address, sats),
        rest: net < d.net, payBy: payBy.toISOString(), creditUntil: creditUntil.toISOString(),
      },
    };
  }
  return { ...view, step: !live.length && i.deposits.length ? 'new_address' : 'open' };
}

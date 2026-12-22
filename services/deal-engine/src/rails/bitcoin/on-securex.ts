import { backedByOrigins } from '../availability';

/** The mBTC minted on SecureX and where it is, for the operators' map (server.ts /v1/rails/map); every figure in mirror units. */
export interface BtcOnSecurex {
  token: string; minted: bigint; backed: bigint; earlierOrigins: bigint; inHot: bigint; inEscrow: bigint; publicInFlight: bigint;
}

export interface BtcOnSecurexReads {
  token: string;
  supply(token: string): Promise<bigint>;
  /** Every origin anything was minted under in this token, from the Issuer's own events. */
  origins(token: string): Promise<string[]>;
  /** The origins of the Bitcoin rails that run here. */
  known(): string[];
  backing(token: string, origin: string): Promise<bigint>;
  inHot(token: string): Promise<bigint>;
  inEscrow(token: string): Promise<bigint>;
  publicInFlight(): Promise<bigint>;
}

/** The figures, or 'unread' when one of them cannot be read: the map then says so and shows the USD ones as they are. */
export async function btcOnSecurex(d: BtcOnSecurexReads, alert: (msg: string, detail: unknown) => void): Promise<BtcOnSecurex | 'unread'> {
  try {
    const b = await backedByOrigins(new Set(await d.origins(d.token)), d.known(), (o) => d.backing(d.token, o));
    return {
      token: d.token, minted: await d.supply(d.token), ...b,
      inHot: await d.inHot(d.token), inEscrow: await d.inEscrow(d.token), publicInFlight: await d.publicInFlight(),
    };
  } catch (e) {
    alert('the mBTC mirror could not be read for the operators\' map: its figures are left out', { token: d.token, error: String(e) });
    return 'unread';
  }
}

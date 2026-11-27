import type { EvmNetwork, TokenUnits } from '@settlx/shared';

/**
 * What a rail is to the rest of the engine: one interface that owns what used
 * to be "Stellar, or else an EVM chain". A rail kind is an adapter
 * (stellar-adapter.ts, evm-adapter.ts, and Bitcoin's after them), registered
 * here; server.ts and the rail facades (rail-of.ts) ask the adapter of a
 * network instead of branching on its kind.
 *
 * Sites that still branch on the kind: modes.ts and public-payouts.ts (pure
 * `chain.startsWith('stellar-')` format checks with their own validators),
 * and the per-kind tick wiring in runtime.ts (stellarTick, evmTick,
 * publicReceives). `railOf` (rail-of.ts) builds the typed `RailRef` of the two
 * kinds that have one, for the code that needs the rail's own objects.
 *
 * What the app is told about a rail besides its contracts: see `RailDescription`.
 */

export type RailKind = 'stellar' | 'evm' | 'bitcoin';

/** The networks of the kinds that exist today; a registered rail of a kind added later is any other string. */
export type KnownNetwork = 'stellar-testnet' | EvmNetwork;
/** A rail's network: the known ones, or any string a registered adapter answers to (the registry decides at runtime). */
export type Network = KnownNetwork | (string & {});

export interface RailDescription {
  network: string;
  kind: RailKind;
  label: string;
  testnet: boolean;
  /** `{tx}` is replaced by a transaction hash. */
  explorerTx: string;
  chainId?: number;
  /** The token's decimals, where known. */
  decimals?: number;
}

/** What the app shows about one rail: its description and its contracts (the asset, the escrow, the devnet flag). */
export interface RailView extends RailDescription {
  asset: { code: string; issuer?: string; token?: string };
  /** Whether the app may make test payments on this rail. */
  devnet: boolean;
  escrow?: string;
  testToken?: boolean;
}

/** What a withdrawal is paid under: the reference the burn carries, and the payout contract's nonce where the rail has one. */
export interface Redemption { redemptionRef: string; payoutNonce: string | null }

/** What `findPayment` needs of a withdrawal row. */
export interface PaymentQuery { destination: string; gross: bigint; redemptionRef: string; payoutNonce: string | null }

export interface RailAdapter {
  readonly kind: RailKind;
  readonly network: string;
  label(): string;
  testnet(): boolean;
  explorerTx(): string;
  /** Average block time, for ETAs. Needs no configuration, so a row on a rail no longer configured still reads. */
  blockSeconds(): number;
  /** The asset's code as the app shows it. */
  assetCode(): string;
  /** The Issuer's bucket for the rail's chain. Throws, naming the rail, when this deployment has none configured. */
  originId(): string;
  /** How mirror amounts map to the rail's token. */
  units(): Promise<TokenUnits>;
  /** What the rail's hot wallet can pay now, in mirror units. */
  hotBalance(decimals: number): Promise<bigint>;
  /** The most one payment may take, in mirror units; null where there is no cap. */
  maxPerWithdrawal(): Promise<bigint | null>;
  /** Why `dest` is not an address on this rail, or null when it is. */
  validateDestination(dest: string): string | null;
  /** Whether a payout's error will never clear by retrying (rails/withdrawals.ts). */
  permanentPayoutError(msg: string): boolean;

  // The rest is the per-kind work the engine's branches used to do inline.
  /** What the app is told about the rail besides its contracts. */
  describe(decimals?: number): RailDescription;
  /** The description plus the rail's contracts; `devnet` says whether the deployment runs on the devnet chain. */
  view(devnet: boolean): Promise<RailView>;
  /** A new deposit address on the rail, and its origin: a funded Stellar account, or a reference for the deposit contract. */
  openDeposit(depositId: string): Promise<{ account: string; origin: string }>;
  /** DEVNET: make a deposit of `amount` mirror base units into `accountRef` with the rail's own test money; the transaction. */
  devnetDeposit(accountRef: string, amount: bigint): Promise<string>;
  /** The redemption a requested withdrawal will be paid under, or the refusal (a destination that cannot receive). */
  prepareWithdrawal(destination: string, amount: bigint): Promise<Redemption | string>;
  /** The redemption of a public payout, deterministic in the collecting transfer (`seed`, and its 64-bit `nonce`). */
  publicRedemption(destination: string, gross: bigint, seed: string, nonce: bigint): Promise<Redemption>;
  /** The transaction that already paid this withdrawal, or null: asked before one stuck is returned to the account. */
  findPayment(w: PaymentQuery): Promise<string | null>;
}

interface Entry { adapter: RailAdapter; configured: () => boolean }
const registry = new Map<string, Entry>();

/**
 * Register a rail. `configured` says whether this deployment runs it: a rail
 * that is known but not configured still answers `knownRail` (its label, its
 * block time), and is left out of `railFor` and `availableRailAdapters`.
 */
export function registerRail(adapter: RailAdapter, configured: () => boolean = () => true): void {
  registry.set(adapter.network, { adapter, configured });
}

/** The adapter of `network` whether or not this deployment runs it; undefined when no kind answers to it. */
export function knownRail(network: string): RailAdapter | undefined {
  return registry.get(network)?.adapter;
}

/** The adapter of a rail this deployment runs, or null. */
export function configuredRail(network: string): RailAdapter | null {
  const e = registry.get(network);
  return e?.configured() ? e.adapter : null;
}

/** The adapter of `network`; throws, naming it, when this deployment has no such rail. */
export function railFor(network: string): RailAdapter {
  const a = configuredRail(network);
  if (!a) throw new Error(`this deployment has no ${network} rail`);
  return a;
}

/** Every rail this deployment runs, in registration order: the EVM chains in registry order, then the rest. */
export function availableRailAdapters(): RailAdapter[] {
  return [...registry.values()].filter((e) => e.configured()).map((e) => e.adapter);
}

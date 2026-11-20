import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ethers } from 'ethers';
import { authorizeEntry, Keypair, xdr } from '@stellar/stellar-sdk';
import { verifyRequest, CosignerAuthError } from '@settlx/shared';
import { decide, type Limits, type Reason } from './policy';
import { evmTransferTypedData, evmTransferId, type BaseFacts, type Settlement } from './evm';
import { parseProposeEntry, BadEntry } from './stellar';
import type { AuditLog, AuditRecord } from './audit';
import { RPC_TIMEOUT_MS, timed, TimedOut } from './timeout';

export type { BaseFacts, Settlement };

/** What signs, and checks the facts of, transfers on one EVM chain. */
export interface EvmSigner {
  chainId: bigint;
  wallet: ethers.Wallet | ethers.HDNodeWallet;
  facts: (vault: string, to: string) => Promise<BaseFacts>;
  /** `spent` once `vault` marks transfer `id` spent (executed or cancelled), else `open`. */
  settled: (vault: string, id: string) => Promise<Settlement>;
}

export interface Deps {
  hmacKey: Buffer;
  audit: AuditLog;
  /** Per network: 'ethereum-sepolia', 'base-sepolia', ..., 'stellar-testnet'. */
  limits: Record<string, Limits>;
  /** Ethereum Sepolia's signer (EVM_NETWORK), as before there were other chains. */
  evm: EvmSigner | null;
  /** Every EVM chain's signer, by network; a network listed here wins over `evm`. */
  evmChains?: Record<string, EvmSigner>;
  stellar: {
    keypair: Keypair;
    passphrase: string;
    facts: (vault: string, to: string) => Promise<BaseFacts>;
    /** The vault's own transfer_id for (to, amount, salt), hex: the key the monitor matches on-chain proposals against. */
    transferId: (vault: string, to: string, amount: bigint, saltHex: string) => Promise<string>;
    /** `spent` (final for the id), `expired` (this authorisation ran out unproposed: final for this record only) or `open`. */
    settled: (vault: string, id: string, validUntil: number | undefined) => Promise<Settlement>;
    latestLedger: () => Promise<number>;
  } | null;
  now: () => number;
  /** Limit on each chain read made while a network's queue is held (default RPC_TIMEOUT_MS). */
  rpcTimeoutMs?: number;
}

export const EVM_NETWORK = 'ethereum-sepolia';
export const STELLAR_NETWORK = 'stellar-testnet';
const EVM_PATH = '/v1/sepolia/transfer-signature';
/** Any EVM chain this co-signer signs on, by its network id. EVM_PATH is Sepolia's alias, kept from before there were others. */
const EVM_NETWORK_PATH = /^\/v1\/evm\/([a-z0-9]+(?:-[a-z0-9]+)+)\/transfer-signature$/;
const STELLAR_PATH = '/v1/stellar/authorize';
const REASONS: readonly Reason[] = ['REFILL', 'ROTATION', 'SPREAD'];
const DAY = 24 * 3600 * 1000;
const MAX_BODY = 64 * 1024;
/**
 * How far ahead a Stellar authorisation may run (~10 min of ledgers). The
 * deal-engine asks for 60; the slack covers its RPC being ahead of ours.
 * An unused authorisation keeps counting against the hot ceiling until then.
 */
export const MAX_VALID_LEDGERS = 120;

class Refusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const bad = (why: string) => new Refusal(400, why);

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Refusal(413, 'too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Runs one task at a time per key: the check-and-record of each network is atomic. */
function serialiser() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(task, task);
    tails.set(key, run.catch(() => undefined));
    return run;
  };
}

const str = (v: unknown, re: RegExp, what: string): string => {
  if (typeof v !== 'string' || !re.test(v)) throw bad(`bad ${what}`);
  return v;
};
const reasonOf = (v: unknown): Reason => {
  if (!REASONS.includes(v as Reason)) throw bad('bad reason');
  return v as Reason;
};
const MAX_UINT256 = (1n << 256n) - 1n;

export function startServer(d: Deps, port: number, host: string): Promise<Server> {
  const seen = new Set<string>(); // one replay set for the one HMAC key
  const serialised = serialiser();
  const limitMs = d.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  /** A chain read inside the queue: a hung RPC refuses the request instead of holding the queue. */
  const read = <T>(p: Promise<T>, what: string) => timed(p, limitMs, what);
  /** The signer of `network`, if this co-signer signs there. */
  const signerFor = (network: string): EvmSigner | null =>
    d.evmChains?.[network] ?? (network === EVM_NETWORK ? d.evm : null) ?? null;
  /**
   * The check-and-record for one network, one request at a time. Refused
   * outright once the audit log is poisoned: a signature must never exist
   * that the log could not record.
   */
  const serial = <T>(network: string, task: () => Promise<T>) => serialised(network, async () => {
    if (d.audit.isPoisoned()) throw new Refusal(503, 'audit log unavailable; restart required');
    return task();
  });

  // What is final is never asked again: its record is settled in the audit
  // log. A spent id is final for every record of it, later ones included (that
  // id can never run again); an expired authorisation is final only for its
  // own record (line hash): the same id may be signed again later.
  const spentIds = new Set<string>();

  /**
   * Refills this co-signer signed on `network` that are not settled on chain.
   * Read BEFORE the facts that carry the hot wallet's balance: the two reads
   * are not one snapshot, and anyone may call `execute`, so the deal-engine
   * host can time a refill to land between them. Read in this order, such a
   * refill is still pending in the first read and already in the balance in
   * the second -- counted twice, and the next refill is refused. In the other
   * order it would be in neither, and the hot wallet could end up holding
   * the ceiling plus every refill executed in the gap.
   */
  async function pendingRefills(network: string, settled: (r: AuditRecord) => Promise<Settlement>): Promise<bigint> {
    const open = d.audit.openRefills(network);
    const states = await Promise.all(open.map((r) => (spentIds.has(`${network}|${r.id}`)
      ? Promise.resolve<Settlement>('spent') : read(settled(r), 'settlement read'))));
    let sum = 0n;
    open.forEach((r, i) => {
      if (states[i] === 'spent') spentIds.add(`${network}|${r.id}`);
      if (states[i] === 'open') sum += BigInt(r.amount);
      else d.audit.settle(r.hash);
    });
    return sum;
  }

  const transferIdOf = (r: AuditRecord) => r.id.slice(r.id.lastIndexOf(':') + 1);

  async function evmSign(network: string, body: Record<string, unknown>): Promise<object> {
    const e = signerFor(network)!;
    const reason = reasonOf(body.reason);
    const amountText = str(body.amount, /^[0-9]{1,78}$/, 'amount');
    const amount = BigInt(amountText);
    if (amount > MAX_UINT256) throw bad('bad amount');
    let vault: string; let to: string;
    try {
      vault = ethers.getAddress(str(body.vault, /^0x[0-9a-fA-F]{40}$/, 'vault'));
      to = ethers.getAddress(str(body.to, /^0x[0-9a-fA-F]{40}$/, 'to'));
    } catch (err) { throw err instanceof Refusal ? err : bad('bad address checksum'); }
    const salt = str(body.salt, /^0x[0-9a-fA-F]{64}$/, 'salt').toLowerCase();
    const limits = d.limits[network];
    if (!limits) throw new Refusal(503, 'no limits configured');

    return serial(network, async () => {
      const id = `${vault.toLowerCase()}:${evmTransferId(to, amount, salt)}`;
      const base = { at: d.now(), network, kind: 'evm' as const, reason, vault, to, amount: amount.toString(), id };
      // Pending refills BEFORE the hot balance (see pendingRefills).
      const pending = await pendingRefills(network, (r) => e.settled(r.vault, transferIdOf(r)));
      const facts = await read(e.facts(vault, to), 'facts read');
      const decision = decide({ network, vault, to, amount, reason }, { ...facts, pendingRefills: pending },
        limits, d.audit.signedSince(network, d.now() - DAY));
      if (!decision.ok) {
        d.audit.refuse({ ...base, decision: `refused: ${decision.reason}` });
        throw new Refusal(403, decision.reason!);
      }
      // Exactly the values the policy approved, and only ever the Transfer type.
      const t = evmTransferTypedData(e.chainId, vault, to, amount, salt);
      const signature = await e.wallet.signTypedData(t.domain, t.types, t.value);
      d.audit.append({ ...base, decision: 'signed' });
      return { signature, address: e.wallet.address };
    });
  }

  async function stellarAuthorize(body: Record<string, unknown>): Promise<object> {
    const s = d.stellar!;
    const network = STELLAR_NETWORK;
    const reason = reasonOf(body.reason);
    const entryXdr = str(body.entry, /^[A-Za-z0-9+/]+={0,2}$/, 'entry');
    const validUntil = body.validUntilLedger;
    if (typeof validUntil !== 'number' || !Number.isSafeInteger(validUntil) || validUntil <= 0) throw bad('bad validUntilLedger');
    let p: ReturnType<typeof parseProposeEntry>;
    try { p = parseProposeEntry(entryXdr); } catch { throw bad('bad entry'); }
    const limits = d.limits[network];
    if (!limits) throw new Refusal(503, 'no limits configured');
    const me = s.keypair.publicKey();

    return serial(network, async () => {
      const base = { at: d.now(), network, kind: 'stellar' as const, reason, vault: p.vault, to: p.to, amount: p.amount.toString(), id: `${p.vault}:${p.salt}` };
      const refuse = (why: string): never => {
        d.audit.refuse({ ...base, decision: `refused: ${why}` });
        throw new Refusal(403, why);
      };
      const shape = p.fn !== 'propose' ? 'only propose is co-signed'
        : p.nested !== 0 ? 'nested calls are not co-signed'
        : p.credential !== me || p.b !== me ? 'this key is not the second signer' : null;
      if (shape) refuse(shape);
      const latest = await read(s.latestLedger(), 'latest ledger read');
      if (validUntil <= latest || validUntil > latest + MAX_VALID_LEDGERS) refuse('validUntilLedger outside the allowed window');

      base.id = `${p.vault}:${await read(s.transferId(p.vault, p.to, p.amount, p.salt), 'transfer id read')}`;
      // Pending refills BEFORE the hot balance (see pendingRefills).
      const pending = await pendingRefills(network, (r) => s.settled(r.vault, transferIdOf(r), r.validUntil));
      const facts = await read(s.facts(p.vault, p.to), 'facts read');
      const decision = decide({ network, vault: p.vault, to: p.to, amount: p.amount, reason }, { ...facts, pendingRefills: pending },
        limits, d.audit.signedSince(network, d.now() - DAY));
      if (!decision.ok) refuse(decision.reason!);
      // Sign the very entry that was parsed above: same invocation, same arguments.
      const signed = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64'), s.keypair, validUntil, s.passphrase);
      d.audit.append({ ...base, validUntil, decision: 'signed' });
      return { entry: signed.toXDR('base64') };
    });
  }

  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reply = (code: number, body: object) => {
      if (res.headersSent) return;
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const target = req.url ?? '/';
      const path = target.split('?')[0];
      if (req.method === 'GET' && path === '/v1/keys') {
        // One key signs on every EVM chain (config.ts refuses a chain with another): the first chain's address is the EVM address.
        const evmSigner = d.evm ?? Object.values(d.evmChains ?? {})[0] ?? null;
        return reply(200, { evm: evmSigner?.wallet.address ?? null, stellar: d.stellar?.keypair.publicKey() ?? null });
      }
      const evmNetwork = path === EVM_PATH ? EVM_NETWORK : EVM_NETWORK_PATH.exec(path)?.[1];
      const handler = req.method !== 'POST' ? null
        : evmNetwork && signerFor(evmNetwork) ? (b: Record<string, unknown>) => evmSign(evmNetwork, b)
        : path === STELLAR_PATH && d.stellar ? stellarAuthorize
        : null;
      if (!handler) return reply(404, { error: 'not found' });

      const bytes = await readBody(req);
      let raw: string;
      // Exact bytes: invalid UTF-8 is refused rather than "repaired", and a BOM is kept (and then fails JSON.parse).
      try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw bad('body is not UTF-8'); }
      try {
        verifyRequest(d.hmacKey, 'POST', target, raw, req.headers, seen, d.now());
      } catch (e) {
        if (e instanceof CosignerAuthError) return reply(401, { error: 'unauthorised' });
        throw e;
      }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { throw bad('body is not JSON'); }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw bad('body is not an object');
      return reply(200, await handler(body as Record<string, unknown>));
    } catch (e) {
      if (e instanceof Refusal) return reply(e.status, { error: e.message });
      if (e instanceof BadEntry) return reply(400, { error: 'bad entry' });
      if (e instanceof TimedOut) {
        console.error('cosigner chain read timed out:', e.message);
        return reply(503, { error: 'chain read timed out' });
      }
      console.error('cosigner request failed:', e instanceof Error ? e.message : 'unknown error');
      return reply(500, { error: 'internal' });
    }
  });
  return new Promise((ok, fail) => {
    srv.once('error', fail);
    srv.listen(port, host, () => { srv.off('error', fail); ok(srv); });
  });
}

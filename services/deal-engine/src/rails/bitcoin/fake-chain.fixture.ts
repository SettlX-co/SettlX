import { createHash } from 'node:crypto';
import { bitcoinNetwork } from '@settlx/shared';
import type { Tx, Utxo } from './esplora';
import type { BitcoinChain } from './deposits';

/**
 * A Bitcoin chain in memory for the rail's tests: blocks by height, a mempool,
 * transactions with outputs to scripts, reorganisations and dropped
 * transactions, answering the Esplora calls the rail makes. A fixture (not built,
 * not run as a test).
 */

export interface FakeOut { script: string; value: number; address?: string }
export interface FakeTx { txid: string; outs: FakeOut[]; ins?: { txid: string; vout: number }[] }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const txidOf = (label: string) => sha(`tx:${label}`);

export class FakeChain {
  readonly hashes: string[];
  private readonly at = new Map<string, number>();
  private readonly mempool = new Set<string>();
  private readonly txs = new Map<string, FakeTx>();
  private salt = 0;
  /** Scripts of the addresses the rail asks about, so addressTxs can answer. */
  readonly scriptOf = new Map<string, string>();
  readonly broadcasts: string[] = [];
  feeRates: Record<string, number> = { '1': 20, '6': 5, '144': 1 };
  /** Set to make the next calls of a kind fail as a backend outage would. */
  down = { tx: false, addressTxs: false };
  /** Addresses whose history always fails to read (a backend refusing them, or past the client's page cap). */
  readonly unreadable = new Set<string>();
  /** addressTxs calls by address. */
  readonly attempts = new Map<string, number>();
  /** A lagging backend: answers null for every tx() while set. */
  forgetful = false;
  /** Raw transactions broadcast, by txid, and what broadcasting one says when it is rejected. */
  reject: string | null = null;
  onBroadcast?: (hex: string) => string;

  constructor(network = 'bitcoin-testnet', genesis = bitcoinNetwork(network)!.genesisHash) {
    this.hashes = [genesis];
  }

  get height(): number { return this.hashes.length - 1; }

  send(tx: FakeTx): FakeTx { this.txs.set(tx.txid, tx); this.mempool.add(tx.txid); return tx; }

  /** Mine `n` blocks; the first takes the whole mempool, or only `only` when given. */
  mine(n = 1, only?: string[]): void {
    for (let i = 0; i < n; i++) {
      const h = this.hashes.length;
      this.hashes.push(sha(`block:${h}:${this.salt}`));
      const take = i === 0 ? (only ?? [...this.mempool]) : [];
      for (const id of take) { if (this.mempool.delete(id)) this.at.set(id, h); }
    }
  }

  /** Undo the last `depth` blocks: their transactions go back to the mempool, or are dropped when named in `drop`. */
  reorg(depth: number, drop: string[] = []): void {
    this.salt += 1;
    const from = this.hashes.length - depth;
    this.hashes.length = from;
    for (const [id, h] of [...this.at]) {
      if (h >= from) { this.at.delete(id); this.mempool.add(id); }
    }
    for (const id of drop) this.drop(id);
  }

  /** Forget a transaction entirely (evicted, or replaced by RBF). */
  drop(txid: string): void { this.mempool.delete(txid); this.at.delete(txid); this.txs.delete(txid); }

  confirmations(txid: string): number { const h = this.at.get(txid); return h === undefined ? 0 : this.height - h + 1; }

  private status(txid: string): Tx['status'] {
    const h = this.at.get(txid);
    return h === undefined ? { confirmed: false } : { confirmed: true, block_height: h, block_hash: this.hashes[h], block_time: 1_700_000_000 + h };
  }

  private esploraTx(t: FakeTx): Tx {
    return {
      txid: t.txid, version: 2, locktime: 0, size: 200, weight: 600, fee: 500,
      vin: (t.ins ?? [{ txid: sha(`in:${t.txid}`), vout: 0 }]).map((i) => ({ ...i, prevout: null, sequence: 0xfffffffd })),
      vout: t.outs.map((o) => ({ scriptpubkey: o.script, scriptpubkey_address: o.address, scriptpubkey_type: 'v1_p2tr', value: o.value })),
      status: this.status(t.txid),
    };
  }

  private spent(txid: string, vout: number): boolean {
    for (const t of this.txs.values()) if ((t.ins ?? []).some((i) => i.txid === txid && i.vout === vout)) return true;
    return false;
  }

  view(): BitcoinChain {
    return {
      tip: async () => this.height,
      blockHash: async (h: number) => this.hashes[h] ?? null,
      addressTxs: async (addr: string) => {
        this.attempts.set(addr, (this.attempts.get(addr) ?? 0) + 1);
        if (this.down.addressTxs) throw new Error('all 1 Esplora URLs failed: a.test: HTTP 503');
        if (this.unreadable.has(addr)) throw new Error('the history of this address is more than 40 pages long (25 confirmed transactions each): not reading part of it');
        const script = this.scriptOf.get(addr);
        return [...this.txs.values()]
          .filter((t) => t.outs.some((o) => o.address === addr || (script !== undefined && o.script === script))
            || (t.ins ?? []).some((i) => this.txs.get(i.txid)?.outs[i.vout]?.script === script))
          .map((t) => this.esploraTx(t));
      },
      tx: async (txid: string) => {
        if (this.down.tx) throw new Error('all 1 Esplora URLs failed: a.test: HTTP 503');
        if (this.forgetful) return null;
        const t = this.txs.get(txid);
        return t ? this.esploraTx(t) : null;
      },
      utxos: async (addr: string): Promise<Utxo[]> => {
        const script = this.scriptOf.get(addr);
        const out: Utxo[] = [];
        for (const t of this.txs.values()) {
          t.outs.forEach((o, vout) => {
            if ((o.address === addr || o.script === script) && !this.spent(t.txid, vout)) out.push({ txid: t.txid, vout, value: o.value, status: this.status(t.txid) });
          });
        }
        return out;
      },
      feeEstimates: async () => ({ ...this.feeRates }),
      broadcast: async (hex: string) => {
        this.broadcasts.push(hex);
        if (this.reject) throw new Error(`the Bitcoin node rejected the transaction (HTTP 400): ${this.reject}`);
        if (!this.onBroadcast) throw new Error('this fake chain takes no broadcasts');
        return this.onBroadcast(hex);
      },
    };
  }
}

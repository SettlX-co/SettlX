/**
 * A client of the Esplora HTTP API (blockstream.info, mempool.space, or one's
 * own electrs), the rail's one way to read the Bitcoin chain and to broadcast.
 *
 * It takes SEVERAL base URLs and tries them in order on every call. A call
 * moves on to the next URL when the one it tried is down: a network error, a
 * timeout, a 5xx, a 429 or 408, or a body that does not parse (a gateway page
 * answering 200). It does NOT move on for any other 4xx: the request itself is
 * wrong, or, for a broadcast, the node rejected the transaction, and the next
 * backend would say the same. Where that body says why, the error carries it.
 *
 * Pure of the engine: no database, no state between calls, `fetch` injectable.
 * An error names the hosts it tried and never a full URL, since a base URL can
 * carry an API key in its credentials, path or query.
 */

export interface TxStatus { confirmed: boolean; block_height?: number; block_hash?: string; block_time?: number }
export interface TxVout { scriptpubkey: string; scriptpubkey_address?: string; scriptpubkey_type?: string; value: number }
export interface TxVin { txid: string; vout: number; prevout?: TxVout | null; sequence?: number; is_coinbase?: boolean; [k: string]: unknown }
export interface Tx {
  txid: string;
  version: number;
  locktime: number;
  size: number;
  weight: number;
  /** Satoshis. */
  fee: number;
  vin: TxVin[];
  vout: TxVout[];
  status: TxStatus;
}
/** Whether an output is spent, and if so by which input of which transaction (mempool spends included). */
export interface Outspend { spent: boolean; txid?: string; vin?: number; status?: TxStatus }
export interface Utxo { txid: string; vout: number; /** Satoshis. */ value: number; status: TxStatus }

export interface EsploraOptions {
  fetch?: typeof fetch;
  /** Per attempt, the whole response included. Default 10 000. */
  timeoutMs?: number;
  /** Pages of an address's history (25 confirmed transactions each) before giving up rather than returning part of it. Default 40. */
  maxPages?: number;
}

/** What an Esplora address history page holds: up to 25 confirmed transactions. */
const PAGE = 25;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PAGES = 40;
const MAX_TX_HEX = 800_000; // 400 000 bytes: the largest standard transaction by weight
const MAX_BODY_IN_ERROR = 300;

/** A base URL without its trailing slashes; a throw for anything that is not an http(s) URL. */
export function normalizeEsploraUrl(raw: string): string {
  const s = String(raw ?? '').trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}...` : s)} is not a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('an Esplora URL must be http or https');
  return s.replace(/\/+$/, '');
}

class Malformed extends Error {}
/** The request was refused (a 4xx): the next backend would refuse it too. */
class Refused extends Error {}
class TimedOut extends Error {}

const isHex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Malformed('the body is not JSON');
  }
}

function checkStatus(v: unknown): TxStatus {
  const s = v as TxStatus | null;
  if (!s || typeof s !== 'object' || typeof s.confirmed !== 'boolean') throw new Malformed('a status has no confirmed flag');
  if (s.confirmed && (!isCount(s.block_height) || !isHex64(s.block_hash))) throw new Malformed('a confirmed status has no block height and hash');
  return s;
}

function checkTx(v: unknown): Tx {
  const t = v as Tx | null;
  if (!t || typeof t !== 'object' || !isHex64(t.txid)) throw new Malformed('a transaction has no txid');
  for (const k of ['version', 'locktime', 'size', 'weight', 'fee'] as const) {
    if (!isCount(t[k])) throw new Malformed(`a transaction's ${k} is not a count`);
  }
  if (!Array.isArray(t.vin) || !Array.isArray(t.vout)) throw new Malformed('a transaction has no inputs or outputs');
  for (const i of t.vin) {
    if (!i || typeof i !== 'object' || !isHex64(i.txid) || !isCount(i.vout)) throw new Malformed('an input does not name an outpoint');
  }
  for (const o of t.vout) {
    if (!o || typeof o !== 'object' || typeof o.scriptpubkey !== 'string' || !isCount(o.value)) throw new Malformed('an output has no script or satoshi value');
  }
  checkStatus(t.status);
  return t;
}

function checkUtxo(v: unknown): Utxo {
  const u = v as Utxo | null;
  if (!u || typeof u !== 'object' || !isHex64(u.txid) || !isCount(u.vout) || !isCount(u.value)) throw new Malformed('an unspent output has no outpoint or satoshi value');
  checkStatus(u.status);
  return u;
}

function listOf<T>(check: (v: unknown) => T) {
  return (body: string): T[] => {
    const v = parseJson(body);
    if (!Array.isArray(v)) throw new Malformed('the body is not a list');
    return v.map(check);
  };
}

export class Esplora {
  private readonly urls: string[];
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxPages: number;

  constructor(urls: readonly string[], opts: EsploraOptions = {}) {
    if (urls.length === 0) throw new Error('Esplora needs at least one base URL');
    this.urls = urls.map(normalizeEsploraUrl);
    this.doFetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  }

  /** The height of the chain's tip. */
  async tip(): Promise<number> {
    return this.call('/blocks/tip/height', (body) => {
      const s = body.trim();
      const n = /^[0-9]+$/.test(s) ? Number(s) : NaN;
      if (!Number.isSafeInteger(n)) throw new Malformed('the tip height is not a count');
      return n;
    });
  }

  /**
   * Every transaction of an address, unconfirmed first, then the confirmed
   * ones newest first, following the explorer's pages. A history longer than
   * `maxPages` pages is an error, never a part of it.
   */
  async addressTxs(addr: string): Promise<Tx[]> {
    const a = this.address(addr);
    const seen = new Set<string>();
    const out: Tx[] = [];
    let path = `/address/${a}/txs`;
    for (let page = 1; ; page += 1) {
      const txs = await this.call(path, listOf(checkTx));
      for (const t of txs) {
        if (!seen.has(t.txid)) { seen.add(t.txid); out.push(t); }
      }
      const confirmed = txs.filter((t) => t.status.confirmed);
      if (confirmed.length < PAGE) return out;
      if (page >= this.maxPages) throw new Error(`the history of this address is more than ${this.maxPages} pages long (${PAGE} confirmed transactions each): not reading part of it`);
      path = `/address/${a}/txs/chain/${confirmed[confirmed.length - 1].txid}`;
    }
  }

  /** The unspent outputs of an address, unconfirmed ones included, each with its status. */
  async utxos(addr: string): Promise<Utxo[]> {
    return this.call(`/address/${this.address(addr)}/utxo`, listOf(checkUtxo));
  }

  /**
   * Broadcast a raw transaction (hex); the txid the node answers. A rejection
   * (non-standard, fee too low, already spent...) throws with the node's own
   * reason. A 5xx or a network error tries the next URL: sending the same
   * transaction twice is harmless.
   */
  async broadcast(hex: string): Promise<string> {
    if (typeof hex !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(hex) || hex.length > MAX_TX_HEX) {
      throw new Error('a raw transaction is an even number of hex digits, at most 400 000 bytes');
    }
    return this.call('/tx', (body) => {
      const id = body.trim();
      if (!isHex64(id)) throw new Malformed('the answer is not a txid');
      return id.toLowerCase();
    }, { method: 'POST', body: hex }, 'the Bitcoin node rejected the transaction');
  }

  /** One transaction, or null when the explorer does not know it. */
  async tx(txid: string): Promise<Tx | null> {
    if (!isHex64(txid)) throw new Error('a txid is 32 bytes of hex');
    return this.call(`/tx/${txid}`, (body) => {
      const t = checkTx(parseJson(body));
      if (t.txid.toLowerCase() !== txid.toLowerCase()) throw new Malformed('the answer is for a different transaction');
      return t;
    }, undefined, undefined, true);
  }

  /**
   * One transaction as EVERY backend sees it: the transaction from the first
   * that knows it, or null only when every backend answers that it does not
   * (a 404). A lagging backend's 404 is not proof that a transaction is
   * nowhere, so this asks them all; one that cannot answer (down, malformed)
   * makes it throw rather than answer null.
   */
  async txAnywhere(txid: string): Promise<Tx | null> {
    if (!isHex64(txid)) throw new Error('a txid is 32 bytes of hex');
    const failures: string[] = [];
    for (const base of this.urls) {
      try {
        const t = await new Esplora([base], { fetch: this.doFetch, timeoutMs: this.timeoutMs }).tx(txid);
        if (t) return t;
      } catch (e) {
        failures.push(this.clean(e instanceof Error ? e.message : String(e)));
      }
    }
    if (failures.length) throw new Error(`not every Esplora URL could say whether it knows the transaction: ${failures.join('; ')}`);
    return null;
  }

  /** Whether output `vout` of `txid` is spent, and by what (mempool spends included). */
  async outspend(txid: string, vout: number): Promise<Outspend> {
    if (!isHex64(txid)) throw new Error('a txid is 32 bytes of hex');
    if (!isCount(vout)) throw new Error('an output index is a whole number, 0 or more');
    return this.call(`/tx/${txid}/outspend/${vout}`, (body) => {
      const o = parseJson(body) as Outspend | null;
      if (!o || typeof o !== 'object' || typeof o.spent !== 'boolean') throw new Malformed('an outspend has no spent flag');
      if (!o.spent) return { spent: false };
      if (!isHex64(o.txid) || !isCount(o.vin)) throw new Malformed('a spent output does not name its spending input');
      return { spent: true, txid: o.txid.toLowerCase(), vin: o.vin, status: checkStatus(o.status) };
    });
  }

  /**
   * The hash of the block at `height` on this explorer's best chain, or null
   * past its tip. Block 0 names the chain: the deposit watcher checks it
   * against the network's genesis block before believing anything else a
   * backend says (deposits.ts verifiedChain).
   */
  async blockHash(height: number): Promise<string | null> {
    if (!isCount(height)) throw new Error('a block height is a whole number, 0 or more');
    return this.call(`/block-height/${height}`, (body) => {
      const h = body.trim();
      if (!isHex64(h)) throw new Malformed('the answer is not a block hash');
      return h.toLowerCase();
    }, undefined, undefined, true);
  }

  /** Fee rates in sat/vB by confirmation target (blocks), as the explorer estimates them. */
  async feeEstimates(): Promise<Record<string, number>> {
    return this.call('/fee-estimates', (body) => {
      const v = parseJson(body);
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Malformed('the body is not a map of targets to rates');
      const out: Record<string, number> = {};
      for (const [k, rate] of Object.entries(v)) {
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) throw new Malformed('a fee rate is not a positive number');
        out[k] = rate;
      }
      return out;
    });
  }

  private address(addr: string): string {
    if (typeof addr !== 'string' || !/^[A-Za-z0-9]{14,90}$/.test(addr)) throw new Error('that is not an address');
    return addr;
  }

  /**
   * One request over the backends in order. `refusal` heads the error of a
   * 4xx; `nullOn404` answers null for a 404 instead of an error.
   */
  private call<T>(path: string, parse: (body: string) => T, init?: { method: string; body: string }, refusal?: string, nullOn404?: false): Promise<T>;
  private call<T>(path: string, parse: (body: string) => T, init: { method: string; body: string } | undefined, refusal: string | undefined, nullOn404: true): Promise<T | null>;
  private async call<T>(
    path: string, parse: (body: string) => T, init?: { method: string; body: string }, refusal?: string, nullOn404 = false,
  ): Promise<T | null> {
    const failures: string[] = [];
    for (const base of this.urls) {
      const host = hostOf(base);
      try {
        const { status, body } = await this.once(`${base}${path}`, init);
        if (status === 404 && nullOn404) return null;
        if (status >= 200 && status < 300) return parse(body);
        if (status >= 500 || status === 429 || status === 408) {
          failures.push(`${host}: HTTP ${status}`);
          continue;
        }
        throw new Refused(`${refusal ?? `Esplora ${host} refused the request`} (HTTP ${status}): ${this.clean(body)}`);
      } catch (e) {
        if (e instanceof Refused) throw e;
        if (e instanceof Malformed) failures.push(`${host}: malformed answer (${e.message})`);
        else if (e instanceof TimedOut) failures.push(`${host}: timed out after ${this.timeoutMs} ms`);
        else failures.push(`${host}: ${this.clean(e instanceof Error ? e.message : String(e))}`);
      }
    }
    const malformed = failures.length > 0 && failures.every((f) => f.includes('malformed answer'));
    throw new Error(`all ${this.urls.length} Esplora URLs failed${malformed ? ' (malformed answers)' : ''}: ${failures.join('; ')}`);
  }

  /** One attempt, timed as a whole: the headers and the body both. */
  private async once(url: string, init?: { method: string; body: string }): Promise<{ status: number; body: string }> {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { ctl.abort(); reject(new TimedOut()); }, this.timeoutMs);
    });
    const work = (async () => {
      const res = await this.doFetch(url, {
        method: init?.method ?? 'GET',
        body: init?.body,
        headers: init ? { 'content-type': 'text/plain' } : undefined,
        signal: ctl.signal,
      });
      return { status: res.status, body: await res.text() };
    })();
    try {
      return await Promise.race([work, timeout]);
    } catch (e) {
      // An abort from our own timer surfaces from `work` as well as from the race.
      if (ctl.signal.aborted) throw new TimedOut();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A body or error message for an error: one line, bounded, with every URL cut down to its host. */
  private clean(text: string): string {
    const noUrls = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, (m) => {
      try { return new URL(m).host; } catch { return '<url>'; }
    });
    const oneLine = noUrls.replace(/\s+/g, ' ').trim();
    return oneLine.length > MAX_BODY_IN_ERROR ? `${oneLine.slice(0, MAX_BODY_IN_ERROR)}...` : oneLine;
  }
}

/** The host (and port) of a base URL: all an error ever says of one. */
function hostOf(base: string): string {
  try { return new URL(base).host; } catch { return '<url>'; }
}

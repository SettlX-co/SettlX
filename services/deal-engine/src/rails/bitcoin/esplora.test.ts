import { Esplora, normalizeEsploraUrl } from './esplora';

const ADDR = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const hex64 = (n: number) => n.toString(16).padStart(64, '0');

function tx(n: number, confirmed = true) {
  return {
    txid: hex64(n), version: 2, locktime: 0, size: 200, weight: 560, fee: 300,
    vin: [{ txid: hex64(n + 1000), vout: 0, prevout: null, sequence: 4294967293 }],
    vout: [{ scriptpubkey: '0014' + 'ab'.repeat(20), scriptpubkey_address: ADDR, value: 50_000 + n }],
    status: confirmed ? { confirmed: true, block_height: 800_000 + n, block_hash: hex64(n + 9), block_time: 1_700_000_000 } : { confirmed: false },
  };
}

interface Call { url: string; method: string; body?: string; headers?: Record<string, string> }
type Reply = Response | Error | ((c: Call, signal?: AbortSignal) => Response | Promise<Response>);

/** A fetch that answers from a script, in order of the calls, and records them. */
function stub(...replies: Reply[]) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const c: Call = { url: String(input), method: init?.method ?? 'GET', body: init?.body as string | undefined, headers: init?.headers as Record<string, string> | undefined };
    calls.push(c);
    const r = replies[calls.length - 1];
    if (r === undefined) throw new Error(`unexpected call ${calls.length}: ${c.method} ${c.url}`);
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return r(c, init?.signal ?? undefined);
    return r;
  }) as typeof fetch;
  return { fn, calls };
}
const text = (body: string, status = 200) => new Response(body, { status });
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

const A = 'https://a.test/api';
const B = 'https://b.test';

describe('normalizeEsploraUrl', () => {
  it('strips trailing slashes and refuses anything that is not an http(s) URL', () => {
    expect(normalizeEsploraUrl('https://a.test/api/')).toBe('https://a.test/api');
    expect(normalizeEsploraUrl(' https://a.test// ')).toBe('https://a.test');
    expect(normalizeEsploraUrl('http://127.0.0.1:3002')).toBe('http://127.0.0.1:3002');
    expect(() => normalizeEsploraUrl('ftp://a.test')).toThrow(/http/);
    expect(() => normalizeEsploraUrl('a.test')).toThrow(/URL/);
    expect(() => normalizeEsploraUrl('')).toThrow(/URL/);
  });
});

describe('Esplora: construction', () => {
  it('needs at least one base URL and refuses a bad one', () => {
    expect(() => new Esplora([])).toThrow(/at least one/);
    expect(() => new Esplora(['nope'])).toThrow(/URL/);
  });
  it('joins paths onto a base URL with or without a trailing slash', async () => {
    const { fn, calls } = stub(text('800000'), text('800001'));
    await new Esplora(['https://a.test/api/'], { fetch: fn }).tip();
    await new Esplora(['https://a.test/api'], { fetch: fn }).tip();
    expect(calls.map((c) => c.url)).toEqual(['https://a.test/api/blocks/tip/height', 'https://a.test/api/blocks/tip/height']);
  });
});

describe('Esplora.tip', () => {
  it('reads the tip height from a plain-text body', async () => {
    const { fn } = stub(text('812345\n'));
    expect(await new Esplora([A], { fetch: fn }).tip()).toBe(812_345);
  });
  it('treats a body that is not a height as the backend failing, and tries the next', async () => {
    const { fn, calls } = stub(text('<html>oops</html>'), text('812345'));
    expect(await new Esplora([A, B], { fetch: fn }).tip()).toBe(812_345);
    expect(calls).toHaveLength(2);
  });
  it('refuses a negative, fractional or absurd height', async () => {
    for (const bad of ['-5', '1.5', '99999999999999999999', '']) {
      const { fn } = stub(text(bad));
      await expect(new Esplora([A], { fetch: fn }).tip()).rejects.toThrow(/malformed/i);
    }
  });
});

describe('Esplora: fallback', () => {
  it('goes to the next URL after a 5xx, and starts from the first again on the next call', async () => {
    const { fn, calls } = stub(text('boom', 503), text('100'), text('101'));
    const e = new Esplora([A, B], { fetch: fn });
    expect(await e.tip()).toBe(100);
    expect(await e.tip()).toBe(101);
    expect(calls.map((c) => c.url)).toEqual([`${A}/blocks/tip/height`, `${B}/blocks/tip/height`, `${A}/blocks/tip/height`]);
  });

  it('goes to the next URL after a network error and after a 429', async () => {
    const { fn, calls } = stub(new TypeError('fetch failed'), text('slow down', 429), text('7'));
    expect(await new Esplora([A, B, 'https://c.test'], { fetch: fn }).tip()).toBe(7);
    expect(calls).toHaveLength(3);
  });

  it('does not go to the next URL for a 4xx: the request itself is wrong, and the body says why', async () => {
    const { fn, calls } = stub(text('Invalid Bitcoin address', 400));
    await expect(new Esplora([A, B], { fetch: fn }).utxos(ADDR)).rejects.toThrow(/400.*Invalid Bitcoin address/s);
    expect(calls).toHaveLength(1);
  });

  it('names every attempt when all URLs fail, by host only', async () => {
    const { fn } = stub(text('x', 502), new TypeError('fetch failed'));
    const e = new Esplora(['https://user:hunter2@a.test/SECRETKEY/api?apikey=TOPSECRET', 'https://b.test:8443/path/KEY2'], { fetch: fn });
    let msg = '';
    try { await e.tip(); } catch (err) { msg = (err as Error).message; }
    expect(msg).toMatch(/all 2 Esplora URLs failed/);
    expect(msg).toContain('a.test');
    expect(msg).toContain('502');
    expect(msg).toContain('b.test:8443');
    expect(msg).toContain('fetch failed');
    for (const secret of ['hunter2', 'SECRETKEY', 'TOPSECRET', 'KEY2', 'user:']) expect(msg).not.toContain(secret);
  });

  it('does not leak a secret that an error from fetch itself carries', async () => {
    const { fn } = stub(new Error('connect ECONNREFUSED https://user:hunter2@a.test/SECRETKEY'));
    let msg = '';
    try { await new Esplora(['https://user:hunter2@a.test/SECRETKEY'], { fetch: fn }).tip(); } catch (err) { msg = (err as Error).message; }
    expect(msg).toMatch(/a\.test/);
    expect(msg).not.toContain('hunter2');
    expect(msg).not.toContain('SECRETKEY');
  });

  it('times a request out and falls back, and says so when every URL timed out', async () => {
    const hang = (_c: Call, signal?: AbortSignal) => new Promise<Response>((_res, rej) => {
      signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const { fn } = stub(hang, text('55'));
    expect(await new Esplora([A, B], { fetch: fn, timeoutMs: 20 }).tip()).toBe(55);

    const again = stub(hang, hang);
    await expect(new Esplora([A, B], { fetch: again.fn, timeoutMs: 20 }).tip()).rejects.toThrow(/timed out after 20 ms/);
  });

  it('times out while the body is still being read', async () => {
    const slowBody = (_c: Call, signal?: AbortSignal) => {
      const stream = new ReadableStream({
        start(ctl) { signal?.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError'))); },
      });
      return new Response(stream, { status: 200 });
    };
    const { fn } = stub(slowBody);
    await expect(new Esplora([A], { fetch: fn, timeoutMs: 20 }).tip()).rejects.toThrow(/timed out/);
  });
});

describe('Esplora.addressTxs', () => {
  it('returns the transactions of an address, mempool ones included', async () => {
    const { fn, calls } = stub(json([tx(2, false), tx(1)]));
    const txs = await new Esplora([A], { fetch: fn }).addressTxs(ADDR);
    expect(calls[0].url).toBe(`${A}/address/${ADDR}/txs`);
    expect(txs.map((t) => t.txid)).toEqual([hex64(2), hex64(1)]);
    expect(txs[0].status.confirmed).toBe(false);
    expect(txs[1].vout[0].value).toBe(50_001);
  });

  it('follows the confirmed pages by the last seen txid until a short page, without repeating a transaction', async () => {
    const page1 = [tx(500, false), ...Array.from({ length: 25 }, (_, i) => tx(100 - i))];
    const page2 = Array.from({ length: 25 }, (_, i) => tx(75 - i));
    const page3 = [tx(50), tx(49)];
    const { fn, calls } = stub(json(page1), json(page2), json(page3));
    const txs = await new Esplora([A], { fetch: fn }).addressTxs(ADDR);
    expect(calls.map((c) => c.url)).toEqual([
      `${A}/address/${ADDR}/txs`,
      `${A}/address/${ADDR}/txs/chain/${hex64(76)}`,
      `${A}/address/${ADDR}/txs/chain/${hex64(51)}`,
    ]);
    expect(txs).toHaveLength(1 + 25 + 25 + 2);
    expect(new Set(txs.map((t) => t.txid)).size).toBe(txs.length);
  });

  it('stops with an error rather than returning a partial history past the page cap', async () => {
    const full = (base: number) => json(Array.from({ length: 25 }, (_, i) => tx(base - i)));
    const { fn } = stub(full(1000), full(900), full(800));
    await expect(new Esplora([A], { fetch: fn, maxPages: 3 }).addressTxs(ADDR)).rejects.toThrow(/more than 3 pages/);
  });

  it('refuses a body that is not a list of transactions', async () => {
    for (const bad of [json({ error: 'x' }), json([{ txid: 'zz' }]), json([{ ...tx(1), vout: 'no' }]), json([{ ...tx(1), status: {} }]), text('not json')]) {
      const { fn } = stub(bad);
      await expect(new Esplora([A], { fetch: fn }).addressTxs(ADDR)).rejects.toThrow(/malformed/i);
    }
  });

  it('refuses an address that would change the path', async () => {
    const { fn, calls } = stub();
    await expect(new Esplora([A], { fetch: fn }).addressTxs('../../tx/abc')).rejects.toThrow(/address/i);
    await expect(new Esplora([A], { fetch: fn }).addressTxs('')).rejects.toThrow(/address/i);
    expect(calls).toHaveLength(0);
  });
});

describe('Esplora.utxos', () => {
  it('returns the unspent outputs with their confirmation status', async () => {
    const { fn, calls } = stub(json([
      { txid: hex64(1), vout: 0, value: 1000, status: { confirmed: true, block_height: 10, block_hash: hex64(5), block_time: 1 } },
      { txid: hex64(2), vout: 1, value: 2000, status: { confirmed: false } },
    ]));
    const u = await new Esplora([A], { fetch: fn }).utxos(ADDR);
    expect(calls[0].url).toBe(`${A}/address/${ADDR}/utxo`);
    expect(u).toHaveLength(2);
    expect(u[1]).toMatchObject({ txid: hex64(2), vout: 1, value: 2000, status: { confirmed: false } });
  });

  it('refuses a malformed output (a fractional or negative value, a bad txid)', async () => {
    const good = { txid: hex64(1), vout: 0, value: 1000, status: { confirmed: false } };
    for (const bad of [{ ...good, value: 1.5 }, { ...good, value: -1 }, { ...good, txid: 'nope' }, { ...good, vout: -1 }, { ...good, status: null }]) {
      const { fn } = stub(json([bad]));
      await expect(new Esplora([A], { fetch: fn }).utxos(ADDR)).rejects.toThrow(/malformed/i);
    }
  });
});

describe('Esplora.tx', () => {
  it('returns one transaction, and null for one the explorer does not know', async () => {
    const { fn, calls } = stub(json(tx(3)), text('Transaction not found', 404));
    const e = new Esplora([A], { fetch: fn });
    expect((await e.tx(hex64(3)))?.txid).toBe(hex64(3));
    expect(await e.tx(hex64(4))).toBeNull();
    expect(calls[0].url).toBe(`${A}/tx/${hex64(3)}`);
  });

  it('does not treat a 404 on another path as an unknown transaction', async () => {
    const { fn } = stub(text('Not Found', 404));
    await expect(new Esplora([A], { fetch: fn }).tip()).rejects.toThrow(/404/);
  });

  it('refuses an id that is not 32 bytes of hex, and a reply for a different transaction', async () => {
    const { fn } = stub(json(tx(9)));
    const e = new Esplora([A], { fetch: fn });
    await expect(e.tx('abc')).rejects.toThrow(/txid/i);
    await expect(e.tx(hex64(3))).rejects.toThrow(/malformed|different/i);
  });
});

describe('Esplora.txAnywhere', () => {
  it('asks every backend: a 404 from a lagging one is not proof when another knows it', async () => {
    const { fn, calls } = stub(text('Transaction not found', 404), json(tx(3)));
    expect((await new Esplora([A, B], { fetch: fn }).txAnywhere(hex64(3)))?.txid).toBe(hex64(3));
    expect(calls.map((c) => c.url)).toEqual([`${A}/tx/${hex64(3)}`, `${B}/tx/${hex64(3)}`]);
  });

  it('is null only when every backend answers 404', async () => {
    const { fn } = stub(text('Transaction not found', 404), text('Transaction not found', 404));
    expect(await new Esplora([A, B], { fetch: fn }).txAnywhere(hex64(3))).toBeNull();
  });

  it('throws rather than answer null when a backend cannot say (down or malformed)', async () => {
    const { fn } = stub(text('Transaction not found', 404), text('bad gateway', 502));
    await expect(new Esplora([A, B], { fetch: fn }).txAnywhere(hex64(3))).rejects.toThrow(/not every Esplora URL/);
    const m = stub(text('<html>', 200), text('Transaction not found', 404));
    await expect(new Esplora([A, B], { fetch: m.fn }).txAnywhere(hex64(3))).rejects.toThrow(/not every Esplora URL/);
  });

  it('refuses an id that is not 32 bytes of hex before any request', async () => {
    const { fn, calls } = stub();
    await expect(new Esplora([A], { fetch: fn }).txAnywhere('abc')).rejects.toThrow(/txid/i);
    expect(calls).toEqual([]);
  });
});

describe('Esplora.outspend', () => {
  it('says whether an output is spent, and by which input of which transaction', async () => {
    const spent = { spent: true, txid: hex64(7).toUpperCase(), vin: 1, status: { confirmed: true, block_height: 800_007, block_hash: hex64(70) } };
    const { fn, calls } = stub(json({ spent: false }), json(spent));
    const e = new Esplora([A], { fetch: fn });
    expect(await e.outspend(hex64(3), 0)).toEqual({ spent: false });
    expect(await e.outspend(hex64(3), 2)).toEqual({ spent: true, txid: hex64(7), vin: 1, status: spent.status });
    expect(calls.map((c) => c.url)).toEqual([`${A}/tx/${hex64(3)}/outspend/0`, `${A}/tx/${hex64(3)}/outspend/2`]);
  });

  it('treats a malformed answer as the backend failing and tries the next', async () => {
    const { fn, calls } = stub(json({ spent: true, txid: 'nope', vin: 0 }), json({ spent: false }));
    expect(await new Esplora([A, B], { fetch: fn }).outspend(hex64(3), 0)).toEqual({ spent: false });
    expect(calls).toHaveLength(2);
    const m = stub(json({ spent: 'yes' }));
    await expect(new Esplora([A], { fetch: m.fn }).outspend(hex64(3), 0)).rejects.toThrow(/malformed/);
    const n = stub(json({ spent: true, txid: hex64(7), vin: 0, status: { confirmed: true } }));
    await expect(new Esplora([A], { fetch: n.fn }).outspend(hex64(3), 0)).rejects.toThrow(/malformed/);
  });

  it('falls back on a 5xx, and refuses a bad txid or index before any request', async () => {
    const { fn } = stub(text('down', 503), json({ spent: false }));
    expect(await new Esplora([A, B], { fetch: fn }).outspend(hex64(3), 0)).toEqual({ spent: false });
    const m = stub();
    const e = new Esplora([A], { fetch: m.fn });
    await expect(e.outspend('abc', 0)).rejects.toThrow(/txid/i);
    await expect(e.outspend(hex64(3), -1)).rejects.toThrow(/index/);
    expect(m.calls).toEqual([]);
  });
});

describe('Esplora.broadcast', () => {
  const RAW = '02000000' + '00'.repeat(60);

  it('posts the raw hex as the body and returns the txid', async () => {
    const { fn, calls } = stub(text(hex64(77)));
    expect(await new Esplora([A], { fetch: fn }).broadcast(RAW)).toBe(hex64(77));
    expect(calls[0]).toMatchObject({ url: `${A}/tx`, method: 'POST', body: RAW });
  });

  it("surfaces the node's reason when the transaction is rejected, and does not try another backend with it", async () => {
    const reason = 'sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met, 100 < 141"}';
    const { fn, calls } = stub(text(reason, 400));
    await expect(new Esplora([A, B], { fetch: fn }).broadcast(RAW)).rejects.toThrow(/rejected.*min relay fee not met/s);
    expect(calls).toHaveLength(1);
  });

  it('falls back on a 5xx or a network error, since sending the same transaction twice is harmless', async () => {
    const { fn, calls } = stub(text('bad gateway', 502), text(hex64(78)));
    expect(await new Esplora([A, B], { fetch: fn }).broadcast(RAW)).toBe(hex64(78));
    expect(calls.map((c) => c.url)).toEqual([`${A}/tx`, `${B}/tx`]);
  });

  it('refuses something that is not a hex transaction before any request', async () => {
    const { fn, calls } = stub();
    const e = new Esplora([A], { fetch: fn });
    await expect(e.broadcast('')).rejects.toThrow(/hex/i);
    await expect(e.broadcast('zz')).rejects.toThrow(/hex/i);
    await expect(e.broadcast('abc')).rejects.toThrow(/hex/i);
    expect(calls).toHaveLength(0);
  });

  it('treats a reply that is not a txid as the backend failing', async () => {
    const { fn } = stub(text('ok'));
    await expect(new Esplora([A], { fetch: fn }).broadcast(RAW)).rejects.toThrow(/malformed/i);
  });
});

describe('Esplora.feeEstimates', () => {
  it('returns the targets and their rates in sat/vB', async () => {
    const { fn, calls } = stub(json({ '1': 87.882, '2': 87.882, '144': 1.027 }));
    expect(await new Esplora([A], { fetch: fn }).feeEstimates()).toEqual({ '1': 87.882, '2': 87.882, '144': 1.027 });
    expect(calls[0].url).toBe(`${A}/fee-estimates`);
  });
  it('refuses a body that is not a map of positive numbers', async () => {
    for (const bad of [json([1, 2]), json({ '1': 'high' }), json({ '1': -3 }), json({ '1': null }), json(null)]) {
      const { fn } = stub(bad);
      await expect(new Esplora([A], { fetch: fn }).feeEstimates()).rejects.toThrow(/malformed/i);
    }
  });
});

describe('Esplora.blockHash', () => {
  const HASH = '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943';
  it('reads the hash of the block at a height, lower-cased', async () => {
    const { fn, calls } = stub(text(`${HASH.toUpperCase()}\n`));
    expect(await new Esplora([A], { fetch: fn }).blockHash(0)).toBe(HASH);
    expect(calls[0].url).toBe(`${A}/block-height/0`);
  });
  it('answers null for a height past the tip (a 404)', async () => {
    const { fn } = stub(text('Block not found', 404));
    expect(await new Esplora([A], { fetch: fn }).blockHash(900_000)).toBeNull();
  });
  it('treats a body that is not a hash as the backend failing, and refuses a height that is not a count', async () => {
    const { fn } = stub(text('<html>gateway</html>'));
    await expect(new Esplora([A], { fetch: fn }).blockHash(1)).rejects.toThrow(/malformed/i);
    const none = stub();
    const e = new Esplora([A], { fetch: none.fn });
    await expect(e.blockHash(-1)).rejects.toThrow(/height/);
    await expect(e.blockHash(1.5)).rejects.toThrow(/height/);
    expect(none.calls).toHaveLength(0);
  });
});

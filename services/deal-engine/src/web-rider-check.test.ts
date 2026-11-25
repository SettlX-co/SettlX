import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { ethers } from 'ethers';
import { riderPayload, riderTableHash } from '@settlx/securex';
import { riderTable } from './b2b/carve-out';

// The web app has no test runner of its own, and jest does not transform files outside this service: the web
// module (pure, imports only ethers) is compiled here and run, against a table the engine itself builds.
const source = readFileSync(join(__dirname, '..', '..', '..', 'apps', 'web', 'src', 'rider-check.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod: { exports: {
  checkRider: (got: any, purchase: any[], ctx: any) => any; RiderMismatchError: new () => Error;
  riderDecimals: (c: string | undefined) => number | null; showUnits: (b: bigint, d: number) => string;
  shortAddress: (a: string) => string; refuseRiderMessage: (t: any) => void;
} } = { exports: {} as never };
new Function('module', 'exports', 'require', compiled)(mod, mod.exports, require);
const { checkRider: check, RiderMismatchError, riderDecimals, showUnits, shortAddress, refuseRiderMessage } = mod.exports;

const COLLECTION = '0x00000000000000000000000000000000000000c1';
const ESCROW = '0x00000000000000000000000000000000000000e5';
const DEAL = ethers.id('deal');
const DECIMALS = 6;
const CTX = { dealId: 'deal', decimals: 6 };
const purchase = [{ seq: 1, purchase: '30.0' }, { seq: 2, purchase: '45.5' }, { seq: 3, purchase: '10.25' }];

/** What GET .../securex/sign/rider answers (bigints as the route's plain() prints them). */
function offer(lines: Array<{ seq: number; amount: string }> = purchase.map((p) => ({ seq: p.seq, amount: p.purchase }))) {
  const t = riderTable(lines.map((l) => ({ seq: l.seq, trancheAmount: l.amount })), DECIMALS, COLLECTION);
  const payload = riderPayload(31337, ESCROW, DEAL, t.payee, riderTableHash(t.nonces, t.amounts), 1n);
  return JSON.parse(JSON.stringify({
    payload, address: '0x00000000000000000000000000000000000000aa', party: 'SELLER',
    rider: { ...t, decimals: DECIMALS },
  }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}
const checkRider = (got: any, shown: any[], ctx: any = CTX) => check(got, shown, ctx);
const refused = (got: any, shown: any[] = purchase, ctx: any = CTX) => expect(() => checkRider(got, shown, ctx)).toThrow(RiderMismatchError);

describe('checkRider: the trader signs only the table they were shown', () => {
  it('accepts the server\'s table when it is the purchase shown', () => {
    expect(() => checkRider(offer(), purchase)).not.toThrow();
  });
  it('accepts the milestones in any order of the page', () => {
    expect(() => checkRider(offer(), [...purchase].reverse())).not.toThrow();
  });
  it('refuses one amount a unit different from the page, either way', () => {
    const got = offer();
    got.rider.amounts[1] = (BigInt(got.rider.amounts[1]) + 1n).toString();
    refused(got);
    refused(offer(), [purchase[0], { seq: 2, purchase: '45.500001' }, purchase[2]]);
  });
  it('refuses a table that is not the one the message hashes, though it equals the page', () => {
    const got = offer();
    got.payload.value.tableHash = ethers.id('another table');
    refused(got);
  });
  it('refuses a message whose payee is not the table\'s', () => {
    const got = offer();
    got.payload.value.payee = '0x00000000000000000000000000000000000000d9';
    refused(got);
  });
  it('refuses a table with a milestone the page does not show, and one missing from it', () => {
    refused(offer(), purchase.slice(0, 2));
    refused(offer(), [...purchase, { seq: 4, purchase: '1.0' }]);
    refused(offer([{ seq: 1, amount: '30.0' }, { seq: 2, amount: '45.5' }, { seq: 4, amount: '10.25' }]));
  });
  it('refuses a nonce named twice even when the length matches', () => {
    const got = offer();
    got.rider.nonces = [got.rider.nonces[0], got.rider.nonces[0], got.rider.nonces[2]];
    got.rider.amounts = [got.rider.amounts[0], got.rider.amounts[0], got.rider.amounts[2]];
    got.payload.value.tableHash = riderTableHash(got.rider.nonces.map(BigInt), got.rider.amounts.map(BigInt));
    refused(got, [purchase[0], purchase[0], purchase[2]]);
    refused(got);
  });
  it('refuses an empty table and a sale whose margins are unavailable (nothing shown)', () => {
    refused(offer(), []);
  });
  it('refuses a zero amount, a zero payee and a wrong decimals', () => {
    refused(offer(), [{ seq: 1, purchase: '0.0' }]);
    const zero = offer(); zero.rider.payee = ethers.ZeroAddress; zero.payload.value.payee = ethers.ZeroAddress;
    refused(zero);
    const dec = offer(); dec.rider.decimals = 18;
    refused(dec);
    const none = offer(); delete none.rider;
    refused(none);
  });
  it('refuses a message of another shape or another nonce', () => {
    const wrongType = offer(); wrongType.payload.types = { Other: wrongType.payload.types.ApproveRider };
    refused(wrongType);
    const extra = offer(); extra.payload.value.amount = '1';
    refused(extra);
    const nonce = offer(); nonce.payload.value.nonce = '2';
    refused(nonce);
    const dropped = offer(); dropped.payload.types.ApproveRider = dropped.payload.types.ApproveRider.slice(0, 3);
    refused(dropped);
  });
  it('refuses a seq outside 1 to 99 and a seq shown twice', () => {
    refused(offer(), [{ seq: 0, purchase: '1.0' }]);
    refused(offer(), [purchase[0], purchase[0], purchase[1], purchase[2]]);
  });
});

describe('checkRider: what the browser pins itself', () => {
  it('returns what the trader signs: the payee and the total, exactly', () => {
    const sum = checkRider(offer(), purchase);
    expect(sum.payee).toBe(ethers.getAddress(COLLECTION));
    expect(sum.total).toBe(ethers.parseUnits('85.75', 6));
    expect(sum.decimals).toBe(6);
  });
  it('refuses a response whose decimals are not the pinned ones, even when it is self-consistent', () => {
    // The same page amounts at one decimal more: every carve-out ten times larger, the hash and message consistent.
    const t = riderTable(purchase.map((p) => ({ seq: p.seq, trancheAmount: p.purchase })), 7, COLLECTION);
    const payload = riderPayload(31337, ESCROW, DEAL, t.payee, riderTableHash(t.nonces, t.amounts), 1n);
    const got = JSON.parse(JSON.stringify({ payload, rider: { ...t, decimals: 7 } }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    refused(got);
    expect(() => checkRider(got, purchase, { ...CTX, decimals: 7 })).not.toThrow(); // only the pin refuses it
  });
  it('refuses a currency whose decimals the web does not know', () => {
    expect(riderDecimals('USDC')).toBe(6);
    expect(riderDecimals('EURC')).toBe(6);
    expect(riderDecimals(undefined)).toBeNull();
    expect(riderDecimals('us dollars')).toBeNull();
    refused(offer(), purchase, { ...CTX, decimals: riderDecimals(undefined) });
  });
  it('refuses a message for another deal', () => {
    const got = offer();
    got.payload.value.dealId = ethers.id('another deal');
    refused(got);
    refused(offer(), purchase, { ...CTX, dealId: 'another deal' });
  });
  it('refuses another signing domain, and another escrow when the web knows it', () => {
    for (const [k, v] of [['name', 'Other'], ['version', '2'], ['chainId', 0], ['verifyingContract', ethers.ZeroAddress]] as const) {
      const got = offer(); got.payload.domain[k] = v;
      refused(got);
    }
    const noChain = offer(); delete noChain.payload.domain.chainId;
    refused(noChain);
    expect(() => checkRider(offer(), purchase, { ...CTX, escrow: ESCROW })).not.toThrow();
    refused(offer(), purchase, { ...CTX, escrow: '0x00000000000000000000000000000000000000e6' });
  });
  it('refuses a zero amount that the size check does not mask', () => {
    const got = offer([{ seq: 1, amount: '30.0' }]);
    got.rider.amounts = ['0'];
    got.payload.value.tableHash = riderTableHash(got.rider.nonces.map(BigInt), [0n]);
    refused(got, [{ seq: 1, purchase: '0.0' }]);
  });
  describe('a pinned collection address (VITE_SETTLX_COLLECTION_ADDRESSES)', () => {
    it('unset or blank: the payee is only compared, whatever it is', () => {
      expect(() => checkRider(offer(), purchase, { ...CTX, pins: undefined })).not.toThrow();
      expect(() => checkRider(offer(), purchase, { ...CTX, pins: '' })).not.toThrow();
      expect(() => checkRider(offer(), purchase, { ...CTX, pins: ' , ' })).not.toThrow();
    });
    it('set: the payee must be the pinned one for the message chain, any case', () => {
      expect(() => checkRider(offer(), purchase, { ...CTX, pins: '31337:' + COLLECTION })).not.toThrow();
      expect(() => checkRider(offer(), purchase, { ...CTX, pins: '1:0x00000000000000000000000000000000000000d9, 31337:' + COLLECTION.toUpperCase().replace('0X', '0x') })).not.toThrow();
      refused(offer(), purchase, { ...CTX, pins: '31337:0x00000000000000000000000000000000000000d9' });
    });
    it('set: a chain with no pin, and a malformed list, refuse', () => {
      refused(offer(), purchase, { ...CTX, pins: '1:' + COLLECTION });
      refused(offer(), purchase, { ...CTX, pins: COLLECTION });
      refused(offer(), purchase, { ...CTX, pins: '31337:' + COLLECTION + ',garbage' });
    });
    it('set: an attacker payee that the message and the table agree on is still refused', () => {
      const attacker = '0x00000000000000000000000000000000000000d9';
      const t = riderTable(purchase.map((p) => ({ seq: p.seq, trancheAmount: p.purchase })), DECIMALS, attacker);
      const payload = riderPayload(31337, ESCROW, DEAL, t.payee, riderTableHash(t.nonces, t.amounts), 1n);
      const got = JSON.parse(JSON.stringify({ payload, rider: { ...t, decimals: DECIMALS } }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
      expect(() => checkRider(got, purchase)).not.toThrow(); // unpinned: only shown
      refused(got, purchase, { ...CTX, pins: '31337:' + COLLECTION });
    });
  });
});

describe('what the dialog prints and the step signer refuses', () => {
  it('prints amounts exactly, with all the token decimals, never rounded', () => {
    expect(showUnits(10255001n, 6)).toBe('10.255001');
    expect(showUnits(10250000n, 6)).toBe('10.25');
    expect(showUnits(30000000n, 6)).toBe('30.00');
    expect(showUnits(1n, 6)).toBe('0.000001');
    expect(showUnits(0n, 6)).toBe('0.00');
  });
  it('shortens an address in the middle', () => {
    expect(shortAddress('0x1234567890abcdef1234567890abcdef12345678')).toBe('0x1234…5678');
  });
  it('the generic step signer refuses an ApproveRider message', () => {
    expect(() => refuseRiderMessage(offer().payload.types)).toThrow(/nothing was signed/);
    expect(() => refuseRiderMessage({ Activate: [] })).not.toThrow();
    // Wired: securex-sign.ts signs through the guarded function; only signRider reaches the raw signer.
    const sign = readFileSync(join(__dirname, '..', '..', '..', 'apps', 'web', 'src', 'securex-sign.ts'), 'utf8');
    expect(sign).toContain('signTypedDataForDeal as signRaw');
    expect(sign).toContain('refuseRiderMessage(types);');
    expect(sign.split('signRaw(')).toHaveLength(3); // the guard's own call and signRider's, no other
  });
});

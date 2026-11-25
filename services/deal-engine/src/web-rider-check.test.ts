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
const mod: { exports: { checkRider: (got: any, purchase: any[]) => void; RiderMismatchError: new () => Error } } = { exports: {} as never };
new Function('module', 'exports', 'require', compiled)(mod, mod.exports, require);
const { checkRider, RiderMismatchError } = mod.exports;

const COLLECTION = '0x00000000000000000000000000000000000000c1';
const ESCROW = '0x00000000000000000000000000000000000000e5';
const DEAL = ethers.id('deal');
const DECIMALS = 6;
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
const refused = (got: any, shown: any[] = purchase) => expect(() => checkRider(got, shown)).toThrow(RiderMismatchError);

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

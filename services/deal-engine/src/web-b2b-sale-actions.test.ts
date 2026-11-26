import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// The web app has no test runner of its own, and jest does not transform files
// outside this service: the web module (pure, no imports) is compiled here and run.
const source = readFileSync(join(__dirname, '..', '..', '..', 'apps', 'web', 'src', 'b2b-sale-actions.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod: { exports: {
  canRecordRelease: (i: { isSettlx: boolean; linkState: string | null; dealState: string; unreleased: number }) => boolean;
  canResignRider: (i: { me?: string; dealState: string; linkState: string | null }) => boolean;
} } = { exports: {} as never };
new Function('module', 'exports', compiled)(mod, mod.exports);
const { canRecordRelease, canResignRider } = mod.exports;

// Final review M3: B2B_RELEASE_UNRECORDED is raised for every sale D13 watches (links ACTIVE or CLOSED), a refunded
// one included, and the record-release route takes any of them: the console offers it on each.
describe("the operator console's record-release form", () => {
  const base = { isSettlx: true, linkState: 'ACTIVE', dealState: 'ACTIVE', unreleased: 1 };

  it('is offered on a live, disputed, refunded or completed sale with a milestone not recorded as released', () => {
    for (const dealState of ['ACTIVE', 'DISPUTED', 'REFUNDED', 'COMPLETED']) {
      for (const linkState of ['ACTIVE', 'CLOSED']) expect(canRecordRelease({ ...base, dealState, linkState })).toBe(true);
    }
  });

  it('is not offered to anyone but SettlX, before the escrow holds money, without a watched link, or with nothing left to record', () => {
    expect(canRecordRelease({ ...base, isSettlx: false })).toBe(false);
    for (const dealState of ['PROPOSED', 'ACCEPTED', 'CANCELLED']) expect(canRecordRelease({ ...base, dealState })).toBe(false);
    for (const linkState of ['LINKED', 'CANCELLED', null]) expect(canRecordRelease({ ...base, linkState })).toBe(false);
    expect(canRecordRelease({ ...base, unreleased: 0 })).toBe(false);
  });
});

// Final review I1: the trader signs the carve-out again on an accepted sale not yet funded (POST /v1/deals/:id/rider).
describe("the trader's sign-again action", () => {
  it('is offered to the seller of an accepted linked sale', () => {
    expect(canResignRider({ me: 'SELLER', dealState: 'ACCEPTED', linkState: 'LINKED' })).toBe(true);
  });

  it('is not offered to anyone else, before acceptance, once live, or without a linked purchase', () => {
    expect(canResignRider({ me: 'BUYER', dealState: 'ACCEPTED', linkState: 'LINKED' })).toBe(false);
    expect(canResignRider({ dealState: 'ACCEPTED', linkState: 'LINKED' })).toBe(false);
    for (const dealState of ['PROPOSED', 'ACTIVE', 'CANCELLED']) expect(canResignRider({ me: 'SELLER', dealState, linkState: 'LINKED' })).toBe(false);
    for (const linkState of ['ACTIVE', 'CANCELLED', null]) expect(canResignRider({ me: 'SELLER', dealState: 'ACCEPTED', linkState })).toBe(false);
  });
});

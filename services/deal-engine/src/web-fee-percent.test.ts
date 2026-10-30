import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { FEE_BPS_MAX, FEE_BPS_MIN } from './settings';

// The web app has no test runner of its own, and jest does not transform files
// outside this service: the web module (pure, no imports) is compiled here and run.
const source = readFileSync(join(__dirname, '..', '..', '..', 'apps', 'web', 'src', 'fee-percent.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod: { exports: { bpsOfPercent: (p: string, min: number, max: number) => number | null } } = { exports: {} as never };
new Function('module', 'exports', compiled)(mod, mod.exports);
const { bpsOfPercent } = mod.exports;

// The Fees panel of the web app: what is typed becomes the bps the server takes.
describe('bpsOfPercent', () => {
  const bps = (s: string) => bpsOfPercent(s, FEE_BPS_MIN, FEE_BPS_MAX);
  it('reads whole and decimal percentages', () => {
    expect(bps('2')).toBe(200);
    expect(bps('0.25')).toBe(25);
    expect(bps('1,5')).toBe(150);
    expect(bps(' 10 ')).toBe(1000);
    expect(bps('0')).toBe(0);
    expect(bps('1.')).toBe(100);
  });
  it('refuses what the server would', () => {
    expect(bps('10.01')).toBeNull();
    expect(bps('11')).toBeNull();
    expect(bps('abc')).toBeNull();
    expect(bps('d')).toBeNull();
    expect(bps('')).toBeNull();
    expect(bps('-1')).toBeNull();
    expect(bps('0.123')).toBeNull();
  });
  it('keeps to the bounds it is given', () => {
    expect(bpsOfPercent('3', 0, 200)).toBeNull();
    expect(bpsOfPercent('2', 0, 200)).toBe(200);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redemptionRefRefusal, sweepIdRefusal } from './rails/bitcoin/operator';
import { LOCALES, loadWeb, translator } from './web-module.fixture';

type Action = 'sweep' | 'unsigned' | 'conflicted';
type T = (key: string, opts?: Record<string, unknown>) => string;
const { RESCUES, rescueIdOk, rescueRefusal } = loadWeb<{
  RESCUES: Action[]; rescueIdOk: (a: Action, id: string) => boolean; rescueRefusal: (e: unknown, t: T) => string;
}>('btc-rescue.ts');

describe("the operator's way out of a stuck Bitcoin transaction", () => {
  const uuid = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
  const ref = `0x${'aB'.repeat(32)}`;

  it('takes exactly the identifiers the engine takes, before the passkey is asked', () => {
    for (const id of [uuid, uuid.toUpperCase(), ref, ref.slice(0, -1), `${ref}0`, uuid.slice(1), 'x', '']) {
      expect(rescueIdOk('sweep', id)).toBe(sweepIdRefusal(id) === null);
      expect(rescueIdOk('unsigned', id)).toBe(redemptionRefRefusal(id) === null);
      expect(rescueIdOk('conflicted', id)).toBe(redemptionRefRefusal(id) === null);
    }
  });

  it('says of every action what it does, what follows and what is left to do, in every language', () => {
    for (const l of LOCALES) {
      const t = translator(l);
      const texts = RESCUES.flatMap((a) => ['title', 'when', 'effect', 'done'].map((k) => `btc.rescue.${a}.${k}`));
      for (const k of texts) expect(t(k)).not.toBe(k);
    }
  });

  it('words every refusal of the engine, with what the chain answered', () => {
    const codes = [...new Set([...readFileSync(join(__dirname, 'rails', 'bitcoin', 'operator.ts'), 'utf8').matchAll(/code: '([A-Z_]+)'/g)].map((m) => m[1]))];
    expect(codes.sort()).toEqual(['BITCOIN_PASS_RUNNING', 'NOT_ABANDONED', 'WRONG_WITHDRAWAL_STATUS']);
    for (const l of LOCALES) for (const code of codes) {
      const text = rescueRefusal({ body: { code, error: 'the chain says so' } }, translator(l));
      expect(text).not.toContain('btc.');
      if (code !== 'BITCOIN_PASS_RUNNING') expect(text).toContain('the chain says so');
    }
    expect(rescueRefusal({ body: { error: 'no withdrawal carries it' } }, translator('en'))).toBe('no withdrawal carries it');
    expect(rescueRefusal(new Error('cancelled'), translator('en'))).toBe('cancelled');
  });
});

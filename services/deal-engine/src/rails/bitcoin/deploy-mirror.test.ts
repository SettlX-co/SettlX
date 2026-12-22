import { BTC, MIRROR_DECIMALS } from '@settlx/shared';
import { tokenArgs, tokenAdminKey } from '../../fiat/deploy-token';
import { BTC_MIRROR_TOKEN_ENV, btcMirrorArgs, recordedBtcMirror } from './deploy-mirror';
import { deployEnv } from './deploy-mirror';

const ADDR = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

it('names the BTC mirror as the fiat mirrors are named: m and the code, 6 decimals', () => {
  expect(btcMirrorArgs()).toEqual({ code: 'BTC', name: 'Mirror BTC', symbol: 'mBTC', decimals: 6 });
  // The fiat script's own naming rule (m and the code, the mirror decimals), which itself refuses BTC: it is not a fiat currency.
  const eur = tokenArgs(['EUR'], MIRROR_DECIMALS);
  expect(btcMirrorArgs()).toEqual({ code: 'BTC', name: eur.name.replace('EUR', 'BTC'), symbol: eur.symbol.replace('EUR', 'BTC'), decimals: eur.decimals });
  expect(() => tokenArgs(['BTC'], MIRROR_DECIMALS)).toThrow(/BTC is Bitcoin's.*btc:token/);
  expect(btcMirrorArgs()).toEqual({ code: BTC.code, name: BTC.mirrorName, symbol: BTC.mirrorSymbol, decimals: BTC.mirrorDecimals });
});

it('reads the recorded mirror from the deployment environment, and refuses a value that is not an address', () => {
  expect(BTC_MIRROR_TOKEN_ENV).toBe('SECUREX_BTC_TOKEN');
  expect(recordedBtcMirror({})).toBeNull();
  expect(recordedBtcMirror({ SECUREX_BTC_TOKEN: '' })).toBeNull();
  expect(recordedBtcMirror({ SECUREX_BTC_TOKEN: ADDR })).toBe(ADDR);
  expect(() => recordedBtcMirror({ SECUREX_BTC_TOKEN: '0x1234' })).toThrow(/SECUREX_BTC_TOKEN/);
});

it('uses the fiat script\'s token admin rule: the registrar key stands in only on the devnet', () => {
  expect(tokenAdminKey({ SECUREX_CHAIN_ID: '90210', SECUREX_REGISTRAR_KEY: 'relay' }).devnetFallback).toBe(true);
  expect(() => tokenAdminKey({ SECUREX_CHAIN_ID: '777', SECUREX_REGISTRAR_KEY: 'relay' })).toThrow(/SECUREX_TOKEN_ADMIN_KEY/);
});

describe('deployEnv', () => {
  it('reads the two keys through the secret provider, not the environment: on the devnet they are only in OpenBao', () => {
    const secrets: Record<string, string> = { SECUREX_REGISTRAR_KEY: '0xkey' };
    const env = deployEnv({ SECUREX_CHAIN_ID: '90210', SECUREX_RPC: 'http://x' }, (n) => secrets[n]);
    expect(env).toMatchObject({ SECUREX_CHAIN_ID: '90210', SECUREX_RPC: 'http://x', SECUREX_REGISTRAR_KEY: '0xkey' });
    expect(tokenAdminKey(env)).toEqual({ key: '0xkey', devnetFallback: true });
  });
});

/**
 * Every machine-readable refusal this service sends must mean something to
 * the app that receives it.
 *
 * A `code` exists for one reason: so the client can DO something the message
 * alone cannot express -- run a ceremony, route to a different screen, stop
 * treating a 401 as a dead session. A code the client has never heard of is
 * a control the server enforces and the product cannot honour, which is the
 * fault that has now appeared three times in this codebase.
 *
 * Codes whose right handling really is "show the sentence" are listed below
 * with the reason, so the list is a decision rather than an oversight.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SERVER = join(__dirname, 'server.ts');
const WEB_SRC = join(__dirname, '..', '..', '..', 'apps', 'web', 'src');

/** Codes the client is deliberately not branching on, and why. */
const MESSAGE_IS_ENOUGH: Record<string, string> = {
  ALREADY_VERIFIED:
    'A 409 on re-submitting KYC. The sentence names the remedy (contact SettlX) '
    + 'and there is no screen to route to.',
  CUSTODIAN_READ_ONLY:
    'Delubac attempting a SettlX-only action. The UI already hides those '
    + 'controls by institution, so reaching this is a bug report, not a flow.',
  RPC_METHOD_REFUSED:
    'An admin or debug call sent to the SecureX gateway. The walkthrough only '
    + 'sends chain methods, so reaching this is a bug report, not a flow.',
  REASON_REQUIRED:
    'Opening a compliance record without a reason. The button stays disabled '
    + 'until one is typed, so the sentence is only for a client that skipped it.',
  INSPECTOR_FLOW_RETIRED:
    'A 410 on the retired in-house inspector routes. The app no longer calls them '
    + '(inspections are ordered through Outspection), so reaching this is a bug report, not a flow.',
  RESERVES_PASS_RUNNING:
    'A 409 when an operator presses "rotate now" while a reserves pass already '
    + 'runs on that rail. Nothing was done; the sentence says to try again once '
    + 'the pass ends, and there is no other screen to route to.',
  DEAL_FUND_MISMATCH:
    'A 409 at finalisation when the buyer\'s account was debited for this deal at one amount and the '
    + 'funding now needs another. Nothing more moved; the sentence says SettlX settles the difference '
    + 'by hand, which no screen of the app can do.',
  CURRENCY_RESERVED:
    'A 409 when an operator lists, moves or removes BTC as a fiat currency. BTC is the code of Bitcoin (the mBTC mirror); '
    + 'the sentence says so, nothing was changed, and there is no screen to route to.',
  RETURN_REFUSED:
    'A 409 when an operator returns a stuck Bitcoin payout to an account: there is no BTC ledger, nothing was read, '
    + 'minted or credited, and the sentence says to retry it instead (the retry button on the same row).',
  CURRENCY_NOT_SUPPORTED:
    'A 409 when BTC is asked for where it does not apply: a secure deal, a wire, a deployment with no Bitcoin rail, a loan, '
    + 'a back-to-back purchase, an inspection, a guaranty-fund top-up. The app does not offer BTC yet, and the sentence names what is not possible and why.',
  CURRENCY_CHAIN_MISMATCH:
    'A 409 when a deal is created in BTC on a USD chain, or in USD on Bitcoin. The app offers only the chains the engine '
    + 'lists for USD, so only a client of the API sends one; the sentence says which chain the currency does not go with.',
  CURRENCY_TOKEN_MISSING:
    'A 409 on any step of a deal whose mirror token cannot be resolved here (its rail is off, or its currency has no '
    + 'token). Nothing was done; the sentence says which currency, and only SettlX can put the rail back.',
  BTC_AMOUNT_TOO_SMALL:
    'A 409 when a BTC deal is created, accepted or part-funded with an amount it could owe someone under what Bitcoin can carry to them now. The '
    + 'sentence gives the amount, the least it must be and what makes it up; the remedy is another amount.',
  DEAL_CLOSED:
    'A 409 when a deposit is opened on a deal that is over. The app shows no deposit form then, so only a page left open '
    + 'or a client of the API sends one; nothing was opened, and the sentence says the deal is over.',
  VAULT_SHARE_NOT_PQ:
    'A 400 when a vault arrives with a recovery share not sealed with ML-KEM-768. The current app always seals, '
    + 'so only a stale cached bundle sends one; the sentence says to reload, which is the whole remedy.',
  VAULT_ACCOUNT_ADDRESS_MISSING:
    'A 400 when a vault arrives without its account address. The current app always sends it, so only a stale '
    + 'cached bundle does not; the sentence says to reload, which is the whole remedy.',
  // The six invite-by-email codes (COUNTERPARTY_NOT_INVITABLE, INVITE_*, ONLY_TRADERS_INVITE_BUYERS) are handled:
  // apps/web/src/invite-refusal.ts words each one in the reader's language.
};

function webClientSource(): string {
  // Everything the browser ships, so a code handled in a screen counts as
  // handled -- not only the ones handled in api.ts.
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name))
        : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []);
  return walk(WEB_SRC).map((f) => readFileSync(f, 'utf8')).join('\n');
}

/**
 * Codes reach the wire two ways: written as `code: 'X'` (server.ts, and any
 * helper module that writes a reply or a refusal: modes-guards.ts, deal-cancel.ts, fiat/desk.ts, inspections/,
 * securex/top-up.ts, securex/relay.ts, b2b/, loans/), or passed through from the platform
 * modes rules as `refusal.code`, whose values are the `ModeCode` union in
 * modes.ts. Both are collected, so a rule's code cannot hide behind a variable.
 */
const LITERAL_CODE_SOURCES = [
  SERVER, join(__dirname, 'modes-guards.ts'), join(__dirname, 'deal-cancel.ts'), join(__dirname, 'fiat', 'desk.ts'),
  join(__dirname, 'inspections', 'release-gate.ts'), join(__dirname, 'inspections', 'order-machine.ts'),
  join(__dirname, 'inspections', 'routes.ts'), join(__dirname, 'securex', 'top-up.ts'), join(__dirname, 'securex', 'relay.ts'),
  join(__dirname, 'b2b', 'refusals.ts'), join(__dirname, 'b2b', 'routes.ts'), join(__dirname, 'loans', 'funding-gate.ts'),
  join(__dirname, 'loans', 'routes.ts'), join(__dirname, 'loans', 'refusals.ts'), join(__dirname, 'loans', 'interest.ts'),
  join(__dirname, 'loans', 'store.ts'), join(__dirname, 'counterparties', 'invites.ts'),
  join(__dirname, 'counterparties', 'routes.ts'), join(__dirname, 'error-reply.ts'), join(__dirname, 'rails', 'bitcoin', 'minimum.ts'),
];
const MODES = join(__dirname, 'modes.ts');

function modeCodes(): string[] {
  const src = readFileSync(MODES, 'utf8');
  const union = /export type ModeCode =([^;]+);/.exec(src);
  if (!union) throw new Error('modes.ts no longer declares the ModeCode union');
  return [...union[1].matchAll(/'([A-Z][A-Z_]+)'/g)].map((m) => m[1]);
}

function codesSentByServer(): string[] {
  const literal = LITERAL_CODE_SOURCES.flatMap((f) =>
    [...readFileSync(f, 'utf8').matchAll(/\bcode: '([A-Z][A-Z_]+)'/g)].map((m) => m[1]));
  return [...new Set([...literal, ...modeCodes()])];
}

describe('server refusal codes and the client that receives them', () => {
  const codes = codesSentByServer();
  const client = webClientSource();

  it('finds the codes at all', () => {
    // Without this, a broken scrape makes every case below pass on nothing.
    expect(codes.length).toBeGreaterThanOrEqual(6);
    expect(codes).toContain('STEP_UP_REQUIRED');
    // And the platform modes rules, which reach the wire as `refusal.code`.
    expect(codes).toEqual(expect.arrayContaining(['RAIL_NOT_SHARED', 'WALLET_INVALID_FOR_CHAIN']));
  });

  it.each(codesSentByServer())('%s is handled by the app, or listed as message-only', (code) => {
    if (MESSAGE_IS_ENOUGH[code]) {
      // Recorded, not silent: the reason is the test.
      expect(MESSAGE_IS_ENOUGH[code].length).toBeGreaterThan(20);
      return;
    }
    expect(client).toContain(code);
  });

  it('the message-only list has not gone stale', () => {
    // An entry for a code the server no longer sends is an excuse left
    // lying around for whoever adds that name back.
    for (const code of Object.keys(MESSAGE_IS_ENOUGH)) {
      expect(codes).toContain(code);
    }
  });
});

/**
 * The app shell's blocking screens must not return above its hooks.
 *
 * Two conditions replace the whole shell -- a temporary password, and an
 * operator session that did not use a passkey. Returning on either from
 * above `useState`/`useEffect` means React renders a different number of
 * hooks once the condition flips, and throws. The password screen hid this
 * by reloading the page on success; the passkey one flips on any refused
 * request, with nothing to hide it.
 */
describe('App shell hook order', () => {
  const app = readFileSync(join(WEB_SRC, 'App.tsx'), 'utf8');
  const shell = (() => {
    const start = app.indexOf('function Shell()');
    expect(start).toBeGreaterThan(-1);
    return app.slice(start, app.indexOf('\nfunction ', start + 1));
  })();

  it('declares every hook before the first early return', () => {
    const firstReturn = Math.min(
      ...['if (webauthnRequired) {', 'if (session?.pwdTemp) {']
        .map((s) => shell.indexOf(s))
        .filter((i) => i > -1),
    );
    expect(firstReturn).toBeGreaterThan(0);

    // Named in the failure, so a break says WHICH hook moved below the
    // guard rather than just printing two offsets.
    const late: string[] = [];
    for (const hook of ['useState(', 'useEffect(', 'useTranslation(', 'useSession(']) {
      for (let at = shell.indexOf(hook); at > -1; at = shell.indexOf(hook, at + 1)) {
        if (at > firstReturn) late.push(hook);
      }
    }
    expect(late).toEqual([]);
  });
});

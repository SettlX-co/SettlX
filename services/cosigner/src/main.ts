import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { ethers } from 'ethers';
import { Address, rpc } from '@stellar/stellar-sdk';
import { loadConfig } from './config';
import { AuditLog } from './audit';
import { readEvmFacts, evmRefillSettled } from './evm';
import { readStellarFacts, rpcView, stellarRefillSettled, stellarTransferId } from './stellar';
import { startServer, type EvmSigner } from './server';
import { alert, checkPayout, evmTick, heartbeat, knownVaults, runMonitor, stellarTick, type Page } from './monitor';
import { MailSpool, mailStep, smtpSender } from './mail';
import { checkDecimals, checkStamp, startRead } from './start';
import type { Limits } from './policy';

/** The monitor's last finished block/ledger survives a restart, so nothing is paged twice or skipped. */
function cursor(path: string, start: number) {
  const saved = existsSync(path) ? Number(readFileSync(path, 'utf8').trim()) : NaN;
  return {
    lastDone: Number.isSafeInteger(saved) && saved >= start - 1 ? saved : start - 1,
    save: (n: number) => writeFileSync(path, String(n), { mode: 0o600 }),
  };
}

async function main() {
  const c = loadConfig();
  const audit = AuditLog.open(c.auditPath);
  // Each page is spooled for email first (on disk, so a webhook or SMTP outage loses none), then posted.
  const spool = c.mail ? MailSpool.open(`${c.auditPath}.mail-spool`) : null;
  const page: Page = async (text, urgent) => {
    spool?.add(text, urgent);
    await alert(c.webhook, text, urgent);
  };
  const mailPass = c.mail && spool
    ? mailStep(spool, smtpSender(c.mail), (text) => alert(c.webhook, text, true), c.mail.failGraceMs)
    : undefined;

  // Every configured EVM chain is checked at start as Sepolia always was, each against its own chain id and token.
  const chains: Array<{ e: (typeof c.evm)[number]; provider: ethers.JsonRpcProvider; payoutFeeBps: bigint; notices: string[] }> = [];
  for (const e of c.evm) {
    const provider = new ethers.JsonRpcProvider(e.rpc, undefined, { staticNetwork: true });
    // Every start-up read is bounded (RPC_TIMEOUT_MS): a hung endpoint fails the start rather than hanging it.
    const { chainId } = await startRead(provider.getNetwork(), `${e.names.label} getNetwork`);
    if (chainId !== e.chainId) throw new Error(`${e.names.prefix}_RPC is chain ${chainId}, not ${e.names.label}`);
    // Every limit and the alert threshold were converted with <PREFIX>_DECIMALS: it must be the token's.
    const erc20 = new ethers.Contract(e.token, ['function decimals() view returns (uint8)'], provider);
    await checkDecimals(`${e.names.prefix}_TOKEN`, `${e.names.prefix}_DECIMALS`, () => erc20.decimals() as Promise<bigint>, e.decimals);
    const payoutView = new ethers.Contract(e.hot, ['function token() view returns (address)',
      'function maxPayout() view returns (uint256)', 'function feeBps() view returns (uint16)'], provider);
    const checked = await checkPayout({
      token: () => payoutView.token() as Promise<string>,
      maxPayout: () => payoutView.maxPayout() as Promise<bigint>,
      feeBps: () => payoutView.feeBps() as Promise<bigint>,
    }, e.token, e.payoutAlertAbove, e.names);
    const notices: string[] = [];
    // Not fatal: the co-signer keeps signing; the chain's first pass pages it URGENT.
    if (checked.problem) { console.error(checked.problem); notices.push(checked.problem); }
    if (e.signing) {
      const f = new ethers.Contract(e.factory, ['function cosigner() view returns (address)', 'function cold() view returns (address)'], provider);
      await checkStamp(`${e.names.label} factory`, () => Promise.all([f.cosigner() as Promise<string>, f.cold() as Promise<string>]),
        e.signing.wallet.address, e.cold, page);
    }
    chains.push({ e, provider, payoutFeeBps: checked.feeBps, notices });
  }

  const stellar = c.stellar;
  const soroban = stellar ? new rpc.Server(stellar.rpc) : null;
  const view = stellar && soroban ? rpcView(soroban, stellar.passphrase) : null;
  if (stellar && soroban && view) {
    // Same idea as the EVM chain-id check: signatures are bound to the passphrase, and facts must come from that network.
    const { passphrase } = await startRead(soroban.getNetwork(), 'Stellar getNetwork');
    if (passphrase !== stellar.passphrase) throw new Error(`STELLAR_RPC serves "${passphrase}", not STELLAR_PASSPHRASE "${stellar.passphrase}"`);
    await checkDecimals('STELLAR_ASSET_CONTRACT', 'STELLAR_DECIMALS', () => view(stellar.asset, 'decimals', []), stellar.decimals);
    if (stellar.signing) {
      await checkStamp('Stellar registry', async () => (await view(stellar.registry, 'keys', [])) as [string, string],
        stellar.signing.keypair.publicKey(), stellar.cold, page);
    }
  }
  const latestLedger = async () => (await soroban!.getLatestLedger()).sequence;

  if (c.signer) {
    const xSign = stellar?.signing;
    const limits: Record<string, Limits> = {};
    const evmChains: Record<string, EvmSigner> = {};
    for (const { e, provider } of chains) {
      const s = e.signing;
      if (!s) continue;
      limits[e.network] = s.limits;
      evmChains[e.network] = {
        chainId: e.chainId, wallet: s.wallet,
        facts: (vault, to) => readEvmFacts(provider,
          { registry: e.registry, token: e.token, hot: e.hot, cold: e.cold, me: s.wallet.address,
            nextCosigner: s.nextCosigner, nextCold: s.nextCold }, vault, to),
        settled: (vault, id) => evmRefillSettled(provider, vault, id),
      };
    }
    if (xSign) limits['stellar-testnet'] = xSign.limits;
    await startServer({
      hmacKey: c.signer.hmacKey, audit, now: () => Date.now(),
      limits,
      evm: null,
      evmChains,
      stellar: stellar && xSign && view ? {
        keypair: xSign.keypair, passphrase: stellar.passphrase,
        facts: (vault, to) => readStellarFacts(view,
          { registry: stellar.registry, asset: stellar.asset, hot: stellar.hot, cold: stellar.cold, me: xSign.keypair.publicKey(),
            nextCosigner: xSign.nextCosigner, nextCold: xSign.nextCold }, vault, to),
        transferId: (vault, to, amount, saltHex) => stellarTransferId(view, vault, to, amount, saltHex),
        settled: (vault, id, validUntil) => stellarRefillSettled(view, latestLedger, vault, id, validUntil),
        latestLedger,
      } : null,
    }, c.signer.listen.port, c.signer.listen.host);
    console.log(`cosigner listening on ${c.signer.listen.host}:${c.signer.listen.port}`);
    // A rotation to the next co-signer is a custody change: say so at every start.
    for (const { e } of chains) {
      const x = e.signing;
      if (x?.nextCosigner) console.log(`${e.names.label}: also signs ROTATIONs into vaults of the next co-signer ${x.nextCosigner} / cold ${x.nextCold ?? 'unchanged'}`);
    }
    if (xSign?.nextCosigner) console.log(`Stellar: also signs ROTATIONs into vaults of the next co-signer ${xSign.nextCosigner} / cold ${xSign.nextCold ?? 'unchanged'}`);
  } else {
    console.log('watch-only monitor: no keys, no listener');
  }

  const ticks: (() => Promise<boolean>)[] = [];
  const watched: string[] = [];
  for (const { e, provider, payoutFeeBps, notices } of chains) {
    const k = cursor(`${c.auditPath}.${e.fileTag}-cursor`, e.startBlock);
    // The vaults whose logs are read: kept beside the cursor, caught up from the start block when missing.
    const vaults = knownVaults(`${c.auditPath}.${e.fileTag}-vaults`, e.registry, e.factory, e.startBlock, e.names.label);
    watched.push(`${e.names.label} from block ${k.lastDone + 1} (${vaults.addresses.size} known vaults, listed up to block ${vaults.syncedTo})`);
    ticks.push(evmTick(provider, {
      registry: e.registry, factory: e.factory, vaults,
      payout: e.hot, escrow: e.escrow, token: e.token, payoutAlertAbove: e.payoutAlertAbove, payoutFeeBps,
      watchOnly: c.watchOnly, network: e.network, names: e.names, span: e.span,
    }, audit, page, k.lastDone, k.save, c.stallMs, notices, c.maxHeadAgeSecs, c.pollFailGraceMs));
  }
  if (stellar && soroban && view) {
    const k = cursor(`${c.auditPath}.stellar-cursor`, stellar.startLedger);
    watched.push(`Stellar from ledger ${k.lastDone + 1}`);
    ticks.push(stellarTick(soroban, {
      registry: stellar.registry, asset: stellar.asset, hot: stellar.hot, watchOnly: c.watchOnly,
      fromRegistry: async (contract) => (await view(stellar.registry, 'from_registry', [new Address(contract).toScVal()])) === true,
    }, audit, page, k.lastDone, k.save, c.stallMs, c.maxHeadAgeSecs, c.pollFailGraceMs));
  }
  console.log(`monitor${c.watchOnly ? ' (watch-only)' : ''} watching ${watched.join(', ')}${c.heartbeat ? '' : '; no heartbeat (COSIGNER_DEV_NO_HEARTBEAT=1)'}`
    + (c.mail ? `; emailing every page to ${c.mail.to.join(', ')}${spool!.size ? ` (${spool!.size} left from the last run)` : ''}` : '; no email (COSIGNER_DEV_NO_EMAIL=1)'));
  // A restart of the custody co-signer is itself worth a look, and the first email proves the mail path works.
  try {
    await page(`Co-signer ${c.watchOnly ? 'watch-only monitor ' : ''}started on ${hostname()}: watching ${watched.join(', ')}`, false);
  } catch (e) {
    console.error('start page not delivered:', e instanceof Error ? e.message : e);
  }
  void runMonitor(ticks, () => heartbeat(c.heartbeat), undefined, mailPass);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

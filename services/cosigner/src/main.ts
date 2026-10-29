import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Address, rpc } from '@stellar/stellar-sdk';
import { loadConfig } from './config';
import { AuditLog } from './audit';
import { readEvmFacts, evmRefillSettled } from './evm';
import { readStellarFacts, rpcView, stellarRefillSettled, stellarTransferId } from './stellar';
import { startServer } from './server';
import { alert, checkPayout, evmTick, heartbeat, runMonitor, stellarTick, type Page } from './monitor';

const SEPOLIA_CHAIN_ID = 11155111n;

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
  const page: Page = (text, urgent) => alert(c.webhook, text, urgent);

  const sepolia = c.sepolia;
  let payoutFeeBps = 0n;
  const sepoliaNotices: string[] = [];
  const provider = sepolia ? new ethers.JsonRpcProvider(sepolia.rpc, undefined, { staticNetwork: true }) : null;
  if (sepolia && provider) {
    const { chainId } = await provider.getNetwork();
    if (chainId !== SEPOLIA_CHAIN_ID) throw new Error(`SEPOLIA_RPC is chain ${chainId}, not Sepolia`);
    const payoutView = new ethers.Contract(sepolia.hot, ['function token() view returns (address)',
      'function maxPayout() view returns (uint256)', 'function feeBps() view returns (uint16)'], provider);
    const checked = await checkPayout({
      token: () => payoutView.token() as Promise<string>,
      maxPayout: () => payoutView.maxPayout() as Promise<bigint>,
      feeBps: () => payoutView.feeBps() as Promise<bigint>,
    }, sepolia.token, sepolia.payoutAlertAbove);
    payoutFeeBps = checked.feeBps;
    // Not fatal: the co-signer keeps signing; the first Sepolia pass pages it URGENT.
    if (checked.problem) { console.error(checked.problem); sepoliaNotices.push(checked.problem); }
    if (sepolia.signing) {
      const me = sepolia.signing.wallet.address;
      const f = new ethers.Contract(sepolia.factory, ['function cosigner() view returns (address)', 'function cold() view returns (address)'], provider);
      const [onChainCosigner, onChainCold] = await Promise.all([f.cosigner() as Promise<string>, f.cold() as Promise<string>]);
      if (onChainCosigner !== me || onChainCold !== sepolia.cold) {
        await page(`Sepolia factory stamps cosigner ${onChainCosigner} / cold ${onChainCold}, this co-signer is ${me} / cold ${sepolia.cold}`, true);
      }
    }
  }

  const stellar = c.stellar;
  const soroban = stellar ? new rpc.Server(stellar.rpc) : null;
  const view = stellar && soroban ? rpcView(soroban, stellar.passphrase) : null;
  if (stellar && soroban && view) {
    // Same idea as the EVM chain-id check: signatures are bound to the passphrase, and facts must come from that network.
    const { passphrase } = await soroban.getNetwork();
    if (passphrase !== stellar.passphrase) throw new Error(`STELLAR_RPC serves "${passphrase}", not STELLAR_PASSPHRASE "${stellar.passphrase}"`);
    if (stellar.signing) {
      const me = stellar.signing.keypair.publicKey();
      const [onChainCosigner, onChainCold] = (await view(stellar.registry, 'keys', [])) as [string, string];
      if (onChainCosigner !== me || onChainCold !== stellar.cold) {
        await page(`Stellar registry stamps cosigner ${onChainCosigner} / cold ${onChainCold}, this co-signer is ${me} / cold ${stellar.cold}`, true);
      }
    }
  }
  const latestLedger = async () => (await soroban!.getLatestLedger()).sequence;

  if (c.signer) {
    const sSign = sepolia?.signing;
    const xSign = stellar?.signing;
    await startServer({
      hmacKey: c.signer.hmacKey, audit, now: () => Date.now(),
      limits: { ...(sSign ? { 'ethereum-sepolia': sSign.limits } : {}), ...(xSign ? { 'stellar-testnet': xSign.limits } : {}) },
      evm: sepolia && sSign && provider ? {
        chainId: SEPOLIA_CHAIN_ID, wallet: sSign.wallet,
        facts: (vault, to) => readEvmFacts(provider,
          { registry: sepolia.registry, token: sepolia.token, hot: sepolia.hot, cold: sepolia.cold, me: sSign.wallet.address,
            nextCosigner: sSign.nextCosigner, nextCold: sSign.nextCold }, vault, to),
        settled: (vault, id) => evmRefillSettled(provider, vault, id),
      } : null,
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
    for (const [chain, x] of [['Sepolia', sSign], ['Stellar', xSign]] as const) {
      if (x?.nextCosigner) console.log(`${chain}: also signs ROTATIONs into vaults of the next co-signer ${x.nextCosigner} / cold ${x.nextCold ?? 'unchanged'}`);
    }
  } else {
    console.log('watch-only monitor: no keys, no listener');
  }

  const ticks: (() => Promise<boolean>)[] = [];
  const watched: string[] = [];
  if (sepolia && provider) {
    const reg = new ethers.Contract(sepolia.registry, ['function factoryBuilt(address) view returns (bool)'], provider);
    const k = cursor(`${c.auditPath}.sepolia-cursor`, sepolia.startBlock);
    watched.push(`Sepolia from block ${k.lastDone + 1}`);
    ticks.push(evmTick(provider, {
      registry: sepolia.registry, factory: sepolia.factory, factoryBuilt: (a) => reg.factoryBuilt(a) as Promise<boolean>,
      payout: sepolia.hot, escrow: sepolia.escrow, token: sepolia.token, payoutAlertAbove: sepolia.payoutAlertAbove, payoutFeeBps,
      watchOnly: c.watchOnly,
    }, audit, page, k.lastDone, k.save, c.stallMs, sepoliaNotices));
  }
  if (stellar && soroban && view) {
    const k = cursor(`${c.auditPath}.stellar-cursor`, stellar.startLedger);
    watched.push(`Stellar from ledger ${k.lastDone + 1}`);
    ticks.push(stellarTick(soroban, {
      registry: stellar.registry, watchOnly: c.watchOnly,
      fromRegistry: async (contract) => (await view(stellar.registry, 'from_registry', [new Address(contract).toScVal()])) === true,
    }, audit, page, k.lastDone, k.save, c.stallMs));
  }
  console.log(`monitor${c.watchOnly ? ' (watch-only)' : ''} watching ${watched.join(', ')}${c.heartbeat ? '' : '; no heartbeat (COSIGNER_DEV_NO_HEARTBEAT=1)'}`);
  void runMonitor(ticks, () => heartbeat(c.heartbeat));
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

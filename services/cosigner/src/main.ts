import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Address, rpc } from '@stellar/stellar-sdk';
import { loadConfig } from './config';
import { AuditLog } from './audit';
import { readEvmFacts, evmRefillSettled } from './evm';
import { readStellarFacts, rpcView, stellarRefillSettled, stellarTransferId } from './stellar';
import { startServer } from './server';
import { alert, watchEvm, watchStellar, type Page } from './monitor';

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
  const provider = sepolia ? new ethers.JsonRpcProvider(sepolia.rpc, undefined, { staticNetwork: true }) : null;
  if (sepolia && provider) {
    const { chainId } = await provider.getNetwork();
    if (chainId !== SEPOLIA_CHAIN_ID) throw new Error(`SEPOLIA_RPC is chain ${chainId}, not Sepolia`);
    const f = new ethers.Contract(sepolia.factory, ['function cosigner() view returns (address)', 'function cold() view returns (address)'], provider);
    const [onChainCosigner, onChainCold] = await Promise.all([f.cosigner() as Promise<string>, f.cold() as Promise<string>]);
    if (onChainCosigner !== sepolia.wallet.address || onChainCold !== sepolia.cold) {
      await page(`Sepolia factory stamps cosigner ${onChainCosigner} / cold ${onChainCold}, this co-signer is ${sepolia.wallet.address} / cold ${sepolia.cold}`, true);
    }
  }

  const stellar = c.stellar;
  const soroban = stellar ? new rpc.Server(stellar.rpc) : null;
  const view = stellar && soroban ? rpcView(soroban, stellar.passphrase) : null;
  if (stellar && soroban && view) {
    // Same idea as the EVM chain-id check: signatures are bound to the passphrase, and facts must come from that network.
    const { passphrase } = await soroban.getNetwork();
    if (passphrase !== stellar.passphrase) throw new Error(`STELLAR_RPC serves "${passphrase}", not STELLAR_PASSPHRASE "${stellar.passphrase}"`);
    const [onChainCosigner, onChainCold] = (await view(stellar.registry, 'keys', [])) as [string, string];
    if (onChainCosigner !== stellar.keypair.publicKey() || onChainCold !== stellar.cold) {
      await page(`Stellar registry stamps cosigner ${onChainCosigner} / cold ${onChainCold}, this co-signer is ${stellar.keypair.publicKey()} / cold ${stellar.cold}`, true);
    }
  }
  const latestLedger = async () => (await soroban!.getLatestLedger()).sequence;

  await startServer({
    hmacKey: c.hmacKey, audit, now: () => Date.now(),
    limits: { ...(sepolia ? { 'ethereum-sepolia': sepolia.limits } : {}), ...(stellar ? { 'stellar-testnet': stellar.limits } : {}) },
    evm: sepolia && provider ? {
      chainId: SEPOLIA_CHAIN_ID, wallet: sepolia.wallet,
      facts: (vault, to) => readEvmFacts(provider,
        { registry: sepolia.registry, token: sepolia.token, hot: sepolia.hot, cold: sepolia.cold, me: sepolia.wallet.address }, vault, to),
      settled: (vault, id) => evmRefillSettled(provider, vault, id),
    } : null,
    stellar: stellar && view ? {
      keypair: stellar.keypair, passphrase: stellar.passphrase,
      facts: (vault, to) => readStellarFacts(view,
        { registry: stellar.registry, asset: stellar.asset, hot: stellar.hot, cold: stellar.cold, me: stellar.keypair.publicKey() }, vault, to),
      transferId: (vault, to, amount, saltHex) => stellarTransferId(view, vault, to, amount, saltHex),
      settled: (vault, id, validUntil) => stellarRefillSettled(view, latestLedger, vault, id, validUntil),
      latestLedger,
    } : null,
  }, c.listen.port, c.listen.host);
  console.log(`cosigner listening on ${c.listen.host}:${c.listen.port}`);

  if (sepolia && provider) {
    const reg = new ethers.Contract(sepolia.registry, ['function factoryBuilt(address) view returns (bool)'], provider);
    const k = cursor(`${c.auditPath}.sepolia-cursor`, sepolia.startBlock);
    void watchEvm(provider, { registry: sepolia.registry, factory: sepolia.factory, factoryBuilt: (a) => reg.factoryBuilt(a) as Promise<boolean> },
      audit, page, k.lastDone, k.save, c.stallMs);
  }
  if (stellar && soroban && view) {
    const k = cursor(`${c.auditPath}.stellar-cursor`, stellar.startLedger);
    void watchStellar(soroban, {
      registry: stellar.registry,
      fromRegistry: async (contract) => (await view(stellar.registry, 'from_registry', [new Address(contract).toScVal()])) === true,
    }, audit, page, k.lastDone, k.save, c.stallMs);
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

import 'dotenv/config';
import postgres from 'postgres';
import { rpc, xdr, Address, Contract } from '@stellar/stellar-sdk';
import { keys, decryptField } from './crypto';
import { secretOrUndefined } from './secrets';

/**
 * Which WASM is each live escrow instance actually running?
 *
 * Contract instances are immutable and bound to the WASM hash they were created
 * with, so changing ESCROW_WASM_HASH only affects deals provisioned afterwards.
 * This resolves each deal's contract on-chain and classifies it, because the
 * database cannot answer the question — it records the contract id, not the
 * code behind it.
 *
 * Read-only. No keys are used beyond decrypting the deal reference for display.
 */

const KNOWN: Record<string, { label: string; safe: boolean; note: string }> = {
  ad92066b5014cf1aff5995e0a6241b4cf04f6d9532299db880266335694b9504: {
    label: 'v0 (2026-06-09)',
    safe: false,
    note: 'verify_threshold counts DUPLICATES: approvers [s1,s1] satisfies "2-of-3", so one signer can release or refund alone. Also a race-able init() and no absolute timelock cap.',
  },
  '07740a2c90b37a5e862c419a35a293de8d235ceec582ded56235bed49a1ebc6b': {
    label: 'v1 (security fixes)',
    safe: true,
    note: 'Distinct-approver counting, real constructor, absolute lifetime cap. No in-contract buffer.',
  },
  '1c25d97d5235580a5bbcf7b3a1bb57ffce69b417cfb3fa515d617cc94bb3058b': {
    label: 'v2 (in-contract buffer)',
    safe: true,
    note: 'v1 plus buffer_total / platform_fee, pay_third_party requiring the buyer signature, single-use payout refs.',
  },
};

async function wasmHashOf(server: rpc.Server, contractId: string): Promise<string | null> {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const res = await server.getLedgerEntries(key);
  const entry = res.entries?.[0];
  if (!entry) return null;
  const instance = entry.val.contractData().val().instance();
  const exec = instance.executable();
  if (exec.switch().name !== 'contractExecutableWasm') return null;
  return Buffer.from(exec.wasmHash()).toString('hex');
}

async function main() {
  const url = secretOrUndefined('DATABASE_URL');
  const rpcUrl = process.env.SOROBAN_RPC_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  if (!rpcUrl) throw new Error('SOROBAN_RPC_URL is not set');

  const configured = process.env.ESCROW_WASM_HASH ?? '(unset)';
  console.log(`configured ESCROW_WASM_HASH: ${configured}`);
  console.log(`  -> ${KNOWN[configured]?.label ?? 'UNKNOWN BUILD'}\n`);

  const sql = postgres(url, { max: 1, onnotice: () => {} });
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  const counts = new Map<string, number>();

  try {
    const rows = await sql<{ id: string; reference: string | null; escrow_contract_id: string; state: string }[]>`
      select id, reference, escrow_contract_id, state
      from deals where escrow_contract_id is not null order by created_at`;

    if (!rows.length) {
      console.log('No deals have a provisioned escrow contract.');
      return;
    }

    console.log(`${rows.length} deal(s) with a provisioned escrow:\n`);
    for (const r of rows) {
      const ref = await decryptField(
        keys(),
        { scope: { kind: 'deal', id: r.id }, table: 'deals', column: 'reference', rowId: r.id },
        r.reference,
      ).catch(() => null);

      const hash = await wasmHashOf(server, r.escrow_contract_id).catch(() => null);
      const known = hash ? KNOWN[hash] : undefined;
      const verdict = !hash ? 'UNREACHABLE' : known ? (known.safe ? 'ok  ' : 'VULN') : 'UNKNOWN';
      counts.set(verdict, (counts.get(verdict) ?? 0) + 1);

      console.log(`  ${verdict}  ${(ref ?? r.id).padEnd(22)} ${r.state.padEnd(16)} ${known?.label ?? hash ?? '-'}`);
    }

    console.log('\nsummary:');
    for (const [k, v] of counts) console.log(`  ${k.trim()}: ${v}`);

    const vulnerable = counts.get('VULN') ?? 0;
    if (vulnerable > 0) {
      console.log(
        `\n=> ${vulnerable} escrow(s) run ${KNOWN.ad92066b5014cf1aff5995e0a6241b4cf04f6d9532299db880266335694b9504.label}.\n` +
        `   ${KNOWN.ad92066b5014cf1aff5995e0a6241b4cf04f6d9532299db880266335694b9504.note}\n` +
        '   Contract instances are IMMUTABLE — these cannot be upgraded. Wind them\n' +
        '   down (release or refund to completion) rather than leaving them open.\n' +
        '   Updating ESCROW_WASM_HASH only affects deals provisioned from now on.',
      );
      process.exitCode = 1;
    }
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });

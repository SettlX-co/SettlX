/**
 * Reading my SecureX balance.
 *
 * Through the platform, not the chain: the SecureX node is reachable by the
 * platform alone, so no browser reads the ledger. The server answers for the
 * caller's own wallet and nothing else (GET /v1/securex/my-balance).
 */
import { api } from './api';

export async function securexBalance(_address: string): Promise<Array<{ code: string; balance: string }>> {
  return api.securexMyBalance();
}

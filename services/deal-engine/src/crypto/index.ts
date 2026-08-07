import { LocalKeyService, type KeyService } from './key-service';

export * from './key-service';
export * from './field-crypto';
export * from './password';
export * from './schema-map';

let instance: KeyService | null = null;

/**
 * Process-wide key service.
 *
 * Resolved lazily so that importing a module which touches crypto does not
 * force every script (seeds, one-off tooling, tests) to have DATA_ROOT_KEY set
 * — only code paths that actually encrypt or verify pay that cost.
 *
 * PRODUCTION: replace LocalKeyService with a KMS/HSM-backed implementation via
 * `setKeyService` at boot, so the root key never enters application memory.
 */
export function keys(): KeyService {
  if (!instance) instance = LocalKeyService.fromEnv();
  return instance;
}

export function setKeyService(svc: KeyService): void {
  instance = svc;
}

/** Test/CI hook — forces the next `keys()` call to re-read the environment. */
export function resetKeyService(): void {
  instance = null;
}

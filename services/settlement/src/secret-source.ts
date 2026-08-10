/**
 * Where this package obtains configuration values, secrets included.
 *
 * Defaults to `process.env`, which is what every call site did directly before.
 * The host application installs its own resolver at boot — see
 * services/deal-engine/src/secrets.ts — so Stellar signing keys can come from a
 * secrets file or a vault command instead of the process environment, without
 * this package taking a dependency on how that is done.
 *
 * A single indirection rather than an interface: the whole contract is
 * "name in, value or undefined out", and anything larger would need every
 * signing path to become async, which is not a change to make lightly in code
 * that moves money.
 */

export type SecretResolver = (name: string) => string | undefined;

let resolver: SecretResolver = (name) => process.env[name];

/** Called once, at application boot, before anything signs. */
export function setSecretResolver(fn: SecretResolver): void {
  resolver = fn;
}

export function lookup(name: string): string | undefined {
  return resolver(name);
}

export function required(name: string): string {
  const v = lookup(name);
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

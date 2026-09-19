/**
 * Per-deal signing keys, derived from a passphrase.
 *
 * The model is SettlX's own and predates SecureX: a keypair per (user, deal),
 * derived deterministically in the browser from a passphrase plus a deal-scoped
 * salt, with only the public half ever registered. `signing_keys` in
 * `deal-engine` is already shaped for it — one row per `(subject_id, deal_id)`,
 * `deal_id` null meaning an account-level key.
 *
 * What changed for SecureX is the curve, and only the curve.
 *
 * `apps/web/src/signing.ts` derived **Ed25519**. `DealEscrow.sol` verifies
 * counterparty approvals with `ECDSA.recover` over an EIP-712 digest, which is
 * **secp256k1**, and there is no adapter between the two — an Ed25519 signature
 * cannot be recovered to an Ethereum address, so a deal approved with one can
 * never be released. Same PBKDF2, same iteration count, same salt convention,
 * same "the private key never leaves the browser": a different curve at the end.
 *
 * ## The passphrase is the key
 *
 * Every deal key of a user follows from this one string. It is therefore **not
 * the login password** and must never be sent to the server: `deal-engine` sees
 * the login password at every sign-in, and if the two were the same secret the
 * platform could derive every key of every user and the escrow's 2-of-3 would
 * be decoration. Nothing in the code below can enforce that — it takes a
 * passphrase and cannot know where it came from — so it is stated here, and the
 * caller in `apps/web` is where it has to hold.
 *
 * MPC is not in this path. The 2-of-3 threshold scheme is the **recovery**
 * mechanism for a forgotten passphrase, not the everyday signing mechanism.
 */

const PBKDF2_ITERS = 210_000;
const SEED_BITS = 256;

/** The order of the secp256k1 group. A private key is a scalar in [1, n-1]. */
const SECP256K1_N = BigInt(
  "0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",
);

/** `settlx:deal:<dealId>` — the salt for a key that signs one deal and nothing else. */
export function dealSalt(dealId: string): string {
  return `settlx:deal:${dealId}`;
}

/** `settlx:account:<userId>` — the salt for a key not scoped to any one deal. */
export function accountSalt(userId: string): string {
  return `settlx:account:${userId}`;
}

/**
 * Is a 32-byte string a usable secp256k1 private key?
 *
 * Exported because it is the interesting half of `derivePrivateKey` and the
 * only half that can be tested against the values that matter: PBKDF2 will not
 * produce zero or an out-of-range scalar on demand, so a test that could only
 * go through PBKDF2 could never reach either branch.
 */
export function isValidScalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  const v = BigInt(`0x${hex}`);
  return v > 0n && v < SECP256K1_N;
}

/**
 * The derivation, with the counter that makes it total.
 *
 * A raw 256-bit PBKDF2 output is a valid secp256k1 scalar with probability
 * about 1 - 2^-128, so the other branch will not be taken in the lifetime of
 * this software. It is still written, because the alternative is a derivation
 * that is a pure function *almost* always and throws the rest of the time — and
 * the user whose passphrase happened to land there would be permanently unable
 * to open their deal, with nothing to reproduce and no way to tell them why.
 *
 * Re-deriving with an incremented counter appended to the salt is BIP-32's
 * answer to the same problem (BIP-32 §"Private parent key -> private child
 * key"), and it keeps the result deterministic: the same passphrase and salt
 * always reach the same key, counter or not.
 *
 * `pbkdf2` is injected rather than imported so that this file has no opinion
 * about WebCrypto versus `node:crypto`, and so a test can drive the counter
 * branch with a stub. It must return exactly 32 bytes.
 */
export type Pbkdf2 = (
  passphrase: string,
  salt: string,
  iterations: number,
  bits: number,
) => Promise<Uint8Array>;

export async function derivePrivateKey(
  pbkdf2: Pbkdf2,
  passphrase: string,
  salt: string,
): Promise<Uint8Array> {
  for (let counter = 0; counter < 256; counter++) {
    // Counter 0 uses the bare salt, so the overwhelmingly common case derives
    // from exactly the documented string and a vector can be written by hand.
    const attemptSalt = counter === 0 ? salt : `${salt}:${counter}`;
    const seed = await pbkdf2(passphrase, attemptSalt, PBKDF2_ITERS, SEED_BITS);
    if (seed.length !== 32) {
      throw new Error(
        `the injected pbkdf2 returned ${seed.length} bytes, not 32; a private key ` +
          `derived from anything else is not the key this salt names`,
      );
    }
    if (isValidScalar(seed)) return seed;
  }
  // Unreachable short of a broken pbkdf2. Throwing beats returning something.
  throw new Error(
    "no valid secp256k1 scalar after 256 derivations, which means the injected " +
      "pbkdf2 is not behaving like a PRF rather than that you were unlucky",
  );
}

/** Lowercase `0x`-prefixed hex, the form `ethers.Wallet` takes. */
export function toHex(bytes: Uint8Array): string {
  let out = "0x";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * WebCrypto PBKDF2, for both a browser and Node 20+.
 *
 * `globalThis.crypto.subtle` is absent — not degraded, absent — on a page
 * served over plain HTTP. A caller that reaches this in a browser and gets
 * `undefined` has a deployment problem, not a compatibility problem, so say so
 * rather than failing on a property access.
 */
export const webcryptoPbkdf2: Pbkdf2 = async (passphrase, salt, iterations, bits) => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "crypto.subtle is unavailable. In a browser it exists only in a secure " +
        "context, so this page is being served over plain HTTP; serve it over HTTPS.",
    );
  }
  const enc = new TextEncoder();
  const base = await subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bitsOut = await subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations, hash: "SHA-256" },
    base,
    bits,
  );
  return new Uint8Array(bitsOut);
};

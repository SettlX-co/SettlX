/**
 * Why the Bitcoin rail is kept off although it is configured (boot.ts), or null. Read by adapter.ts currentBitcoinRuntime,
 * so a held rail is not configured for anyone: not offered, not read, not paid from. Apart, so neither loads the other.
 */
let held: string | null = null;
export const holdBitcoinRail = (why: string | null): void => { held = why; };
export const bitcoinRailHeld = (): string | null => held;

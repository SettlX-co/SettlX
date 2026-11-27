module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],

  // otplib v13 depends on @scure/base and @noble/*, which ship ESM only. Jest
  // runs CJS here, and by default it does not transform anything under
  // node_modules — so importing otplib fails at parse time on `export const`.
  //
  // Allow-list those packages for transformation instead of mocking otplib in
  // every test: mocking would mean the TOTP wiring is never actually exercised,
  // which is the one thing worth testing about it.
  //
  // pnpm nests: node_modules/.pnpm/@scure+base@2.3.0/node_modules/@scure/base/…
  // so "node_modules" appears TWICE in one path. A lookahead anchored right
  // after the first occurrence still matches at the second, which silently
  // re-ignores the file — the reason a narrower pattern here did nothing.
  // Scanning the rest of the path with `.*` avoids that, and the character
  // class covers Windows backslash separators.
  //
  // @stellar/stellar-sdk (rails/soroban.ts) adds uint8array-extras, ESM only too.
  // The Bitcoin rail's @scure/btc-signer, @scure/bip32 and @scure/bip39 are ESM only, and
  // btc-signer's micro-packed with them (its @scure and @noble parts are covered above).
  transformIgnorePatterns: [
    'node_modules[/\\\\](?!.*(otplib|@otplib|@scure|@noble|micro-packed|mrz|uint8array-extras))',
  ],

  transform: {
    '^.+\\.tsx?$': ['ts-jest', {}],
    // The allow-listed ESM dependencies above still need converting to CJS.
    '^.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'commonjs' } }],
  },
};

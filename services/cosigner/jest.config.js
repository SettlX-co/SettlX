module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  // @stellar/stellar-sdk pulls in @noble/*, @scure/* and uint8array-extras, which ship ESM only;
  // Jest runs CJS and by default transforms nothing under node_modules.
  // Same allow-list as services/deal-engine/jest.config.js (see the comment
  // there on why the pattern scans the whole pnpm path).
  transformIgnorePatterns: ['node_modules[/\\\\](?!.*(@scure|@noble|uint8array-extras))'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {}],
    '^.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'commonjs' } }],
  },
};

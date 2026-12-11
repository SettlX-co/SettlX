module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  // @noble/post-quantum ships ESM only; jest runs CJS here. Same allow-list shape as services/deal-engine/jest.config.js
  // (pnpm nests node_modules twice in one path, hence `.*`).
  transformIgnorePatterns: ['node_modules[/\\\\](?!.*(@noble))'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {}],
    '^.+\\.js$': ['ts-jest', { tsconfig: { allowJs: true, module: 'commonjs' } }],
  },
};

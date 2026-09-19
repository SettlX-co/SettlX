module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/test'],
  // These are integration tests against a live node, and the adapter itself
  // may now spend 40s on a receipt deadline plus one resend before it gives
  // up. A six-transaction flow therefore has a legitimate worst case well
  // past the 5s default, and past 180s too -- which is what a run that ended
  // in "Exceeded timeout" was actually reporting.
  testTimeout: 420_000,

};

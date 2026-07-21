export class IllegalTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalTransitionError';
  }
}

export class ComplianceRequiredError extends Error {
  constructor(message = 'Compliance checks must pass before this action') {
    super(message);
    this.name = 'ComplianceRequiredError';
  }
}

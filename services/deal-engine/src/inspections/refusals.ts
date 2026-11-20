/**
 * A refusal from the inspection order machine or its routes: the HTTP
 * status, the code when the app answers it in its own words
 * (apps/web/src/inspection-refusal.ts), and the sentence. Refusals only the
 * SettlX operator meets carry no code: the operator reads the sentence.
 */
export class InspectionRefused extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(r: { status: number; code?: string; message: string }) {
    super(r.message);
    this.name = 'InspectionRefused';
    this.status = r.status;
    this.code = r.code;
  }
}

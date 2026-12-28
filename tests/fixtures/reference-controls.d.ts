// The verifier receives a Playwright handle. The fixture owns the promises.
export type ReferenceControls = {
  select(version: string, withReference?: boolean): void;
  respond(index: number, text: string | null, fails: boolean): void;
  readonly readCount: number;
  readonly copies: readonly string[];
};

export const IDENTITY_DIAGNOSTICS_PATH = "/api/gea-html/identity/diagnostics";
export const IDENTITY_DIAGNOSTICS_BATCH_LIMIT = 16;

export type IdentityFailureDiagnostic = Readonly<{
  code: string;
  observedAt: number;
  consecutiveFailures: number;
  warningVisible: boolean;
}>;

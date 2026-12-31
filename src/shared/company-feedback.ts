export const companyFeedbackPath = "/api/gea/session-feedback";

export type CompanyFeedbackResult =
  | { ok: true; value: { reportId: string; receivedAt: string } }
  | { ok: false; error: { code: string; message: string } };

export function isFeedbackReceipt(
  value: unknown,
): value is { reportId: string; receivedAt: string } {
  return (
    !!value &&
    typeof value === "object" &&
    "reportId" in value &&
    typeof value.reportId === "string" &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value.reportId) &&
    "receivedAt" in value &&
    typeof value.receivedAt === "string" &&
    Number.isFinite(Date.parse(value.receivedAt))
  );
}

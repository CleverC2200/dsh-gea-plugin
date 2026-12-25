import { responseHeadersReceived, type AttemptInit } from "./http-attempt.ts";
import { GeaSqlError } from "../html-sql.ts";

const firstHeaderWaitMs = 6000;
const recoveryMs = 60000;
const recoveryUntil = new WeakMap<AbortSignal, number>();
const processReads = new Set([
  "budget-company.calculation.summary",
  "budget-skus.detail",
  "facts.report.calculation.atomic",
  "facts.report.calculation.months",
]);

export function mpsQueryFetch(
  send: typeof fetch,
  identity: AbortSignal,
  queryId?: string,
): typeof fetch {
  if (
    !queryId ||
    !processReads.has(queryId) ||
    process.env.GEA_SQL_QUERY_TIMEOUT_SECONDS ||
    process.env.GEA_SQL_REQUEST_TIMEOUT_SECONDS
  )
    return send;

  return async (input, init) => {
    const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    identity.throwIfAborted();
    caller?.throwIfAborted();
    if ((recoveryUntil.get(identity) ?? 0) > Date.now()) return send(input, init);
    const deadline = new AbortController();
    const signal = AbortSignal.any(
      caller ? [identity, caller, deadline.signal] : [identity, deadline.signal],
    );
    const timer = setTimeout(() => {
      if (signal.aborted) return;
      recoveryUntil.set(identity, Date.now() + recoveryMs);
      deadline.abort(new GeaSqlError("GEA_SQL_QUERY_TIMEOUT", "GEA SQL 等待响应头超时", 503, true));
    }, firstHeaderWaitMs);
    try {
      const request: AttemptInit = {
        ...init,
        signal,
        [responseHeadersReceived]: () => clearTimeout(timer),
      };
      const response = await send(input, request);
      signal.throwIfAborted();
      if (response.status >= 500) recoveryUntil.set(identity, Date.now() + recoveryMs);
      return response;
    } catch (error) {
      identity.throwIfAborted();
      caller?.throwIfAborted();
      recoveryUntil.set(identity, Date.now() + recoveryMs);
      deadline.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

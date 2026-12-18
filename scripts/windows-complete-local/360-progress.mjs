export function progressEvidence(events, helper) {
  const frame = events.find(
    (event) =>
      event.kind === "painted" &&
      event.pid === helper.pid &&
      event.startedUtc === helper.startedUtc &&
      event.version === helper.version &&
      event.sourceDigest === helper.sourceDigest &&
      /^[a-f0-9]{64}$/.test(event.sourceDigest) &&
      Number.isInteger(event.pid) &&
      event.pid > 0 &&
      Number.isFinite(Date.parse(event.utc)) &&
      Number.isFinite(Date.parse(event.startedUtc)) &&
      Number.isFinite(event.ticks) &&
      event.ticks >= 0 &&
      Number.isFinite(event.frequency) &&
      event.frequency > 0,
  );
  return {
    visible: Boolean(frame),
    frame: frame ?? null,
    clickToInstallerMs: null,
    installationSucceeded: null,
  };
}

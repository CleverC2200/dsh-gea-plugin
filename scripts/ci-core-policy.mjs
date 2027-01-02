import { readFileSync } from "node:fs";

export function ciCores(lane, { sourceReview = false } = {}) {
  if (!["required", "compatibility"].includes(lane)) throw Error("CI_CORE_POLICY_LANE_REQUIRED");
  const policy = JSON.parse(
    readFileSync(new URL("./ci-core-policy.json", import.meta.url), "utf8"),
  );
  const registered = JSON.parse(
    readFileSync(new URL("./supported-cores.json", import.meta.url), "utf8"),
  );
  if (policy.schemaVersion !== 1 || !Array.isArray(registered))
    throw Error("CI_CORE_POLICY_INVALID");
  const selected = {};
  const heads = new Set();
  for (const kind of ["required", "compatibility"]) {
    const entries = policy[kind];
    if (
      !Array.isArray(entries) ||
      entries.length === 0 ||
      (kind === "required" && entries.length !== 1)
    )
      throw Error("CI_CORE_POLICY_INVALID");
    selected[kind] = entries.map((entry) => {
      if (!entry || !/^[a-f0-9]{40}$/.test(entry.head) || heads.has(entry.head))
        throw Error("CI_CORE_POLICY_INVALID");
      heads.add(entry.head);
      const cores = registered.filter((core) => core.head === entry.head);
      if (cores.length !== 1 || cores[0].id || cores[0].version !== entry.version)
        throw Error("CI_CORE_POLICY_OFFICIAL_INPUT_REQUIRED");
      return cores[0];
    });
  }
  if (
    lane === "required" &&
    sourceReview &&
    process.env.GITHUB_BASE_REF === "codex/windows-04-base-344"
  ) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const pull = event.pull_request;
    const expected = {
      "CleverC2200/dsh-agent-manage": [234, "1497d4876c3fd2d48a36d65223ec9c682fa11681"],
      "CleverC2200/dsh-agent-workbench": [699, "a36df904297dcf8fe9660b3ddad61753d4b0e849"],
      "CleverC2200/dsh-gea-plugin": [791, "50e652c1f95d17e75c4a56738c970f80f6b2389f"],
    }[event.repository?.full_name];
    if (
      !expected ||
      pull?.number !== expected[0] ||
      pull.base?.ref !== process.env.GITHUB_BASE_REF ||
      pull.base.sha !== expected[1] ||
      pull.base.repo?.full_name !== event.repository.full_name ||
      pull.head?.ref !== "codex/windows-04-953-344" ||
      pull.head.repo?.full_name !== event.repository.full_name
    )
      throw Error("CI_CORE_POLICY_REVIEW_REQUIRED");
    const rows = registered.filter(
      (row) => row.head === "8f9cd993bccded99b4b01fe517f3823dfc61a1f5",
    );
    if (rows.length !== 1 || rows[0].version !== "0.4.0-rc.1" || rows[0].id)
      throw Error("CI_CORE_POLICY_OFFICIAL_INPUT_REQUIRED");
    return rows;
  }
  return selected[lane];
}

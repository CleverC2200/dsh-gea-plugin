import { z } from "zod";
import semver from "semver";

export const updatePolicyPath = "/api/gea/update-policy";
export const updatePolicyOrigin = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com";
export const policyChannelSchema = z.enum(["stable", "test"]);
const version = z
  .string()
  .max(100)
  .refine((value) => semver.valid(value) === value);
const baseRule = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  enabled: z.boolean(),
  restrictedVersions: z.array(version).min(1).max(200),
  minimumVersion: version,
  reason: z.string().trim().min(1).max(200),
});
export const updatePolicySchema = z
  .object({
    schema: z.literal(1),
    channel: policyChannelSchema,
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    desktop: z
      .array(baseRule.extend({ platform: z.enum(["all", "win32", "darwin"]) }).strict())
      .max(100),
    plugins: z
      .array(
        baseRule
          .extend({
            packageName: z
              .string()
              .regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/)
              .max(200),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const rule of [...value.desktop, ...value.plugins]) {
      if (ids.has(rule.id)) ctx.addIssue({ code: "custom", message: "Duplicate rule id" });
      ids.add(rule.id);
      if (
        new Set(rule.restrictedVersions).size !== rule.restrictedVersions.length ||
        rule.restrictedVersions.some((v) => semver.gte(v, rule.minimumVersion))
      )
        ctx.addIssue({
          code: "custom",
          message: "Restricted versions must precede minimumVersion",
        });
    }
  });
export type UpdatePolicy = z.infer<typeof updatePolicySchema>;
export type PolicyChannel = z.infer<typeof policyChannelSchema>;
export type PolicyRuntime = {
  processIdentity?: string;
  desktopVersion: string | null;
  platform: string;
  plugins: {
    packageName: string;
    host: string | null;
    client: string | null;
    installed?: string | null;
    present: boolean;
  }[];
};
export type UpdateRestriction = {
  id: string;
  kind: "desktop" | "plugin";
  packageName?: string;
  currentVersion: string | null;
  minimumVersion: string;
  reason: string;
};
export const policyUrl = (channel: PolicyChannel) =>
  `${updatePolicyOrigin}/update-policy/${channel}.json`;

export function evaluateUpdatePolicy(
  policy: UpdatePolicy,
  runtime: PolicyRuntime,
  required: readonly string[] = [],
  awaitingRestart: readonly string[] = [],
) {
  const restrictions: UpdateRestriction[] = [];
  const nextRequired: string[] = [];
  const evaluate = (
    rule: UpdatePolicy["desktop"][number] | UpdatePolicy["plugins"][number],
    values: (string | null)[],
    kind: "desktop" | "plugin",
    installed?: string | null,
  ) => {
    if (!rule.enabled) return;
    const hit = [...values, installed].some(
      (value) => value != null && rule.restrictedVersions.includes(value),
    );
    if (!hit && !required.includes(rule.id)) return;
    if (
      !awaitingRestart.includes(rule.id) &&
      values.every(
        (value) => value !== null && semver.valid(value) && semver.gte(value, rule.minimumVersion),
      )
    )
      return;
    nextRequired.push(rule.id);
    restrictions.push({
      id: rule.id,
      kind,
      ...("packageName" in rule ? { packageName: rule.packageName } : {}),
      currentVersion: values.find((v) => v !== null) ?? null,
      minimumVersion: rule.minimumVersion,
      reason: rule.reason,
    });
  };
  for (const rule of policy.desktop)
    if (
      runtime.desktopVersion !== null &&
      (rule.platform === "all" || rule.platform === runtime.platform)
    )
      evaluate(rule, [runtime.desktopVersion], "desktop");
  for (const rule of policy.plugins) {
    const plugin = runtime.plugins.find((row) => row.packageName === rule.packageName);
    if (plugin?.present || required.includes(rule.id))
      evaluate(rule, [plugin?.host ?? null, plugin?.client ?? null], "plugin", plugin?.installed);
  }
  return { restrictions, required: nextRequired };
}

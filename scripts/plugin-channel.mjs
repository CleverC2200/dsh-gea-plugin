import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  parsePluginChannel,
  mergePluginChannelRelease,
  personalMemoryPackageName,
  isManagedPluginName,
} from "../src/shared/plugin-release.mjs";
import { readReleaseDesktopCore, runPluginReleasePreflight } from "./plugin-release-preflight.mjs";
import { verifyPluginPublication } from "./plugin-publication.mjs";
export { mergePluginChannelRelease };
export async function createPluginSuiteChannel(input, github) {
  return (await preparePluginSuiteChannel(input, github)).payload;
}

async function preparePluginSuiteChannel(
  {
    previous,
    channel = previous?.channel,
    pullRequests,
    preflightInput,
    references,
    additionalReferences = [],
    revision,
    issuedAt,
    expiresAt,
    desktopCore,
  },
  github,
) {
  const prior = parsePluginChannel(previous);
  if (channel !== prior.channel) throw Error("PLUGIN_PUBLICATION_CHANNEL_MISMATCH");
  const checked = await runPluginReleasePreflight(preflightInput, {
    desktopCore,
    publicationChannel: channel,
  });
  if (
    !checked.targets.some(
      ({ release }) =>
        release.name === "@cleverc2200/gea-dsh-prototype" &&
        ["suite", "managed-suite"].includes(release.updateStrategy),
    )
  )
    throw Error("CHANNEL_SUITE_UPDATER_REQUIRED");
  if (!Number.isSafeInteger(revision) || revision <= prior.revision)
    throw Error("CHANNEL_REVISION_REQUIRED");
  if (!Array.isArray(references) || references.length !== checked.targets.length)
    throw Error("CHANNEL_SUITE_TARGET_MISMATCH");
  for (const { release } of checked.targets) {
    const hash = createHash("sha256")
      .update(JSON.stringify(release, null, 2) + "\n")
      .digest("hex");
    if (references.filter((row) => row.name === release.name && row.sha256 === hash).length !== 1)
      throw Error("CHANNEL_SUITE_TARGET_MISMATCH");
  }
  if (
    !Array.isArray(additionalReferences) ||
    additionalReferences.some(
      (row) => row?.name !== personalMemoryPackageName && !isManagedPluginName(row?.name),
    ) ||
    new Set(additionalReferences.map((row) => row.name)).size !== additionalReferences.length
  )
    throw Error("CHANNEL_ADDITIONAL_REFERENCE_INVALID");
  const managed = new Map((prior.managedReleases ?? []).map((row) => [row.name, row]));
  let optional = prior.optionalReleases;
  for (const ref of additionalReferences) {
    if (ref.name === personalMemoryPackageName) optional = [ref];
    else managed.set(ref.name, ref);
  }
  const payload = parsePluginChannel({
    schema: 1,
    suite: true,
    channel,
    revision,
    issuedAt,
    expiresAt,
    releases: references.filter((row) => row.name === "@cleverc2200/gea-dsh-prototype"),
    companionReleases: references.filter((row) => row.name !== "@cleverc2200/gea-dsh-prototype"),
    ...(optional ? { optionalReleases: optional } : {}),
    ...(managed.size || prior.managedReleases ? { managedReleases: [...managed.values()] } : {}),
  });
  const sources = await verifyPluginPublication(
    { channel, pullRequests, sources: checked.sources },
    github,
  );
  return {
    payload,
    receipt: {
      status: "plugin-channel-prepared",
      channel,
      previousRevision: prior.revision,
      revision,
      sources,
      targetCombination: checked.targetCombination,
      preflightInputSha256: checked.inputSha256,
      deliveryManifestSha256: checked.deliveryManifestSha256,
      deliveryCore: checked.deliveryCore,
      published: false,
    },
  };
}
export function encodePluginChannel({ payload }) {
  const channel = parsePluginChannel(payload);
  return {
    payloadBase64: Buffer.from(JSON.stringify(channel)).toString("base64"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      destination: { type: "string" },
      "desktop-core-proof": { type: "string" },
    },
  });
  const absolute = (path) => typeof path === "string" && isAbsolute(path);
  if (![values.input, values.destination].every(absolute))
    throw Error("RELEASE_ABSOLUTE_INPUTS_REQUIRED");
  const read = async (path) => JSON.parse(await readFile(path, "utf8"));
  const request = await read(values.input);
  if (!absolute(request.previousChannel)) throw Error("RELEASE_ABSOLUTE_INPUTS_REQUIRED");
  if (typeof request.channel !== "string") throw Error("PLUGIN_PUBLICATION_TARGET_INVALID");
  const envelope = await read(request.previousChannel);
  const previous = JSON.parse(Buffer.from(envelope.payloadBase64, "base64").toString("utf8"));
  const result = await preparePluginSuiteChannel({
    ...request,
    previous,
    desktopCore: await readReleaseDesktopCore(values["desktop-core-proof"]),
  });
  const filename =
    result.payload.channel === "stable"
      ? "plugin-detail-stable.json"
      : result.payload.channel + ".json";
  const content = JSON.stringify(encodePluginChannel(result)) + "\n";
  const receipt = {
    ...result.receipt,
    filename,
    channelSha256: createHash("sha256").update(content).digest("hex"),
  };
  await mkdir(values.destination, { recursive: false, mode: 0o700 });
  const path = join(values.destination, filename);
  await writeFile(path, content, { flag: "wx", mode: 0o600 });
  await writeFile(
    join(values.destination, "receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(JSON.stringify({ path, ...receipt }));
}

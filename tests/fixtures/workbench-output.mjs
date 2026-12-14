import { resolve } from "node:path";
import { readProfileSources } from "./profile-inputs.mjs";

const input = process.env.GEA_TEST_SOURCE_INPUTS;
const root = input
  ? (await readProfileSources(input)).find((entry) => entry.repo === "dsh-agent-workbench")
      .assetRoot
  : resolve("../dsh-agent-workbench");

export const workbenchOutput = (...parts) => resolve(root, "lib", ...parts);

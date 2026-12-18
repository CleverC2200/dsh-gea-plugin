import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { parseInventory } from "./360-msi.mjs";
import { prepareMigration } from "./360-migration.mjs";

export const managedInventoryVersion = "0.2.0-rc.2.20261215.922";

export async function createManagedInventoryPayload(root, executable) {
  await mkdir(join(root, "resources", "库存"), { recursive: true });
  await copyFile(executable, join(root, "GEA Desktop.exe"));
  await writeFile(join(root, "resources", "app.asar"), "isolated synthetic archive\n");
  await writeFile(join(root, "old-managed-only.dll"), "managed predecessor");
  for (let start = 3; start < 15000; start += 64)
    await Promise.all(
      Array.from({ length: Math.min(64, 15000 - start) }, (_, offset) => {
        const index = start + offset;
        return writeFile(
          join(root, "resources", "库存", `file-${index}.dll`),
          `managed inventory fixture ${index}\n`,
        );
      }),
    );
}

export async function buildManagedInventoryFixture(desktop, root, executable) {
  const application = join(root, "app");
  await createManagedInventoryPayload(application, executable);
  const manifest = join(root, "application-manifest.txt");
  await writeApplicationManifest(application, manifest);
  const incoming = parseInventory(await readFile(manifest));
  if (incoming.length !== 15000) throw Error("MANAGED_FIXTURE_COUNT_INVALID");
  const inventory = Buffer.from(
    [
      managedInventoryVersion,
      ...incoming.map((entry) => entry.slice(1, 65) + "|" + entry.slice(66)),
    ].join("\n"),
  );
  const require = createRequire(join(desktop, "package.json"));
  const { build, Platform, Arch } = require("electron-builder");
  const [msi] = await build({
    projectDir: desktop,
    prepackaged: application,
    targets: Platform.WINDOWS.createTarget(["msi"], Arch.x64),
    publish: "never",
    config: {
      appId: "com.cleverc2200.gea.inventory.fixture",
      productName: "GEA Inventory Fixture",
      executableName: "GEA Desktop",
      extraMetadata: { version: managedInventoryVersion, author: "Synear" },
      directories: { output: root },
      win: { executableName: "GEA Desktop" },
      msi: {
        upgradeCode: "7E98AC80-167F-59F5-BF5A-36E69C34FFED",
        perMachine: false,
        oneClick: true,
        runAfterFinish: false,
        createDesktopShortcut: false,
        createStartMenuShortcut: false,
        artifactName: "managed-inventory-fixture.msi",
      },
      msiProjectCreated: (project) =>
        prepareMigration(project, [], managedInventoryVersion, { incoming }),
      publish: null,
    },
  });
  if (msi !== join(root, "managed-inventory-fixture.msi"))
    throw Error("MANAGED_FIXTURE_MSI_INVALID");
  const receipt = {
    version: managedInventoryVersion,
    count: incoming.length,
    inventoryBytes: inventory.length,
    inventorySha256: createHash("sha256").update(inventory).digest("hex"),
    msi,
  };
  await writeFile(join(root, "fixture.json"), JSON.stringify(receipt));
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (
    process.platform !== "win32" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.env.GITHUB_REF_NAME !== "codex/gea-360-signed-1215" ||
    process.env.GITHUB_REPOSITORY !== "CleverC2200/dsh-gea-plugin" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    process.env.GITHUB_ACTOR !== "CleverC2200" ||
    process.env.CASE !== "rollback"
  )
    throw Error("ISOLATED_INVENTORY_FIXTURE_REQUIRED");
  await buildManagedInventoryFixture(
    resolve(process.argv[2]),
    resolve(process.argv[3]),
    resolve(process.argv[4]),
  );
}

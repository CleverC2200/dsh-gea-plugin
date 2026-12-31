import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { publisherIdentity } from "../../desktop/windows-update-trust.mjs";

export function withWindowsUpdateTrust(main, certificate) {
  const publisher = certificate
    ? publisherIdentity(new X509Certificate(readFileSync(certificate)))
    : null;
  const adapt = (original, replacement) => {
    if (main.split(original).length !== 2) throw Error("WINDOWS_UPDATE_TRUST_DRIFT");
    main = main.replace(original, () => replacement);
  };
  adapt(
    "this.updater = updater;",
    `this.updater = updater;
    this.geaTrust = new WindowsUpdateTrust((file, digest) => verifyWindowsSetup(file, digest, ${JSON.stringify(publisher)}));`,
  );
  if (main.split("await this.updater.downloadUpdate(").length !== 2)
    throw Error("WINDOWS_UPDATE_TRUST_DRIFT");
  const cancellable = main.match(
    /await this\.updater\.downloadUpdate\(this\.cancellation\);(\s*if \(generation !== this\.generation \|\| this\.disposed\) return this\.current;)/,
  );
  if (cancellable) {
    const [download, guard] = cancellable;
    adapt(
      download,
      `const geaFiles = ${download}
      await this.geaTrust.accept(this.updater, version, geaFiles);${guard}`,
    );
  } else {
    adapt(
      "await this.updater.downloadUpdate();",
      "await this.geaTrust.accept(this.updater, version, await this.updater.downloadUpdate());",
    );
  }
  adapt(
    "if (!await this.beforeRestart())",
    "if (!await this.beforeRestart(() => this.geaTrust.confirm(this.updater, version)))",
  );
  adapt(
    "new DesktopUpdateCoordinator(publishUpdate, async () => {",
    "new DesktopUpdateCoordinator(publishUpdate, async (confirmWindowsUpdate) => {",
  );
  const restart = 'await track("desktop_upgrade_install_restart_click", {});';
  adapt(restart, "await confirmWindowsUpdate();\n" + restart);
  adapt(
    "this.updater.quitAndInstall(true, true);",
    "this.geaTrust.install(this.updater, version);",
  );
  return (
    'import { WindowsUpdateTrust, verifyWindowsSetup } from "../windows-update-trust.mjs";\n' + main
  );
}

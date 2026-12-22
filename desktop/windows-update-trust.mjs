import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { win32 } from "node:path";
import { promisify } from "node:util";

const inspect = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$path=$env:GEA_UPDATE_FILE
$stream=[IO.File]::Open($path,'Open','Read','Read')
try {
    $s=Get-AuthenticodeSignature -LiteralPath $path
    if($s.Status -ne 'Valid'){[Console]::WriteLine([string]$s.Status);exit 0}
    $hash=[Security.Cryptography.SHA512]::Create()
    try {
        [pscustomobject]@{
            status=[string]$s.Status
            type=[string]$s.SignatureType
            path=$s.Path
            timestamped=$null -ne $s.TimeStamperCertificate
            signer=[Convert]::ToBase64String($s.SignerCertificate.RawData)
            sha512=[Convert]::ToBase64String($hash.ComputeHash($stream))
        } | ConvertTo-Json -Compress
    } finally {$hash.Dispose()}
} finally {$stream.Dispose()}
`;

function requireTrust(ok, reason) {
  if (!ok) throw Error("GEA_UPDATE_" + reason);
}

export function publisherIdentity(certificate) {
  const subject = certificate.toLegacyObject().subject;
  const fields = ["CN", "O", "C"].map((key) => subject[key]);
  requireTrust(
    fields.every((field) => typeof field === "string" && field.trim()),
    "PUBLISHER_INVALID",
  );
  return fields;
}

export function checkWindowsSignature({ stdout, stderr }, path, sha512, publisher) {
  requireTrust(stderr === "" && typeof stdout === "string", "SIGNATURE_UNAVAILABLE");
  requireTrust(stdout.trim() !== "NotSigned", "UNSIGNED");
  let proof, signer;
  try {
    proof = JSON.parse(stdout);
    signer = new X509Certificate(Buffer.from(proof.signer, "base64"));
  } catch {
    throw Error("GEA_UPDATE_SIGNATURE_UNAVAILABLE");
  }
  requireTrust(
    proof.status === "Valid" && proof.type === "Authenticode" && proof.timestamped === true,
    "SIGNATURE_INVALID",
  );
  requireTrust(
    typeof proof.path === "string" && win32.relative(path, proof.path) === "",
    "SIGNATURE_PATH",
  );
  requireTrust(/^[A-Za-z0-9+/]{86}==$/.test(sha512) && proof.sha512 === sha512, "DIGEST_MISMATCH");
  requireTrust(
    !signer.ca &&
      signer.keyUsage?.includes("1.3.6.1.5.5.7.3.3") &&
      JSON.stringify(publisherIdentity(signer)) === JSON.stringify(publisher),
    "PUBLISHER_MISMATCH",
  );
}

export async function verifyWindowsSetup(path, sha512, publisher) {
  requireTrust(
    process.platform === "win32" &&
      win32.isAbsolute(path) &&
      win32.extname(path).toLowerCase() === ".exe",
    "SIGNATURE_PATH",
  );
  const root = process.env.SystemRoot;
  requireTrust(root && win32.isAbsolute(root), "SIGNATURE_UNAVAILABLE");
  const executable = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let output;
  try {
    output = await promisify(execFile)(
      executable,
      ["-NoProfile", "-NonInteractive", "-Command", inspect],
      {
        windowsHide: true,
        timeout: 60000,
        maxBuffer: 65536,
        encoding: "utf8",
        env: {
          SystemRoot: root,
          WINDIR: root,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          PSModulePath: "",
          GEA_UPDATE_FILE: path,
        },
      },
    );
  } catch (error) {
    throw Error(error.killed ? "GEA_UPDATE_SIGNATURE_TIMEOUT" : "GEA_UPDATE_SIGNATURE_UNAVAILABLE");
  }
  checkWindowsSignature(output, path, sha512, publisher);
  return true;
}

function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  requireTrust(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      win32.relative(realpathSync.native(path), path) === "",
    "SIGNATURE_PATH",
  );
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

export class WindowsUpdateTrust {
  #approved;
  #confirmed;
  #verify;

  constructor(verify) {
    this.#verify = verify;
  }

  async accept(updater, version, files) {
    this.#approved = this.#confirmed = undefined;
    requireTrust(
      Array.isArray(files) &&
        files.length === 1 &&
        files[0] === updater.installerPath &&
        !updater.downloadedUpdateHelper?.packageFile,
      "INSTALLER_MISMATCH",
    );
    const path = files[0];
    const sha512 = updater.downloadedUpdateHelper?.downloadedFileInfo?.sha512;
    const stamp = identity(path);
    requireTrust((await this.#verify(path, sha512)) === true, "SIGNATURE_REQUIRED");
    this.#approved = this.#match(updater, version, { path, version, sha512, stamp });
  }

  #match(updater, version, receipt = this.#approved) {
    requireTrust(
      receipt &&
        !updater.downloadedUpdateHelper?.packageFile &&
        receipt.version === version &&
        updater.installerPath === receipt.path &&
        updater.downloadedUpdateHelper?.downloadedFileInfo?.sha512 === receipt.sha512 &&
        identity(receipt.path) === receipt.stamp,
      "INSTALLER_CHANGED",
    );
    return receipt;
  }

  async confirm(updater, version) {
    this.#confirmed = undefined;
    const { path, sha512 } = this.#match(updater, version);
    requireTrust((await this.#verify(path, sha512)) === true, "SIGNATURE_REQUIRED");
    this.#confirmed = this.#match(updater, version);
  }

  install(updater, version) {
    requireTrust(this.#match(updater, version) === this.#confirmed, "SIGNATURE_REQUIRED");
    this.#approved = this.#confirmed = undefined;
    updater.quitAndInstall(true, true);
  }
}

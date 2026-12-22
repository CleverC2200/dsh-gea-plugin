const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const scope = "study-win11-914";
const bootstrap = path.join(__dirname, "Update.exe");
const msi = path.join(__dirname, "study.msi");
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
if (process.argv[2] === "catalog") {
  if (
    process.env.GEA_DIRECTORY_STUDY !== "true" ||
    process.env.GEA_WINDOWS_SIGNED !== "0" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted"
  )
    throw Error("isolated study");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 3072 });
  const { n, e } = publicKey.export({ format: "jwk" });
  const b64 = (field) => Buffer.from(field, "base64url").toString("base64");
  const xml =
    "<RSAKeyValue><Modulus>" +
    b64(n) +
    "</Modulus><Exponent>" +
    b64(e) +
    "</Exponent></RSAKeyValue>";
  fs.writeFileSync(
    "ChannelKey.cs",
    'namespace GeaUpdate { static class ChannelKey {public const string Public="' + xml + '";} }',
  );
  for (const policy of ["ordinary", "required"]) {
    const body = [scope, "914", policy, hash(bootstrap), hash(msi)].join("|");
    const signature = crypto.sign("sha256", Buffer.from(body), privateKey).toString("base64");
    fs.writeFileSync(path.join(__dirname, policy + ".txt"), body + "|" + signature);
  }
} else {
  if (process.env.COMPUTERNAME !== "GEA-VM" || process.env.USERNAME !== "GeaSetup")
    throw Error("isolated guest");
  const home = path.join(process.env.LOCALAPPDATA, "GEA Directory Study");
  const serve = http.createServer((req, res) => {
    const policy = fs.readFileSync(path.join(home, "service"), "ascii");
    const file = {
      "/latest": policy === "ordinary" ? "ordinary.txt" : "required.txt",
      "/updater": "Update.exe",
      "/package": "study.msi",
    }[req.url];
    if (!file || req.method !== "GET" || policy === "offline") {
      res.writeHead(503);
      res.end();
      return;
    }
    const data = fs.readFileSync(path.join(__dirname, file));
    if (policy === "invalid" && req.url === "/latest") data[0] ^= 1;
    if (policy === "corrupt" && req.url === "/package") data[0] ^= 1;
    res.writeHead(200, { "Content-Length": data.length });
    res.end(data);
  });
  serve.listen(18734, "127.0.0.1", () => fs.writeFileSync(path.join(home, "listening"), "1"));
  setTimeout(() => serve.close(), 900000).unref();
}

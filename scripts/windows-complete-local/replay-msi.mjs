import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { installerVersion } from "./360-migration.mjs";
import { packageMsi, verifyInstalledFiles } from "./360-msi.mjs";
if(process.env.RUNNER_ENVIRONMENT!=="github-hosted"||process.platform!=="win32"||process.env.GITHUB_REF_NAME!=="codex/gea-interrupt-20261215")throw Error("Isolated Windows only");
const desktop=resolve("runtime"), folder=resolve("candidate"), application=resolve("payload");
const manifest=join(folder,"manifest.txt");
if(process.argv[2]==="verify"){
  console.log("Verified files",await verifyInstalledFiles("D:\\GEA",manifest));
}else{
  const version=JSON.parse(await readFile(join(desktop,"package.json"))).version;
  const legacy=JSON.parse(await readFile(new URL("./windows-predecessors.json",import.meta.url))).slice(-2).map((row,i)=>({...row,path:process.argv[2+i]}));
  await mkdir(folder);
  await writeApplicationManifest(application,manifest);
  const {file}=await packageMsi({desktop,folder,application,version,manifest,legacy,update:true});
  const require=createRequire(join(desktop,"package.json"));
  require("app-builder-lib");
  const nsis=await require("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath();
  const template=await readFile(new URL("../../desktop/build/msi-update.nsi",import.meta.url),"utf8");
  const script=template.replaceAll("@EXE@",join(folder,"replay.exe")).replaceAll("@MSI@",file).replaceAll("@DISPLAY@",version).replaceAll("@VERSION@",installerVersion(version));
  const path=join(folder,"replay.nsi");
  await writeFile(path,"\uFEFF"+script);
  execFileSync(nsis.path,["/WX","/V2",path],{env:{...process.env,...nsis.env},stdio:"inherit"});
}

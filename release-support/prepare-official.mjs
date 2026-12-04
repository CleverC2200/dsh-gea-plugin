import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
const root=import.meta.dirname;
const gea='/home/runner/work/dsh-gea-plugin/dsh-gea-plugin/candidate/dsh-gea-plugin';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=async path=>JSON.parse(await readFile(path,'utf8'));
const save=(path,value)=>writeFile(path,JSON.stringify(value,null,2)+'\n',{mode:0o600});
const requirements=await read(join(root,'required-commits.json'));
const original=await read(join(root,'official-delivery','manifest.json'));
const baseline=await read(join(root,'deployed-baseline','baseline.json'));
const refs=[...baseline.channels.stable.releases,...baseline.channels.stable.companionReleases];
const origin='https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/packages/';
const current=new Map(await Promise.all(refs.map(async ref=>{
  assert(ref.url.startsWith(origin));
  const response=await fetch(ref.url,{redirect:'error',signal:AbortSignal.timeout(20000)});
  assert(response.ok);
  const data=Buffer.from(await response.arrayBuffer());
  assert.equal(sha(data),ref.sha256);
  const full=JSON.parse(data);
  assert.equal(full.name,ref.name);
  return [ref.name,{ref,full}];
})));
const suite=join(root,'release-suite');
const output=join(root,'official-release');
await mkdir(join(suite,'packages'),{recursive:true,mode:0o700});
await mkdir(output,{mode:0o700});
const supplies=[];
const paths=[];
for(const entry of original.packages){
  const summary=current.get(entry.name);
  assert(summary);
  const bytes=await readFile(join(root,'official-delivery','packages',entry.filename));
  assert.equal(sha(bytes),entry.sha256);
  const fixed=structuredClone(entry);
  const previous=summary.full;
  const archive=join(suite,'packages',entry.filename);
  if (entry.repo !== 'dsh-agent-manage') assert.equal(entry.version,({'dsh-agent-workbench':'0.1.220','dsh-gea-plugin':'0.0.420'})[entry.repo]);
  const reuse=entry.repo==='dsh-agent-manage';
  if(reuse){
    assert.equal(previous.version,entry.version);
    const published=await readFile(join(root,'deployed-archives',previous.artifact.sha256+'.tgz'));
    assert.equal(sha(published),previous.artifact.sha256);
    assert.equal(published.length,previous.artifact.size);
    fixed.sha256=previous.artifact.sha256;
    fixed.source={kind:'immutable-published-archive',path:fixed.source.path,head:fixed.source.head};
    delete fixed.sourceArchiveSha256;
    delete fixed.excludedProvenanceFiles;
    await writeFile(archive,published,{mode:0o600});
  }else{
    await writeFile(archive,bytes,{mode:0o600});
  }
  supplies.push(fixed);
  const metadata=join(output,entry.repo+'.metadata.json');
  const artifactUrl=reuse?previous.artifact.url:origin+fixed.sha256+'/'+fixed.filename;
  await save(metadata,{
    artifactUrl,
    supportedCores:previous.supportedCores,
    dataCompatibility:previous.dataCompatibility,
    notes: reuse ? previous.notes : {
      'dsh-agent-workbench': '修复旧评估白屏，按需读取需求数据并优化分页。',
      'dsh-agent-manage': '复用已发布的 Manage 归档。',
      'dsh-gea-plugin': '支持本次 MPS 修复的工作台版本并保留现有兼容范围。',
    }[entry.repo],
  });
  paths.push({
    source:{name:fixed.name,path:fixed.source.path,head:fixed.source.head,requiredCommits:requirements[entry.repo]},
    previousRef:summary.ref, previousVersion:previous.version, target:{archive,metadata}, artifactUrl, reuse,
  });
}
const manifest=join(suite,'manifest.json');
await save(manifest,{...original,packages:supplies});
const environment=await read(join(root,'deployed-baseline','environment.json'));
const file=join(output,'preflight.json');
await save(file,{schemaVersion:1,deliveryManifest:manifest,sources:paths.map(p=>p.source),targets:paths.map(p=>p.target),deployed:baseline.deployed,environment});
const {runPluginReleasePreflight}=await import(gea+'/scripts/plugin-release-preflight.mjs');
const preflight=await runPluginReleasePreflight(file);
await save(join(output,'preflight-result.json'),preflight);
const releases=[];
for(const [index,item] of paths.entries()){
 const result=JSON.parse(execFileSync(process.execPath,[join(gea,'scripts/create-plugin-release.mjs'),'--archive',item.target.archive,'--metadata',item.target.metadata,'--preflight',file,'--destination',join(output,'projected-'+index)],{cwd:gea,encoding:'utf8'}));
 const release=preflight.targets[index].release;
 assert.equal(release.name,item.source.name);
 const url=item.reuse?item.previousRef.url:origin+result.sha256+'/'+basename(result.path);
 if(item.reuse)assert.equal(result.sha256,item.previousRef.sha256);
 releases.push({name:release.name,version:release.version,previousVersion:item.previousVersion,path:result.path,sha256:result.sha256,url,archive:item.target.archive,artifactUrl:item.artifactUrl,artifactSha256:release.artifact.sha256,size:release.artifact.size,reused:item.reuse});
}
await save(join(output,'releases.json'),releases);
console.log(JSON.stringify(releases.map(({name,version,sha256,reused})=>({name,version,sha256,reused}))));

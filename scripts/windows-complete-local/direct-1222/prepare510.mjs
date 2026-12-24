import {join,basename,dirname} from 'node:path'
import {readFile,writeFile,mkdir} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [resources,home]=process.argv.slice(2)
const root=join(resources,'app.asar')
assert.equal(JSON.parse(await readFile(join(root,'package.json'))).version,'0.2.0-rc.2.20261222.1')
const {openCompanyInstallation}=await import(pathToFileURL(join(root,'company-installation.mjs')))
const {installCompanyPackages}=await import(pathToFileURL(join(root,'company-bootstrap.mjs')))
const live=join(home,'profiles','desktop')
const installation=await openCompanyInstallation(live)
const initial=await installation.store.status()
assert.equal(initial.active,'baseline')
assert.ok(!initial.pending)
const archives=join(home,'desktop-company-cache','verified-baseline')
await mkdir(archives,{recursive:true})
const packages=[]
for(const [file,sha256] of Object.entries(JSON.parse(await readFile(join(import.meta.dirname,'pair.json'))).fixtures)){
 assert.equal(basename(file),file)
 const bytes=await readFile(join(import.meta.dirname,'fixture-'+sha256.slice(0,16)+'.tgz'))
 assert.equal(createHash('sha256').update(bytes).digest('hex'),sha256)
 const filePath=join(archives,file)
 await writeFile(filePath,bytes,{flag:'wx'})
 packages.push(filePath)
}
const id=randomUUID()
await installation.prepare(id,async profile=>{
 const outcome=await installCompanyPackages({root,home,profile,support:join(resources,'runtime'),store:join(home,'desktop-company-cache','installation','store'),packages,offline:true,requireOffline:true,strictPeers:true,activateNewBundles:false})
 assert.equal(outcome.exitCode,0)
 for(const [name,version] of [['@cleverc2200/gea-dsh-prototype','0.0.510'],['@cleverc2200/dsh-agent-workbench','0.1.296'],['dsh-agent-manage','0.6.3-company.115']]){
   assert.equal(JSON.parse(await readFile(join(profile,'node_modules',name,'package.json'))).version,version)
 }
})
assert.equal((await installation.store.status()).pending,id)
console.log('baseline-pending',id)

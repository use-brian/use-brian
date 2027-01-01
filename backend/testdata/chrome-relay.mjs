// Opt-in compatibility test with the real v1 background, consent and executor
// modules in a disposable Chromium profile. Only test-owned tabs are used.
import ts from '../../frontend/quality/node_modules/typescript/lib/typescript.js'
import {cpSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
import {chromium} from '../../frontend/quality/node_modules/playwright/index.mjs'
const [base, ext] = process.argv.slice(2)
const v1=resolve('../../use-brian')
cpSync(v1+'/apps/browser-extension/static',ext,{recursive:true})
for(const dir of ['apps/browser-extension','packages/browser-control']){
  const src=v1+'/'+dir+'/src'
  for(const file of readdirSync(src)){
    if(!file.endsWith('.ts')||file.startsWith('firefox'))continue
    const js=ts.transpileModule(readFileSync(src+'/'+file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText
    writeFileSync(ext+'/'+file.replace(/\.ts$/,'.js'),js)
  }
}
const ctx=await chromium.launchPersistentContext('',{
  channel:'chromium',headless:true,
  args:['--disable-extensions-except='+ext,'--load-extension='+ext],
})
try {
  const worker=ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker',{timeout:7000})
  const id=new URL(worker.url()).hostname
  const p=ctx.pages()[0]
  await p.goto(base+'/fixture')
  const api=base+'/api/workspaces/default'
  const pair=await (await fetch(api+'/browser/connection',{method:'POST'})).json()
  assert.equal(pair.extensionId,id)
  const ok=await p.evaluate(async ({id,base,token})=> {
    const result=await chrome.runtime.sendMessage(id,{type:'pair',relayUrl:base.replace('http:','ws:')+'/api/browser/relay',pairingToken:token})
    return result.ok
  },{id,base,token:pair.pairingToken})
  assert.equal(ok,true)
  const connected=async()=> (await (await fetch(api+'/browser/connection')).json()).connected
  for(let i=0;i<40 && !await connected();i++) await new Promise(r=>setTimeout(r,100))
  assert.ok(await connected(),'not connected')
  const run=async approve=>{
    const popup=ctx.waitForEvent('page',{timeout:10000})
    const execution=fetch(api+'/events',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      trigger:'message',actions:['browserReadPage','browserClick','browserCurrentUrl'],
      data:{url:base+'/fixture'},
      inputMappings:{2:{ref:{step:1,path:'/links/0/ref'}}},
    })})
    const consent=await popup
    await consent.waitForURL('chrome-extension://'+id+'/allow.html**',{timeout:5000})
    await consent.locator(approve?'#allow':'#deny').click()
    const res=await execution
    if(!approve){assert.equal(res.status,403);return}
    if(!res.ok) throw Error(res.status+' '+await res.text())
    const body=await res.json()
    assert.ok(body.steps[0].result.text.includes('Fresh article'))
    assert.equal(body.result.url,base+'/destination')
    assert.equal(body.result.title,'Details')
    assert.equal(p.url(),base+'/fixture')
  }
  await run(false)
  await run(true)
  if(process.env.TEST_CHROME_PUBLIC==='1'){
    const popup=ctx.waitForEvent('page',{timeout:10000})
    const url='https://go.dev/blog/gopher'
    const execution=fetch(api+'/events',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({trigger:'message',action:'browserReadPage',data:{url}})})
    const consent=await popup
    await consent.waitForURL('chrome-extension://'+id+'/allow.html**',{timeout:5000})
    await consent.locator('#allow').click()
    const response=await execution
    if(!response.ok) throw Error(response.status+' '+await response.text())
    const {result}=await response.json()
    assert.equal(result.url,url)
    assert.ok(result.text.includes('WFMU') && result.text.includes('Renee French'),JSON.stringify({title:result.title, length:result.text.length, nodes:result.nodes.length, wfmu:result.text.includes('WFMU')}))
  }
  await fetch(api+'/browser/connection',{method:'DELETE'})
  assert.equal(await connected(),false)
} finally {await ctx.close()}

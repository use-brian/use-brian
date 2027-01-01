// Each workflow receives a private pipe, a fresh Chromium profile and task-owned tabs.
import { chromium } from 'playwright'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { buildSnapshot, readablePageNames } from './v1/snapshot.ts'
import { parseFormFields, formFieldOperation } from './v1/fill-form.ts'
const demo = 'https://demo.brian.invalid'

const blocked = () => { throw new Error('browser operation unavailable') }
const committing = /\b(send|submit|pay|buy|purchase|post|publish|delete|transfer|order|subscribe|sign in|log in|confirm|save|upload|remove|checkout|book|invite|accept)\b/i

// Synthetic documents are fulfilled inside Playwright, never by a network host.
function documentFor(url) {
  const path = /^\/([a-z]{1,32})\/(open|closed|details|unlinked)$/.exec(url.pathname)
  if (!path) return blocked()
  const [, topic, stage] = path
  const title = topic + ' ' + (stage === 'details' ? 'details' : 'bulletin')
  const list = stage === 'open'
    ? '<ul><li>Check ' + topic + ' supplies</li><li>Confirm timetable</li></ul>'
    : '<p>Nothing pending.</p>'
  return `<!doctype html><html lang="en"><title>${title}</title>
    <h1>${title}</h1><p>Current status: ${stage}</p><section id="board"></section>
    <script>document.getElementById("board").innerHTML=${JSON.stringify(list)}</script>
    ${stage === 'unlinked' ? '' : `<a href="/${topic}/details">View details</a>`}
    <label>Draft<input type="text"></label>
    <label>Review<input type="checkbox"></label>
    <label>Team<select><option>Design</option><option>Support</option></select></label>
    <button type="submit">Send</button></html>`
}

export async function start() {
  const check = raw => {
    const u = new URL(raw)
    if (u.origin !== demo || u.protocol !== 'https:' || u.username || u.password) blocked()
    return u
  }
  // Ubuntu's AppArmor policy permits sandboxed Chrome at its installed path.
  // The Playwright cache does not have that profile on hosted Linux runners.
  const systemChrome = process.platform === 'linux' && existsSync('/opt/google/chrome/chrome')
  const macChrome = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app')
  const channel = systemChrome ? 'chrome'
    : existsSync(chromium.executablePath()) ? 'chromium'
    : macChrome ? 'chrome' : undefined
  const browser = await chromium.launch({
    // Fail closed even for literal IPs and requests outside Playwright routing.
    proxy: {server:'http://blocked.invalid:1', bypass:'<-loopback>'},
    channel,
    chromiumSandbox: true, args: ['--disable-background-networking', '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  })
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false,
    permissions: [], locale: 'en-US', timezoneId: 'UTC' })
  context.setDefaultTimeout(6000)
  await context.routeWebSocket('**/*', ws => ws.close())
  await context.route('**/*', async route => {
    try {
      const req = route.request()
      const u = check(req.url())
      if (req.method() !== 'GET') return await route.abort()
      if (u.origin === demo) {
        return await route.fulfill({ contentType: 'text/html', body: documentFor(u) })
      }
      await route.abort()
    } catch { await route.abort().catch(()=>{}) }
  })
  const downloads=[]
  const tabs = new Map()
  let seq=0, serial=0, active, refs=new Map()
  const current = () => tabs.get(active) ?? blocked()
  const clear = () => { refs.clear() }
  async function open(raw) {
    check(raw)
    if (tabs.size >= 8) blocked()
    const page=await context.newPage()
    page.on('popup', popup => void popup.close())
    page.on('download', download => {
      if (downloads.length<20) downloads.push({name:download.suggestedFilename(),status:'blocked'})
      void download.cancel().catch(()=>{})
    })
    page.on('framenavigated', frame => { if(frame===page.mainFrame() && tabs.get(active)?.page===page) clear() })
    const client=await context.newCDPSession(page)
    const id='tab-'+(++seq)
    tabs.set(id,{page,client})
    active=id
    clear()
    await page.goto(raw, {waitUntil:'domcontentloaded'})
  }
  async function identity() {
    const {page}=current()
    check(page.url())
    return {title:await page.title(),url:page.url(),tabId:active}
  }
  async function observe({mode='full',offset=0,limit=150}={}) {
    if (!['full','interactive'].includes(mode) || !Number.isInteger(offset) || offset<0 ||
        !Number.isInteger(limit) || limit<1 || limit>150) blocked()
    const {client,page}=current()
    await page.waitForLoadState('domcontentloaded')
    const id=await identity()
    const {nodes:ax}=await client.send('Accessibility.getFullAXTree')
    // Keep editable controls addressable without disclosing their descendants.
    const byId=new Map(ax.map(n=>[n.nodeId,n]))
    const hidden=new Set()
    function hide(id) {
      if(hidden.has(id)) return
      hidden.add(id)
      for(const child of byId.get(id)?.childIds??[]) hide(child)
    }
    for (const n of ax) {
      if (n.properties?.some(p=>p.name==='editable' && p.value?.value!==false) ||
          ['textbox','textfield','searchbox','spinbutton'].includes(n.role?.value)) {
        for(const child of n.childIds??[]) hide(child)
      }
    }
    const snap=buildSnapshot(ax.filter(n=>!hidden.has(n.nodeId)),mode,id.url)
    clear()
    const nodes=snap.nodes.slice(offset,offset+limit).map(({nodeId,value,...node})=>{
      if (node.ref) {
        node.ref='@e'+(++serial)
        refs.set(node.ref,{node,backendNodeId:Number(nodeId)})
      }
      return node
    })
    const text=readablePageNames(ax).filter(n=>n.role.toLowerCase()==='statictext')
      .map(n=>n.name).join('\n').slice(0,24000)
    const items=await page.locator('li:visible').evaluateAll(els=>els.slice(0,100)
      .map(el=>({title:el.innerText.trim().slice(0,255)})).filter(x=>x.title))
    const links=nodes.filter(n=>n.linkUrl).map(n=>({title:n.name,url:n.linkUrl,ref:n.ref}))
    return {...id,nodes,text,items,links,nextOffset:offset+limit<snap.nodes.length?offset+limit:-1}
  }
  async function target(ref) {
    const record=refs.get(ref)
    if (!record || record.node.disabled) blocked()
    const {client}=current()
    const {object}=await client.send('DOM.resolveNode',{backendNodeId:record.backendNodeId})
    return async (fn,...args) => {
      const result=await client.send('Runtime.callFunctionOn',{objectId:object.objectId,
        functionDeclaration:fn.toString(),arguments:args.map(value=>({value})),returnByValue:true})
      if(result.exceptionDetails) blocked()
      return result.result.value
    }
  }
  async function fill(fields) {
    const actions=[]
    for (const field of parseFormFields({fields})) {
      const run=await target(field.ref)
      if(!await run(function(){return this.isConnected && this.type!=='password' && this.type!=='file'})) blocked()
      if(await run(formFieldOperation,field,'validate')) blocked()
      actions.push({field,run})
    }
    for(const item of actions){
      const result=await item.run(formFieldOperation,item.field,'set')
      if(typeof result==='string') blocked()
      item.selected=result?.selectedValue
    }
    for(const {run,field,selected} of actions) if(await run(formFieldOperation,field,'verify',selected)) blocked()
    return {...await observe(),fields:fields.map(f=>({ref:f.ref,status:'success'}))}
  }
  async function call(tool,input={}) {
    switch(tool){
      case 'browserOpenTab':
      case 'browserReadPage':
        await open(input.url)
        return observe()
      case 'browserNavigate':
        check(input.url)
        if(!active) await open(input.url)
        else {
          clear()
          await current().page.goto(input.url,{waitUntil:'domcontentloaded'})
        }
        return observe()
      case 'browserSnapshot': return observe({mode:'interactive',...input})
      case 'browserDownloads': return {downloads:[...downloads]}
      case 'browserCurrentUrl': return identity()
      case 'browserListTabs': {
        const result=[]
        for(const [id,{page}] of tabs) result.push({id,url:check(page.url()).href,title:await page.title(),active:id===active,taskOwned:true})
        return {tabs:result,activeTabId:active??''}
      }
      case 'browserSwitchTab':
        if (!tabs.has(input.tabId)) blocked()
        clear()
        active=input.tabId
        await current().page.bringToFront()
        return observe()
      case 'browserCloseTab': {
        const tab=tabs.get(input.tabId)
        if(!tab) blocked()
        await tab.page.close()
        tabs.delete(input.tabId)
        if(active===input.tabId) active=[...tabs.keys()].at(-1)
        clear()
        return {closed:true,activeTabId:active??''}
      }
      case 'browserDiscardTask':
        for(const {page} of tabs.values()) await page.close()
        tabs.clear()
        active=undefined
        clear()
        await context.clearCookies()
        return {discarded:true}
      case 'browserClick': {
        const node=refs.get(input.ref)?.node
        if (!node?.name || committing.test(node.name) || (input.intent && input.intent!=='activate')) blocked()
        if(node.role==='link') {
          if(!node.linkUrl) blocked()
          check(node.linkUrl)
        }
        const run=await target(input.ref)
        const {page}=current()
        const ready = node.linkUrl && node.linkUrl!==page.url() ? page.waitForURL(node.linkUrl).catch(()=>false) : null
        const clicked=await run(function(href){
          if(!this.isConnected || this.matches(':disabled, [type=submit], [type=file], [type=password], [download]')) return false
          if(this.closest('form') && this.tagName==='BUTTON' && this.type!=='button') return false
          if(this.tagName==='A' && (!href || this.href!==href || this.target)) return false
          if(this.tagName!=='A' && this.closest('a, [formaction]')) return false
          if (this.tagName==='OPTION') {
            this.selected=true
            this.parentElement.dispatchEvent(new Event('change',{bubbles:true}))
          } else this.click()
          return true
        },node.linkUrl??'')
        if(!clicked || await ready===false) blocked()
        return observe()
      }
      case 'browserType': return fill([{ref:input.ref,action:'fill',value:input.text}])
      case 'browserFillForm': return fill(input.fields)
      default: blocked()
    }
  }
  return {call,close:()=>browser.close()}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const worker=await start()
  try {
    for await (const line of createInterface({input:process.stdin})) {
      try {
        const {tool,input}=JSON.parse(line)
        const output=await worker.call(tool,input)
        process.stdout.write(JSON.stringify({output})+'\n')
      } catch { process.stdout.write('{"error":true}\n') }
    }
  } finally { await worker.close() }
}

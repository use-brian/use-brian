import {test} from 'node:test'
import assert from 'node:assert/strict'
import {start} from './worker.mjs'
test('real browser, scoped references, navigation and form boundaries',async t=>{
  const worker=await start()
  t.after(worker.close)
  const call=worker.call
  const url='https://demo.brian.invalid/paper/open'
  for(const invalid of ['file:///invalid','http://127.0.0.1:8080/','https://example.org',url.replace('demo.', 'user@demo.')]){
    await assert.rejects(call('browserNavigate',{url:invalid}))
  }
  const page=await call('browserNavigate',{url})
  assert.equal(page.title,'paper bulletin')
  assert.equal(page.items.length,2)
  const field=(snapshot,name)=>snapshot.nodes.find(n=>n.ref&&n.name===name).ref
  await assert.rejects(call('browserClick',{ref:field(page,'Send')}))
  const typed=await call('browserType',{ref:field(page,'Draft'),text:'private draft'})
  assert.ok(!JSON.stringify(typed).includes('private draft'))
  await assert.rejects(call('browserClick',{ref:page.links[0].ref}))
  const fields=[{action:'check',ref:field(typed,'Review'),checked:true},{action:'select',ref:field(typed,'Team'),value:'Support'}]
  await assert.rejects(call('browserFillForm',{fields:[fields[0],fields[0]]}))
  const filled=await call('browserFillForm',{fields})
  assert.equal(filled.fields.length,2)
  assert.equal(filled.nodes.find(n=>n.ref&&n.name==="Review").checked,true)
  const clicked=await call('browserClick',{ref:filled.links[0].ref})
  assert.equal(clicked.title,'paper details')
  const other=await call('browserOpenTab',{url:url.replace('open','closed')})
  assert.equal((await call('browserListTabs')).tabs.length,2)
  await call('browserSwitchTab',{tabId:page.tabId})
  assert.equal((await call('browserCurrentUrl')).url,clicked.url)
  await call('browserCloseTab',{tabId:other.tabId})
  await call('browserDiscardTask')
  await assert.rejects(call('browserSnapshot'))
})

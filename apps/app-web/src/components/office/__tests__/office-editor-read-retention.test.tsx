// @vitest-environment jsdom
import {act,useEffect} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {snapshotToYDoc,appendOfficeCommand,officeCommandIds,yDocToSnapshot,type OfficeArtifactSnapshot,type OfficeCommand,type PdfSnapshot} from '@use-brian/office-model';
import type {Doc} from 'yjs';
import {OfficeEditorShell} from '../office-editor-shell';
import {documentFixture,presentationFixture,spreadsheetFixture,uid} from './editor-fixtures';
import {I18nProvider} from '@/lib/i18n/client';
import {en} from '@/lib/i18n/dictionaries/en';
import {confirmDialog} from '@/components/ui/confirm-dialog';
vi.mock('@/components/ui/confirm-dialog',()=>({confirmDialog:vi.fn()}));
import {awaitOfficeJob} from '@/lib/office/job-stream';
import {loadSurfaceCache,readSurfaceCache,resetSurfaceCache,markSurfaceCacheStale,invalidateSurfaceCache} from '@/lib/surface-cache';
import {officeArtifactCacheKey,officeSnapshotCacheKey,officeListCacheKey} from '@/lib/surface-prefetch';
import {attachOfficeMetadata} from '@/lib/office/metadata';
import {appendOfflineCommand,loadOfflinePackage,quarantineOfflineWork,removeOfflineJournalEntry} from '@/lib/office/offline';
import type {LoadedOfficeOfflinePackage} from '@/lib/office/offline';
const state=vi.hoisted(()=>({viewer:'viewer-a',workspace:'workspace-a',search:'',doc:null as Doc|null,fetch:vi.fn(),command:null as ((command:OfficeCommand)=>void)|null,collabTarget:null as string|null,accessDenied:false,disconnected:false}));
vi.mock('@/lib/user',()=>({getUserInfo:()=>({id:state.viewer})}));
vi.mock('@/lib/auth-fetch',()=>({authFetch:(...args:unknown[])=>state.fetch(...args)}));
vi.mock('@/lib/workspace-context',()=>({useOptionalWorkspaceContext:()=>({workspaceId:state.workspace,me:{id:state.viewer}})}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:vi.fn(),replace:vi.fn(),back:vi.fn(),forward:vi.fn(),prefetch:vi.fn()}),usePathname:()=>'/office',useSearchParams:()=>new URLSearchParams(state.search)}));
vi.mock('next/link',()=>({default:({children,href}:{children:React.ReactNode;href:string})=><a href={href}>{children}</a>}));
vi.mock('@/components/doc/doc-sidebar-data',()=>({useSidebarData:()=>({sidebarCollapsed:false,setSidebarCollapsed:vi.fn()})}));
vi.mock('@/lib/collab/use-collab-provider',()=>({useCollabProvider:(target:string|null)=>{state.collabTarget=target;return {doc:target?state.doc:null,provider:null,status:state.disconnected?'disconnected':'connected',synced:Boolean(target&&state.doc),accessDenied:state.accessDenied};}}));
vi.mock('@/lib/collab/use-presence',()=>({usePresence:()=>[],usePublishPresenceIdentity:vi.fn(),usePublishPresenceActivity:vi.fn()}));
vi.mock('@/components/doc/presence-avatars',()=>({PresenceAvatars:()=>null}));
vi.mock('@/components/context/reclassify-context-dialog',()=>({ReclassifyContextButton:()=>null}));
vi.mock('@/components/chrome/dock-recorder',()=>({DockRecorderFallback:()=>null}));
vi.mock('@/lib/chat-dock-suppress',()=>({chatDockSuppression:{suppress:()=>()=>{}}}));
// Observe actual shell outputs/commands. SDK, bounded reads, cache and Yjs are
// real; rich-editor rendering and socket/device transport are separate adapters.
vi.mock('../document-editor',()=>({DocumentEditor:({snapshot,onCommand,onSelectTargets}:{snapshot:OfficeArtifactSnapshot;onCommand:(command:OfficeCommand)=>void;onSelectTargets:(ids:string[])=>void})=>{state.command=onCommand;return <div data-editor>{snapshot.title}{snapshot.family==='document'?JSON.stringify(snapshot.sections):null}<button onClick={()=>onSelectTargets(['block-a'])}>Select block</button></div>;}}));
vi.mock('../presentation-editor',()=>({PresentationEditor:({snapshot,onCommand}:{snapshot:OfficeArtifactSnapshot;onCommand:(command:OfficeCommand)=>Promise<boolean>})=>{state.command=onCommand;return <div data-editor>{snapshot.title}</div>;}}));
vi.mock('../presentation-presenter',()=>({PresentationPresenter:({snapshot}:{snapshot:OfficeArtifactSnapshot})=><div data-presenter>{snapshot.title}</div>}));
vi.mock('pdfjs-dist',()=>({GlobalWorkerOptions:{workerSrc:''},getDocument:()=>({promise:Promise.resolve({destroy:vi.fn(async()=>undefined)}),destroy:vi.fn(async()=>undefined)})}));
vi.mock('../pdf/page-canvas',()=>({PdfPageCanvas:()=> <div data-pdf-page-fixture/>}));
vi.mock('../office-review',()=>({OfficeReview:({onPresent}:{onPresent:()=>void})=><button onClick={onPresent}>Present fixture</button>}));
vi.mock('../job-activity',()=>({OfficeJobActivity:({targetIds}:{targetIds:string[]})=><div data-selection>{targetIds.join('|')}</div>}));
vi.mock('../template-routing-inspector',()=>({TemplateRoutingInspector:({onStateChange}:{onStateChange:(state:{ready:boolean;dirty:boolean;saving:boolean})=>void})=>{
  useEffect(()=>onStateChange({ready:true,dirty:false,saving:false}),[onStateChange]);
  return <button onClick={()=>onStateChange({ready:true,dirty:true,saving:false})}>Edit routing fixture</button>;
}}));
vi.mock('@/lib/office/job-stream',async importOriginal=>({...await importOriginal<typeof import('@/lib/office/job-stream')>(),awaitOfficeJob:vi.fn()}));
vi.mock('@/lib/office/offline',()=>({loadOfflinePackage:vi.fn(async()=>null),listOfflineJournal:vi.fn(async()=>[]),appendOfflineCommand:vi.fn(async()=>{}),removeOfflinePackage:vi.fn(async()=>{}),removeOfflineJournalEntry:vi.fn(async()=>{}),classifyOfficeReconnect:vi.fn(),materializeOfflineRecoverySnapshot:vi.fn(),officeOfflineDeviceId:vi.fn(async()=>"fixture-device"),quarantineOfflineWork:vi.fn(async()=>{})}));
(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
const artifact=()=>({artifactId:uid(1),title:'Protected artifact title',family:'document',role:'edit',version:1,lifecycleState:'active',...(state.search?{mode:'template'}:{})});
const snapshot=(title='Protected snapshot text')=>({...documentFixture(),workspaceId:state.workspace,title});
const live=(title?:string)=>({snapshot:snapshot(title),seq:1,baseVersion:1});
const response=(body:unknown,ttl='6000',status=200)=>new Response(JSON.stringify(body),{status,headers:{'Cache-Control':'private, no-store','X-Brian-Projection-Valid-For-Ms':ttl}});
const pending=()=>new Promise<Response>(()=>{});
const command=(text='Live edited title',commandId=uid(100)):OfficeCommand=>({kind:'updateText',artifactId:uid(1),commandId,actor:{type:'user',id:state.viewer},origin:'manual',baseVersion:1,targetId:uid(12),runs:[{...documentFixture().sections[0]!.header[0]!,text}]});
const artifactKey=()=>officeArtifactCacheKey(state.workspace,uid(1),state.viewer);
const snapshotKey=()=>officeSnapshotCacheKey(state.workspace,uid(1),state.viewer);
const reads=(suffix:string)=>state.fetch.mock.calls.filter(([url,init])=>url.endsWith(suffix)&&!init?.method);
let root:Root,host:HTMLDivElement;
beforeEach(()=>{vi.useFakeTimers();resetSurfaceCache();vi.clearAllMocks();vi.mocked(loadOfflinePackage).mockResolvedValue(null);state.viewer=uid(99);state.workspace=uid(2);state.search='';state.doc=null;state.command=null;state.collabTarget=null;state.accessDenied=false;state.disconnected=false;host=document.createElement('div');document.body.append(host);root=createRoot(host);});
afterEach(()=>{act(()=>root.unmount());state.doc?.destroy();host.remove();resetSurfaceCache();vi.useRealTimers();});
function setup(artifactTtl='6000',snapshotTtl=artifactTtl){state.fetch.mockImplementation(async(url:string)=>{
  if(url.endsWith('/snapshot'))return response(live(),snapshotTtl);
  if(url.endsWith('/comments/detach-missing'))return response({detached:0});
  if(url.endsWith('/comments'))return response({threads:[]});
  if(url.endsWith('/suggestions'))return response({suggestions:[]});
  return response({artifact:artifact()},artifactTtl);
});}
async function render(){await act(async()=>root.render(<I18nProvider locale="en" dict={en}><OfficeEditorShell workspaceId={state.workspace} artifactId={uid(1)}/></I18nProvider>));}
async function advance(ms:number){await act(async()=>vi.advanceTimersByTime(ms));}
async function click(label:string){await act(async()=>{const button=[...host.querySelectorAll('button')].find(row=>row.textContent===label||row.getAttribute('aria-label')===label);expect(button).toBeDefined();button!.click();});}

describe('[COMP:app-web/office-editor-shell] bounded online editor reads',()=>{
  it('forwards presentation acceptance, including declined stale-proof commands, as the actual promise',async()=>{
    const deck=presentationFixture();state.doc=snapshotToYDoc(deck);
    setup('800');const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response({snapshot:deck,seq:1,baseVersion:1},'800'))
      :url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),family:'presentation'}},'800')):normal(url));
    await render();const dispatch=state.command!;
    const {targetId:_target,runs:_runs,...common}=command() as Extract<OfficeCommand,{kind:'updateText'}>;
    const addition:OfficeCommand={...common,kind:'addSlide',index:1,slide:{...deck.slides[0],id:uid(180),objects:[],readingOrder:[]}};
    let accepted:unknown;
    await act(async()=>{const result=dispatch(addition);expect(result).toBeInstanceOf(Promise);accepted=await result;});
    expect(accepted).toBe(true);expect(officeCommandIds(state.doc!)).toHaveLength(1);
    vi.setSystemTime(Date.now()+801);state.fetch.mockImplementation(pending);
    await act(async()=>{const result=dispatch({...addition,commandId:uid(181)});expect(result).toBeInstanceOf(Promise);accepted=await result;});
    expect(accepted).toBe(false);expect(officeCommandIds(state.doc!)).toHaveLength(1);
    expect(state.fetch.mock.calls.filter(([url])=>url.endsWith('/commands'))).toHaveLength(0);
  });

  it('opens a ready version-zero PDF session without a generation job',async()=>{
    const {sections:_sections,...common}=documentFixture();
    const pdf:PdfSnapshot={...common,family:'pdf',templateVersionId:null,resources:[],title:'Fictional PDF form',
      source:{fileId:uid(300),sha256:'a'.repeat(64),byteLength:100,originalFileName:'fictional-form.pdf',pageCount:1},
      pages:[{id:uid(301),sourcePageIndex:0,mediaBox:{x:0,y:0,width:612,height:792},cropBox:{x:0,y:0,width:612,height:792},rotation:0,fields:[],overlays:[],placementTargets:[]}]};
    state.doc=snapshotToYDoc(pdf);
    setup();const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response({snapshot:pdf,seq:1,baseVersion:0}))
      :url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),family:'pdf',mode:'session',version:0,expiresAt:'2099-01-01T00:00:00.000Z'}}))
      :url.endsWith('/pdf/source')?Promise.resolve(new Response(new Uint8Array([37,80,68,70]),{headers:{'X-Brian-Media-Valid-For-Ms':'6000'}})):normal(url));
    await render();
    expect(host.querySelector('[data-pdf-editor]')).not.toBeNull();
    expect(state.collabTarget).toBe(`office:${uid(1)}`);
    expect(host.textContent).not.toContain(en.office.startFailedTitle);
    expect(host.textContent).not.toContain(en.office.moveToTrash);
    expect(host.textContent).toContain(en.office.pdf.sessionHelp);
    expect(host.querySelector('[data-selection]')).toBeNull(); // No durable conversation for a transient PDF session.
    expect([...host.querySelectorAll('button')].some(button=>button.getAttribute('aria-label')===en.office.pdf.sessionInfo)).toBe(true);
  });
  it.each(['focus','visibilitychange'])('retains the mounted editor and selection during %s revalidation',async event=>{
    setup();await render();await click('Select block');
    const editor=host.querySelector('[data-editor]');
    const normal=state.fetch.getMockImplementation()!;
    const finish:Array<()=>void>=[];
    state.fetch.mockImplementation((...args)=>new Promise(resolve=>finish.push(()=>resolve(normal(...args)))));
    await act(async()=>{(event==='focus'?window:document).dispatchEvent(new Event(event));});
    expect(host.querySelector('[data-editor]')).toBe(editor);
    expect(host.querySelector('[data-selection]')?.textContent).toBe('block-a');
    expect(state.collabTarget).toBe(`office:${uid(1)}`);
    await act(async()=>{finish.forEach(resolve=>resolve());});
    expect(host.querySelector('[data-editor]')).toBe(editor);
    expect(host.querySelector('[data-selection]')?.textContent).toBe('block-a');
  });
  it.each(['focus','visibilitychange'])('preserves the real spreadsheet cell and worksheet selection on %s',async event=>{
    const workbook=spreadsheetFixture();
    workbook.worksheets.push({...workbook.worksheets[0],id:uid(190),name:'Second sheet',cells:workbook.worksheets[0].cells.map((cell,index)=>({...cell,id:uid(200+index)}))});
    setup();const normal=state.fetch.getMockImplementation()!;
    const read=async(url:string)=>url.endsWith('/snapshot')?response({snapshot:workbook,seq:1,baseVersion:0})
      :url.endsWith(`/artifacts/${uid(1)}`)?response({artifact:{...artifact(),family:'spreadsheet',version:0,mode:'template'}}):normal(url);
    state.fetch.mockImplementation(read);await render();
    await click('Second sheet');
    await act(async()=>{host.querySelector<HTMLElement>('[data-cell-address="A2"]')!.click();});
    const grid=host.querySelector('[role="grid"]');
    const selected=()=>host.querySelector(`[aria-label="${en.office.cellReference}"]`)?.textContent;
    expect(selected()).toBe('A2');
    const finish:Array<()=>void>=[];
    state.fetch.mockImplementation((url:string)=>new Promise(resolve=>finish.push(()=>resolve(read(url)))));
    await act(async()=>{(event==='focus'?window:document).dispatchEvent(new Event(event));});
    expect(host.querySelector('[role="grid"]')).toBe(grid);expect(selected()).toBe('A2');
    await act(async()=>{finish.forEach(resolve=>resolve());});
    expect(host.querySelector('[role="grid"]')).toBe(grid);expect(selected()).toBe('A2');
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Second sheet');
  });
  it.each(['delayed expiry','role','lifecycle'] as const)('declines worksheet deletion when confirmation straddles %s without replay',async reason=>{
    const workbook=spreadsheetFixture();
    workbook.worksheets.push({...structuredClone(workbook.worksheets[0]),id:uid(190),name:'Second sheet'});
    state.doc=snapshotToYDoc(workbook);
    setup('800');const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response({snapshot:workbook,seq:1,baseVersion:1},'800'))
      :url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),family:'spreadsheet'}},'800')):normal(url));
    let confirm!:(value:boolean)=>void;
    vi.mocked(confirmDialog).mockImplementation(()=>new Promise(resolve=>{confirm=resolve;}));
    await render();
    await act(async()=>host.querySelector<HTMLElement>('[data-cell-address="A2"]')!.click());
    await click(en.office.deleteWorksheet);
    if(reason==='delayed expiry'){
      // Jump the wall clock without running renewal/expiry timers: the queued
      // dialog callback must recheck proof, not trust the still-painted grid.
      vi.setSystemTime(Date.now()+801);
      state.fetch.mockImplementation(pending);
    }else{
      state.fetch.mockImplementation((url:string)=>url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),family:'spreadsheet',...(reason==='role'?{role:'view'}:{lifecycleState:'trashed'})}},'800')):pending());
      await act(async()=>markSurfaceCacheStale(artifactKey()));
    }
    await act(async()=>confirm(true));
    expect(officeCommandIds(state.doc!)).toHaveLength(0);
    expect(yDocToSnapshot(state.doc!)).toEqual(workbook);
    expect(state.fetch.mock.calls.filter(([url])=>url.endsWith('/commands'))).toHaveLength(0);
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).not.toBe('Second sheet');
    if(host.querySelector('[role="grid"]')){
      expect(host.querySelector('[aria-label="Cell reference"]')?.textContent).toBe('A2');
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(en.office.worksheetChangeNotApplied);
    }
    state.fetch.mockImplementation(pending);await advance(801);
    expect(host.querySelector('[role="grid"]')).toBeNull();
    expect(host.textContent).not.toContain('Use Brian');
    expect(state.collabTarget).toBeNull();
    expect(officeCommandIds(state.doc!)).toHaveLength(0);
  });
  it('does not report a durably queued worksheet command as declined when its proof expires during journaling',async()=>{
    const workbook=spreadsheetFixture();state.doc=snapshotToYDoc(workbook);state.disconnected=true;
    setup('800');const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response({snapshot:workbook,seq:1,baseVersion:1},'800'))
      :url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),family:'spreadsheet'}},'800')):normal(url));
    vi.mocked(appendOfflineCommand).mockImplementationOnce(async()=>{vi.setSystemTime(Date.now()+801);});
    await render();await click(en.office.addWorksheet);
    expect(appendOfflineCommand).toHaveBeenCalledTimes(1);
    expect(officeCommandIds(state.doc!)).toHaveLength(0); // No protected live mutation after expiry.
    expect(host.querySelector('[role="alert"]')).toBeNull(); // Already queued, not safe to invite another command.
    state.fetch.mockImplementation(pending);await advance(801);
    expect(host.querySelector('[role="grid"]')).toBeNull();expect(state.collabTarget).toBeNull();
  });
  it('does not let repeated focus renew a stalled projection deadline',async()=>{
    setup('800');await render();state.fetch.mockImplementation(pending);
    await act(async()=>window.dispatchEvent(new Event('focus')));
    await advance(400);await act(async()=>window.dispatchEvent(new Event('focus')));
    expect(host.querySelector('[data-editor]')).not.toBeNull();
    await advance(401);expect(host.querySelector('[data-editor]')).toBeNull();
    expect(state.collabTarget).toBeNull();
  });
  it.each(['artifact','snapshot'])('removes working content and collaboration when the %s expires, and clears selection before renewal',async kind=>{
    setup(kind==='artifact'?'800':'6000',kind==='snapshot'?'800':'6000');await render();await click('Select block');expect(host.querySelector('[data-selection]')?.textContent).toBe('block-a');
    const oldCommand=state.command!;state.fetch.mockImplementation(pending);await advance(801);
    expect(host.querySelector('[data-editor]')).toBeNull();expect(host.textContent).not.toContain('Protected snapshot text');expect(state.collabTarget).toBeNull();
    if(kind==='artifact')expect(host.textContent).not.toContain('Protected artifact title');
    await act(async()=>oldCommand(command()));expect(state.fetch.mock.calls.filter(([url])=>url.endsWith('/commands'))).toHaveLength(0);
    setup();await act(async()=>{invalidateSurfaceCache(kind==='artifact'?artifactKey():snapshotKey());});
    expect(host.querySelector('[data-editor]')).not.toBeNull();expect(host.querySelector('[data-selection]')?.textContent).toBe('');
  });
  it.each([401,403,404,409])('removes the working editor after a snapshot renewal returns %s',async status=>{
    setup();await render();const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response({error:status===409?'office_projection_changed':'denied'},'0',status)):normal(url));
    await act(async()=>markSurfaceCacheStale(snapshotKey()));expect(host.querySelector('[data-editor]')).toBeNull();expect(state.collabTarget).toBeNull();
  });
  it.each(['artifact','snapshot'])('recovers a cold %s projection conflict using fresh proofs for both reads',async kind=>{
    setup();const normal=state.fetch.getMockImplementation()!;let conflict=true;
    state.fetch.mockImplementation((url:string)=>url.endsWith(kind==='artifact'?`/artifacts/${uid(1)}`:'/snapshot')&&conflict?Promise.resolve(response({error:'office_projection_changed'},'0',409)):normal(url));
    await render();
    expect(host.querySelector('[data-office-shell-state="loading"]')).not.toBeNull();
    expect(host.textContent).not.toContain('Protected');expect(state.collabTarget).toBeNull();
    expect(readSurfaceCache(artifactKey()).data).toBeUndefined();expect(readSurfaceCache(snapshotKey()).data).toBeUndefined();
    conflict=false;await advance(250);
    expect(host.querySelector('[data-editor]')).not.toBeNull();
    expect(reads(`/artifacts/${uid(1)}`)).toHaveLength(2);expect(reads('/snapshot')).toHaveLength(2);
  });
  it('purges a refresh conflict immediately and resets the retry budget after success',async()=>{
    setup();await render();await click('Select block');
    const oldCommand=state.command!;
    for(let round=0;round<4;round++){
      const normal=state.fetch.getMockImplementation()!;let conflict=true;
      state.fetch.mockImplementation((url:string)=>url.endsWith(`/artifacts/${uid(1)}`)&&conflict?Promise.resolve(response({error:'office_projection_changed'},'0',409)):normal(url));
      await act(async()=>markSurfaceCacheStale(artifactKey()));
      expect(host.querySelector('[data-office-shell-state="loading"]')).not.toBeNull();expect(host.textContent).not.toContain('Protected');expect(state.collabTarget).toBeNull();
      expect(readSurfaceCache(artifactKey()).data).toBeUndefined();expect(readSurfaceCache(snapshotKey()).data).toBeUndefined();
      await act(async()=>oldCommand(command()));expect(state.fetch.mock.calls.filter(([url])=>url.endsWith('/commands'))).toHaveLength(0);
      conflict=false;await advance(250);expect(host.querySelector('[data-editor]')).not.toBeNull();expect(host.querySelector('[data-selection]')?.textContent).toBe('');
    }
  });
  it('rejects the pre-conflict sibling response and waits for both fresh proofs without an offline seed',async()=>{
    let stale!:(value:Response)=>void;let fresh!:(value:Response)=>void;
    vi.mocked(loadOfflinePackage).mockResolvedValue({savedAt:'2026-01-01',payload:{artifact:{...artifact(),title:'Private device title'},...live('Private device snapshot')}} as unknown as LoadedOfficeOfflinePackage);
    setup();const normal=state.fetch.getMockImplementation()!;let snapshots=0,rows=0;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?new Promise(resolve=>{if(++snapshots===1)stale=resolve;else fresh=resolve;})
      :url.endsWith(`/artifacts/${uid(1)}`)&&++rows===1?Promise.resolve(response({error:'office_projection_changed'},'0',409)):normal(url));
    await render();expect(host.textContent).not.toContain('Private device');
    await advance(250);
    await act(async()=>stale(response(live('Obsolete sibling'))));
    expect(readSurfaceCache(snapshotKey()).data).toBeUndefined();expect(host.textContent).not.toContain('Obsolete sibling');
    expect(host.querySelector('[data-office-shell-state="loading"]')).not.toBeNull();expect(state.collabTarget).toBeNull();
    await act(async()=>fresh(response(live('Fresh authorized snapshot'))));
    expect(host.textContent).toContain('Fresh authorized snapshot');expect(host.textContent).not.toContain('Private device');
  });
  it('bounds persistent projection conflicts to three retries without device fallback',async()=>{
    state.fetch.mockResolvedValue(response({error:'office_projection_changed'},'0',409));await render();
    await advance(250);await advance(500);await advance(1000);
    expect(reads('/snapshot')).toHaveLength(4);expect(host.querySelector('[data-office-shell-state="failed"]')).not.toBeNull();
    const count=state.fetch.mock.calls.length;await advance(10000);expect(state.fetch).toHaveBeenCalledTimes(count);expect(state.collabTarget).toBeNull();
  });
  it.each([['other_conflict',409],['office_projection_changed',403],['office_projection_changed',500]] as const)('does not retry %s with status %s',async(error,status)=>{
    state.fetch.mockResolvedValue(response({error},'0',status));await render();const count=state.fetch.mock.calls.length;await advance(2000);expect(state.fetch).toHaveBeenCalledTimes(count);
  });
  it.each(['viewer','artifact','unmount'])('cancels a projection retry on %s change',async reason=>{
    state.fetch.mockResolvedValue(response({error:'office_projection_changed'},'0',409));await render();
    state.fetch.mockImplementation(pending);
    if(reason==='unmount')act(()=>root.render(null));else if(reason==='viewer'){state.viewer='new-viewer';await render();}else await act(async()=>root.render(<I18nProvider locale="en" dict={en}><OfficeEditorShell workspaceId={state.workspace} artifactId={uid(999)}/></I18nProvider>));
    const count=state.fetch.mock.calls.length;await advance(2000);expect(state.fetch).toHaveBeenCalledTimes(count);
  });
  it('keeps content through transient refresh failure only until the original deadline',async()=>{
    setup('2000');await render();state.fetch.mockRejectedValue(new Error('offline'));await advance(1001);expect(host.querySelector('[data-editor]')).not.toBeNull();await advance(1000);expect(host.querySelector('[data-editor]')).toBeNull();
  });
  it('inherits the list deadline, starts both reads immediately, and cannot resurrect the old hint',async()=>{
    const key=officeListCacheKey(state.workspace,'active',state.viewer);
    await loadSurfaceCache(key,async()=>attachOfficeMetadata([artifact()],1000,performance.now(),state.viewer));await advance(500);state.fetch.mockImplementation(pending);await render();
    expect(host.textContent).toContain('Protected artifact title');expect(reads(`/artifacts/${uid(1)}`)).toHaveLength(1);expect(reads('/snapshot')).toHaveLength(1);
    await advance(501);expect(host.textContent).not.toContain('Protected artifact title');await render();expect(host.textContent).not.toContain('Protected artifact title');expect(readSurfaceCache(artifactKey()).data).toBeUndefined();
  });
  it('bounds live Yjs edits to the snapshot read without renewing it',async()=>{
    state.doc=snapshotToYDoc(snapshot());setup('6000','800');await render();await advance(400);
    act(()=>appendOfficeCommand(state.doc!,command()));expect(host.textContent).toContain('Live edited title');state.fetch.mockImplementation(pending);await advance(401);
    expect(host.textContent).not.toContain('Live edited title');expect(state.collabTarget).toBeNull();act(()=>appendOfficeCommand(state.doc!,command('Late live text',uid(101))));expect(host.textContent).not.toContain('Late live text');
  });
  it('closes presentation mode on expiry and does not reopen it after renewal',async()=>{
    const presentation=()=>response({snapshot:{...presentationFixture(),title:'Protected presentation'},seq:1,baseVersion:1},'800');
    const row=()=>response({artifact:{...artifact(),family:'presentation'}});
    state.fetch.mockImplementation(url=>Promise.resolve(url.endsWith('/snapshot')?presentation():row()));await render();await click(en.office.fileActions);await click('Present fixture');expect(host.querySelector('[data-presenter]')).not.toBeNull();
    state.fetch.mockImplementation(pending);await advance(801);expect(host.querySelector('[data-presenter]')).toBeNull();expect(host.textContent).not.toContain('Protected presentation');
    state.fetch.mockImplementation(url=>Promise.resolve(url.endsWith('/snapshot')?presentation():row()));await act(async()=>invalidateSurfaceCache(snapshotKey()));expect(host.querySelector('[data-editor]')).not.toBeNull();expect(host.querySelector('[data-presenter]')).toBeNull();
  });
  it('keeps keyboard history usable through a successful read renewal',async()=>{
    state.doc=snapshotToYDoc(snapshot());setup('2000');await render();
    act(()=>appendOfficeCommand(state.doc!,command()));expect(host.textContent).toContain('Live edited title');
    setup('6000');await advance(1001);await advance(1000);
    await act(async()=>document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true})));
    expect(host.querySelector('[data-editor]')).not.toBeNull();expect(host.textContent).not.toContain('Live edited title');
  });
  it('never adopts a delayed device package once an online read has established ownership',async()=>{
    let finish!:(value:LoadedOfficeOfflinePackage)=>void;vi.mocked(loadOfflinePackage).mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));setup('800');await render();state.fetch.mockImplementation(pending);await advance(801);
    await act(async()=>finish({savedAt:'2026-01-01T00:00:00Z',payload:{artifact:{...artifact(),title:'Old offline title'},...live('Old offline content')}} as unknown as LoadedOfficeOfflinePackage));
    expect(host.textContent).not.toContain('Old offline');expect(host.querySelector('[data-editor]')).toBeNull();expect(removeOfflineJournalEntry).not.toHaveBeenCalled();
  });
  it('rejects obsolete responses after switching viewers',async()=>{
    let finish!:(value:Response)=>void;setup();await render();state.fetch.mockImplementation(url=>url.endsWith('/snapshot')?new Promise(resolve=>{finish=resolve;}):pending());await act(async()=>markSurfaceCacheStale(snapshotKey()));const oldKey=snapshotKey();state.viewer='viewer-b';state.fetch.mockImplementation(pending);await render();await act(async()=>finish(response(live('Old viewer text'))));
    expect(host.textContent).not.toContain('Old viewer text');expect(readSurfaceCache(oldKey).data).toBeUndefined();
  });
  it('purges the live projection and quarantines explicit offline work on typed socket revocation',async()=>{
    state.doc=snapshotToYDoc(snapshot());setup();await render();expect(host.querySelector('[data-editor]')).not.toBeNull();expect(state.collabTarget).toBe(`office:${uid(1)}`);
    state.accessDenied=true;await render();
    expect(host.querySelector('[data-editor]')).toBeNull();expect(state.collabTarget).toBeNull();
    expect(readSurfaceCache(artifactKey()).data).toBeUndefined();expect(readSurfaceCache(snapshotKey()).data).toBeUndefined();
    expect(vi.mocked(quarantineOfflineWork)).toHaveBeenCalledWith(uid(1),{workspaceId:state.workspace,userId:state.viewer});
  });
});

describe('[COMP:app-web/office-editor-shell] bounded command readback',()=>{
  it('ignores a command snapshot acknowledgement and renders only the bounded GET readback',async()=>{
    setup();await render();const normal=state.fetch.getMockImplementation()!;let finish!:(value:Response)=>void;
    state.fetch.mockImplementation((url:string,init:RequestInit)=>url.endsWith('/commands')?Promise.resolve(response(live('Unbounded acknowledgement'))):url.endsWith('/snapshot')?new Promise(resolve=>{finish=resolve;}):normal(url,init));
    await act(async()=>state.command!(command()));expect(reads('/snapshot')).toHaveLength(2);expect(host.textContent).not.toContain('Unbounded acknowledgement');
    await act(async()=>finish(response(live('Authorized readback'),'400')));expect(host.textContent).toContain('Authorized readback');state.fetch.mockImplementation(pending);await advance(401);expect(host.textContent).not.toContain('Authorized readback');
  });
  it.each(['expiry','viewer','unmount','role'] as const)('does not read back a command acknowledgement after losing %s',async reason=>{
    setup('800');await render();let finish!:(value:Response)=>void;state.fetch.mockImplementation((url:string)=>url.endsWith('/commands')?new Promise(resolve=>{finish=resolve;}):pending());await act(async()=>state.command!(command()));
    if(reason==='expiry')await advance(801);else if(reason==='viewer'){state.viewer='viewer-b';await render();}else if(reason==='unmount')act(()=>root.render(null));else{
      state.fetch.mockImplementation(url=>url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),role:'view'}})):pending());await act(async()=>markSurfaceCacheStale(artifactKey()));
    }
    const count=reads('/snapshot').length;await act(async()=>finish(response(live('Late command result'))));expect(reads('/snapshot')).toHaveLength(count);expect(host.textContent).not.toContain('Late command result');
  });
  it('drains a snapshot request already in flight before starting the command readback',async()=>{
    setup();await render();let finish!:(value:Response)=>void;let requests=0;const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string,init:RequestInit)=>url.endsWith('/commands')?Promise.resolve(response(live('Ack'))):url.endsWith('/snapshot')?(++requests===1?new Promise(resolve=>{finish=resolve;}):Promise.resolve(response(live('Fresh command read')))):normal(url,init));
    await act(async()=>markSurfaceCacheStale(snapshotKey()));await act(async()=>state.command!(command()));expect(requests).toBe(1);await act(async()=>finish(response(live('Pre-command read'))));expect(requests).toBe(2);expect(host.textContent).toContain('Fresh command read');
  });
  it.each(['current','expired'])('initializes a template through readback only while the opening artifact is %s',async stateAtAck=>{
    state.search='templateId=template-a';let finish!:(value:Response)=>void;let readsStarted=0;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/draft/initialize')?new Promise(resolve=>{finish=resolve;}):url.endsWith('/snapshot')?Promise.resolve(++readsStarted===1?response({error:'artifact_not_ready'},'0',409):response(live('Initialized readback'))):url.endsWith('/comments')?Promise.resolve(response({threads:[]})):url.endsWith('/suggestions')?Promise.resolve(response({suggestions:[]})):Promise.resolve(response({artifact:artifact()},'800')));
    await render();expect(state.fetch.mock.calls.filter(([url])=>url.endsWith('/draft/initialize'))).toHaveLength(1);
    if(stateAtAck==='expired'){state.fetch.mockImplementation(pending);await advance(801);}
    const count=reads('/snapshot').length;await act(async()=>finish(response(live('Initialization acknowledgement'))));expect(host.textContent).not.toContain('Initialization acknowledgement');
    if(stateAtAck==='current'){expect(reads('/snapshot')).toHaveLength(count+1);expect(host.textContent).toContain('Initialized readback');}else{expect(reads('/snapshot')).toHaveLength(count);expect(host.querySelector('[data-editor]')).toBeNull();}
  });
});


describe('template publication acknowledgement',()=>{
  async function openTemplate(){
    state.search='templateId=template-a';setup();
    const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/compile')?Promise.resolve(response({jobId:'compile-job'})):normal(url));
    await render();
  }
  it('announces completed publication persistently, blocks duplicates, and clears on routing edit',async()=>{
    let finish!:(job: {status:string})=>void;
    vi.mocked(awaitOfficeJob).mockImplementation(()=>new Promise(resolve=>{finish=resolve as typeof finish;}));
    await openTemplate();await click(en.office.templateAdmit);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
    expect(host.textContent).toContain(en.office.templateCompiling);
    await act(async()=>finish({status:'completed'}));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(en.office.templatePublished);
    expect([...host.querySelectorAll('button')].find(b=>b.textContent===en.office.templateAdmit)?.disabled).toBe(true);
    await render();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(en.office.templatePublished);
    await click('Edit routing fixture');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
  });
  it('clears success on a content edit but not an identical snapshot readback',async()=>{
    vi.mocked(awaitOfficeJob).mockResolvedValue({status:'completed'} as Awaited<ReturnType<typeof awaitOfficeJob>>);
    await openTemplate();await click(en.office.templateAdmit);
    await act(async()=>{markSurfaceCacheStale(snapshotKey());window.dispatchEvent(new Event('focus'));});
    expect(host.querySelector('[role="status"]')?.textContent).toBe(en.office.templatePublished);
    const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response(live('Edited content'))):normal(url));
    await act(async()=>{markSurfaceCacheStale(snapshotKey());window.dispatchEvent(new Event('focus'));});
    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
  });
  it.each(['failed','cancelled','queued'])('does not call a %s job published and permits retry',async status=>{
    vi.mocked(awaitOfficeJob).mockResolvedValue({status} as Awaited<ReturnType<typeof awaitOfficeJob>>);
    await openTemplate();await click(en.office.templateAdmit);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
    expect(host.textContent).toContain(en.office.templateCompileFailed);
    vi.mocked(awaitOfficeJob).mockResolvedValue({status:'completed'} as Awaited<ReturnType<typeof awaitOfficeJob>>);
    await click(en.office.templateCompileFailed);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(en.office.templatePublished);
  });
  it('does not acknowledge an older publication after content changes while compiling',async()=>{
    let finish!:(job: {status:string})=>void;
    vi.mocked(awaitOfficeJob).mockImplementation(()=>new Promise(resolve=>{finish=resolve as typeof finish;}));
    await openTemplate();await click(en.office.templateAdmit);
    const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/snapshot')?Promise.resolve(response(live('Newer edit'))):normal(url));
    await act(async()=>{markSurfaceCacheStale(snapshotKey());window.dispatchEvent(new Event('focus'));});
    await act(async()=>finish({status:'completed'}));
    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
    expect([...host.querySelectorAll('button')].find(b=>b.textContent===en.office.templateAdmit)?.disabled).toBe(false);
  });
  it('preserves retry when the compilation request fails',async()=>{
    await openTemplate();
    const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith('/compile')?Promise.reject(new Error('network failure')):normal(url));
    await click(en.office.templateAdmit);
    expect(host.textContent).toContain(en.office.templateCompileFailed);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
  });
  it('does not acknowledge completion after edit authority is revoked',async()=>{
    let finish!:(job: {status:string})=>void;
    vi.mocked(awaitOfficeJob).mockImplementation(()=>new Promise(resolve=>{finish=resolve as typeof finish;}));
    await openTemplate();await click(en.office.templateAdmit);
    const normal=state.fetch.getMockImplementation()!;
    state.fetch.mockImplementation((url:string)=>url.endsWith(`/artifacts/${uid(1)}`)?Promise.resolve(response({artifact:{...artifact(),role:'view'}})):normal(url));
    await act(async()=>{markSurfaceCacheStale(artifactKey());window.dispatchEvent(new Event('focus'));});
    await act(async()=>finish({status:'completed'}));
    expect(host.textContent).not.toContain(en.office.templatePublished);
  });
  it('does not display completion after viewer ownership changes',async()=>{
    let finish!:(job: {status:string})=>void;
    vi.mocked(awaitOfficeJob).mockImplementation(()=>new Promise(resolve=>{finish=resolve as typeof finish;}));
    await openTemplate();await click(en.office.templateAdmit);
    state.viewer=uid(98);await render();
    await act(async()=>finish({status:'completed'}));
    expect(host.textContent).not.toContain(en.office.templatePublished);
  });
});

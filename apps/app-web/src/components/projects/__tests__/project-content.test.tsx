// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
const ports=vi.hoisted(()=>({get:vi.fn(),push:vi.fn(),stash:vi.fn(),assistants:vi.fn()}));
vi.mock('@/lib/api/views',async original=>({...await original<typeof import('@/lib/api/views')>(),listWorkspaceAssistants:ports.assistants}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:ports.push})}));
vi.mock('@/lib/api/context-scopes',()=>({getProjectContent:ports.get}));
let viewer='person';
vi.mock('@/lib/chat-handoff',()=>({chatHandoffScope:()=>viewer,stashChatHandoff:ports.stash,personalChatHandoffPath:()=>'/fresh-chat'}));
vi.mock('@/components/ui/searchable-select', () => ({
  SearchableSelect: ({items, onValueChange}: {items: {value:string;label:string}[]; onValueChange:(id:string)=>void}) =>
    <>{items.map(item => <button key={item.value} onClick={() => onValueChange(item.value)}>{item.label}</button>)}</>,
}));
vi.mock('@/lib/i18n/client',async()=>{const {en}=await import('@/lib/i18n/dictionaries/en');return {useT:()=>en};});
import { ProjectContent } from '../project-content';
import { chatRosterCacheKey } from '@/lib/surface-prefetch';
import { invalidateSurfaceCache, resetSurfaceCache } from '@/lib/surface-cache';
let host:HTMLDivElement,root:Root;
const project={id:'project',workspaceId:'workspace',name:'Atlas',normalizedName:'atlas',description:null,icon:null,status:'active' as const,entityId:null};
const row={key:'task:one',id:'one',title:'Finish the prototype',snippet:'Review the draft',kind:'tasks',status:'blocked',updatedAt:null,target:{type:'brain',id:'one',primitive:'tasks'}};
const mount=async(status:'active'|'archived'='active')=>{await act(async()=>root.render(<ProjectContent project={{...project,status}}/>));};
const click=async(label:string)=>{const button=Array.from(host.querySelectorAll('button')).find(row=>row.textContent===label)!;await act(async()=>button.click());};
beforeEach(()=>{
 (globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 viewer='person';ports.assistants.mockResolvedValue([{id:'assistant',name:'Brian'}]);
 resetSurfaceCache();vi.clearAllMocks();ports.get.mockResolvedValue({items:[row],nextOffset:null});ports.stash.mockReturnValue('request');
 host=document.createElement('div');document.body.append(host);root=createRoot(host);
});
afterEach(()=>{act(()=>root.unmount());host.remove();});
describe('[COMP:app-web/project-content] project home',()=>{
 it('renders actual linked tasks with status and switches resource views',async()=>{
  await mount();expect(host.textContent).toContain('Finish the prototype');expect(host.textContent).toContain('Blocked');
  expect(host.querySelector('a')?.getAttribute('href')).toContain('one');
  await click('Knowledge');expect(ports.get).toHaveBeenLastCalledWith('workspace','project','knowledge','',0);
 });
 it('moves keyboard focus to the selected view and identifies its empty panel', async () => {
   ports.get.mockResolvedValue({items:[],nextOffset:null});
   await mount();
   const work = host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
   work.focus();
   await act(async () => work.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight',bubbles:true})));
   const knowledge = host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
   const panel = host.querySelector('[role="tabpanel"]');
   expect(document.activeElement).toBe(knowledge);
   expect(knowledge.textContent).toBe('Knowledge');
   expect(knowledge.getAttribute('aria-controls')).toBe(panel?.id);
   expect(panel?.textContent).toContain('No knowledge linked yet');
 });
 it('does not transfer the rendered project prompt to a different viewer',async()=>{
  await mount();viewer='other';await click('What should happen next?');
  expect(ports.stash).not.toHaveBeenCalled();expect(ports.push).not.toHaveBeenCalled();
 });
 it('launches a fresh project-context draft without auto-sending',async()=>{
  await mount();await click('What should happen next?');
  expect(ports.stash).toHaveBeenCalledWith(expect.objectContaining({contextProjectId:'project',draftOnly:true,assistantId:'assistant'}));
  expect(ports.push).toHaveBeenCalledWith('/fresh-chat');
 });
 it('requires a new choice when the selected Project assistant loses access', async () => {
   const retained = {id:'retained',name:'Planning assistant'};
   ports.assistants.mockResolvedValue([retained, {id:'removed',name:'Research assistant'}]);
   await mount();
   await click('Research assistant');
   ports.assistants.mockResolvedValue([retained]);
   await act(async () => invalidateSurfaceCache(chatRosterCacheKey('workspace', {contextProjectId:'project'})));
   expect(host.textContent).not.toContain('Research assistant');
   await click('What should happen next?');
   expect(ports.stash).not.toHaveBeenCalled();
   await click('Planning assistant');
   await click('What should happen next?');
   expect(ports.stash).toHaveBeenCalledWith(expect.objectContaining({assistantId:'retained'}));
 });
 it('keeps archived records readable and disables new project chat',async()=>{
  await mount('archived');expect(host.textContent).toContain(row.title);await click('What should happen next?');expect(ports.stash).not.toHaveBeenCalled();
 });
 it('shows retry on failure instead of a false empty result',async()=>{
  ports.get.mockRejectedValueOnce(new Error('unavailable'));await mount();expect(host.querySelector('[role="alert"]')).toBeTruthy();
  expect(host.textContent).not.toContain('No linked content');await click('Try again');expect(host.textContent).toContain(row.title);
 });
 it('paginates then resets to the first page when changing views',async()=>{
  ports.get.mockResolvedValueOnce({items:[row],nextOffset:30});await mount();await click('Next');
  expect(ports.get).toHaveBeenLastCalledWith('workspace','project','work','',30);
  await click('Recent');expect(ports.get).toHaveBeenLastCalledWith('workspace','project','recent','',0);
 });
});

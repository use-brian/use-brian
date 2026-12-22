// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttendedSourceSetup, SignedConnectorTools } from '../attended-source-setup';
import { I18nProvider } from '@/lib/i18n/client';
import { type Dictionary, en } from '@/lib/i18n/dictionaries/en';
import { ja } from '@/lib/i18n/dictionaries/ja';
import { zh } from '@/lib/i18n/dictionaries/zh';
import { zhCN } from '@/lib/i18n/dictionaries/zh-cn';
import { personalChatHandoffPath } from '@/lib/chat-handoff';
import { invalidateSurfaceCache } from '@/lib/surface-cache';
import { WORKSPACE_IDENTITY_REFRESH_EVENT } from '@/lib/workspace-identity-events';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), confirm: vi.fn(), saved: vi.fn(), changed: vi.fn(), viewer: { workspaceId: 'workspace-fixture', me: { id: 'viewer-fixture' }, role: 'owner' }, source: null as null | { id:string; connectorInstanceId:string; status:string; attendedProfile:string; setupAssistantId?:string } }));
vi.mock('@/lib/auth-fetch', () => ({ authFetch: mocks.fetch }));
vi.mock('@/lib/workspace-context', () => ({ useWorkspaceContext: () => mocks.viewer }));
vi.mock('@/components/ui/confirm-dialog', () => ({ confirmDialog: mocks.confirm }));
const t = en.attendedSourceSetup;
const directory = [{ id: 'assistant-fixture', name: 'Default', workspaceId: 'workspace-fixture' }];
const second = { id: 'assistant-other', name: 'Operations', workspaceId: 'workspace-fixture' };
vi.mock('@/app/w/[workspaceId]/studio/assistants/use-assistants-data', () => ({
 useAssistantsData: () => ({ assistants: directory }),
}));
async function selectAssistant(name: string) {
 const trigger = host.querySelector('[role=combobox]')!;
 await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
 const option = [...document.querySelectorAll<HTMLElement>('[role=option]')].find(item => item.textContent === name);
 expect(option).toBeDefined();
 await act(async () => {
   option!.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { pointerType: 'touch' }));
   option!.click();
 });
}
let host: HTMLDivElement, root: Root;
const qualified = {
 id: 'profile-fixture', connectorInstanceId: 'instance-fixture', status: 'qualified',
 attendedProfile: 'attended_governed_read_v1', setupAssistantId: second.id,
};
const overview = () => ({ workspaceId: mocks.viewer.workspaceId, actor: { userId: mocks.viewer.me.id, assistantId: 'assistant-fixture' }, validForMs: 30_000, sources: { state: mocks.source ? 'available' : 'unavailable', items: mocks.source ? [{...mocks.source}] : [] } });
const response = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
const commands = () => mocks.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
async function render(dict: Dictionary = en, locale: 'en'|'ja'|'zh'|'zh-CN' = 'en', instanceId = 'instance-fixture') { await act(async () => { root.render(<I18nProvider locale={locale} dict={dict}><AttendedSourceSetup instanceId={instanceId} onCredentialsSaved={mocks.saved} onSourceChanged={mocks.changed}/></I18nProvider>); }); }
const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
async function click(label: string) {
 const target = button(label);
 expect(target, label).toBeDefined();
 await act(async () => target!.click());
}
function expectCompact() {
 expect(host.querySelector('input, textarea, select, [role="combobox"]')).toBeNull();
}
async function start() {
 await render();
 await click(t.start);
}
async function input(label: string, value: string) { const wrapper = [...host.querySelectorAll('label')].find(item => item.firstChild?.textContent === label)!; const field = wrapper.querySelector('input,textarea')!; await act(async () => { Object.getOwnPropertyDescriptor(field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(field,value); field.dispatchEvent(new Event('input', { bubbles: true })); }); }
async function reviewDetails() {
 await click(t.prepare);
 expect(host.querySelector('input[type=password]')).toBeNull();
 const receipt = [...host.querySelectorAll('details')].find(item => item.textContent?.includes('brain.example'));
 expect(receipt?.open).toBe(false);
 for (const [label,value] of [[t.tenant,'fictional-tenant'],[t.audience,'https://source.example'],[t.sourceBaseUrl,'https://source.example/authorization'],[t.probeTool,'readRecord'],[t.probeInput,'{"id":"record-1"}']]) await input(label,value);
 await click(t.review);
 expectCompact();
 expect(button(t.apply)).toBeDefined();
 expect(button(t.revoke)).toBeDefined();
}
async function reviewed() {
 await start();
 await reviewDetails();
}
beforeEach(() => {
 mocks.viewer = { workspaceId: 'workspace-fixture', me: { id: 'viewer-fixture' }, role: 'owner' };
 directory.splice(1);
 mocks.source = null;
 mocks.confirm.mockReset().mockResolvedValue(true); mocks.saved.mockReset(); mocks.changed.mockReset();
 mocks.fetch.mockReset().mockImplementation(async (_url,init) => {
  if (init?.method !== 'POST') {
   const data = overview();
   data.actor.assistantId = new URL(_url, 'https://brain.example').searchParams.get('assistantId') ?? '';
   return response(data);
  }
  const body = JSON.parse(init.body);
  if (body.kind === 'connector.identity.prepare') return response({ issuer:'https://brain.example', publicJwks:{keys:[]} });
  if (body.kind === 'connector.source.review') { mocks.source={...qualified,status:'pending',setupAssistantId:body.assistantId}; return response({ profileId:'profile-fixture', reviewId:'review-fixture', expiresAt:new Date(Date.now()+60_000).toISOString(), connectorInstanceId:'instance-fixture', workspaceId:'workspace-fixture', userId:'viewer-fixture', assistantId:body.assistantId, state:'pending' }); }
  if (body.kind === 'connector.source.apply' && mocks.source) mocks.source.status = 'qualified';
  if(body.kind === 'connector.source.revoke') { if(mocks.source)mocks.source.status='revoked'; return response({revoked:true}); }
  return response({state:'qualified'});
 });
 invalidateSurfaceCache('application-management:'); host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); invalidateSurfaceCache('application-management:'); });
describe('[COMP:app-web/attended-source-setup] canonical owner setup', () => {
 for (const [locale,dict] of [['en',en],['ja',ja],['zh',zh],['zh-CN',zhCN]] as const) it(`shows the enabled assistant and private chat without setup fields in ${locale}`, async () => {
  directory.push(second);
  mocks.source = {...qualified};
  await render(dict,locale);
  const copy = dict.attendedSourceSetup;
  expectCompact();
  expect(host.textContent).toContain(copy.qualified);
  expect(host.textContent).toContain(copy.usingAssistant.replace('{assistant}', second.name));
  const link = host.querySelector('a');
  expect(link?.textContent).toContain(copy.openChat);
  expect(link?.getAttribute('href')).toBe(personalChatHandoffPath(mocks.viewer.workspaceId, second.id));
  expect(button(copy.manage)).toBeDefined();
  expect(button(copy.start)).toBeUndefined();
  expect(button(copy.revoke)).toBeUndefined();
  expect(commands()).toEqual([]);
 });
 it('offers setup on demand and hides the entire owner panel after losing ownership', async () => {
  await render();
  expectCompact();
  expect(host.textContent).toContain(t.notConfigured);
  await click(t.start);
  expect(host.querySelector('input[type=password]')).not.toBeNull();
  expect(host.querySelector('textarea,select')).toBeNull();
  mocks.viewer.role = 'admin';
  mocks.fetch.mockClear();
  await render();
  expect(host.childNodes).toHaveLength(0);
  expect(mocks.fetch).not.toHaveBeenCalled();
 });
 it.each([undefined, 'hidden-assistant'])('never guesses a chat destination for an unavailable approved assistant (%s)', async setupAssistantId => {
  mocks.source = {...qualified, setupAssistantId};
  await render();
  expectCompact();
  expect(host.querySelector('a')).toBeNull();
  expect(host.textContent).not.toContain(directory[0].name);
  expect(button(t.start)).toBeUndefined();
 });
 it('keeps credential replacement and confirmed revocation inside management', async () => {
  directory.push(second);
  mocks.source = {...qualified};
  await render();
  await click(t.manage);
  expectCompact();
  expect(button(t.refresh)).toBeDefined();
  expect(button(t.revoke)).toBeDefined();
  await click(t.replaceCredentials);
  await input(t.bearer,'discard-on-close');
  expect(host.querySelector('textarea')).toBeNull();
  await click(t.close);
  expectCompact();
  expect(button(t.revoke)).toBeUndefined();
  await click(t.manage);
  await click(t.replaceCredentials);
  expect(host.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('');
  await click(t.close);
  await click(t.manage);
  mocks.confirm.mockResolvedValueOnce(false);
  await click(t.revoke);
  expect(commands()).toEqual([]);
  await click(t.revoke);
  expect(commands()).toEqual([{kind:'connector.source.revoke', profileId:qualified.id}]);
  expect(host.textContent).toContain(t.revoked);
  expect(button(t.start)).toBeDefined();
  expect(host.querySelector('a')).toBeNull();
 });
 it.each(['ambiguous','failed'])('offers only recovery when the overview is %s', async mode => {
  directory.push(second);
  mocks.source = {...qualified};
  const data = overview();
  data.sources.items.push({...qualified, id:'another-profile'});
  mocks.fetch.mockResolvedValue(mode === 'ambiguous' ? response(data) : response({}, 503));
  await render();
  expect(host.querySelector('input[type=password],textarea')).toBeNull();
  if (mode === 'ambiguous') expectCompact();
  else expect(host.querySelector('details')?.open).toBe(false);
  expect(host.textContent).toContain(t.unavailable);
  expect(button(t.refresh)).toBeDefined();
  for (const action of [t.start, t.manage, t.apply, t.revoke]) expect(button(action)).toBeUndefined();
  expect(host.querySelector('a')).toBeNull();
 });
 it('allows a fresh scoped status check when the default management assistant is unavailable', async () => {
  directory.push(second);
  mocks.fetch.mockResolvedValueOnce(response({}, 403));
  await render();
  expect(button(t.start)).toBeUndefined();
  await act(async () => host.querySelector('summary')!.click());
  await selectAssistant(second.name);
  expect(new URL(mocks.fetch.mock.calls.at(-1)![0], 'https://brain.example').searchParams.get('assistantId')).toBe(second.id);
  expectCompact();
  expect(button(t.start)).toBeDefined();
  expect(commands()).toEqual([]);
 });
 it('does not prepare a connection while a typed credential is unsaved', async () => {
  await start();
  await input(t.bearer, 'fixture-secret');
  expect(button(t.prepare)).toBeUndefined();
  await click(t.cancel);
  expectCompact();
  await click(t.start);
  expect(host.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('');
  expect(commands()).toEqual([]);
 });
 it('identifies reviewed actions without implying that email pairing was enabled', async () => {
  mocks.source = {...qualified, attendedProfile:'attended_governed_actions_v1'};
  await render();
  await click(t.manage);
  expect(host.textContent).toContain(t.withActions);
  expect(host.textContent).not.toMatch(/email/i);
  expect(host.textContent).not.toContain(t.readOnly);
 });
 it('returns to the saved summary after replacing a credential without initiating another review', async () => {
  mocks.source = {...qualified};
  await render();
  await click(t.manage);
  await click(t.replaceCredentials);
  await input(t.bearer, 'fixture-replacement');
  await click(t.saveCredentials);
  expectCompact();
  expect(host.textContent).toContain(t.credentialUpdated);
  expect(host.textContent).not.toContain('fixture-replacement');
  expect(host.textContent).toContain(t.qualified);
  expect(commands()).toEqual([{authType:'bearer', bearerToken:'fixture-replacement'}]);
 });
 it('does not let a pending status read overwrite the newly enabled connection', async () => {
  await reviewed();
  const stale = overview();
  let finish!:(result:unknown)=>void;
  mocks.fetch.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await click(t.apply);
  expect(host.textContent).toContain(t.qualified);
  await act(async () => finish(response(stale)));
  expectCompact();
  expect(host.textContent).toContain(t.qualified);
  expect(button(t.apply)).toBeUndefined();
  expect(button(t.start)).toBeUndefined();
 });
 it('requires consent, shows the signing secret once and clears it on identity changes', async () => {
  await start(); await input(t.bearer,'fictional-secret');
  mocks.confirm.mockResolvedValueOnce(false);
  await click(t.pair); expect(commands()).toEqual([]);
  mocks.fetch.mockResolvedValueOnce(response({ signingSecret: 'A'.repeat(43) }));
  await click(t.pair);
  expect(commands()).toEqual([{authType:'bearer', bearerToken:'fictional-secret', generateSigningSecret:true}]);
  const field = () => host.querySelector<HTMLInputElement>('input[readonly]');
  expect(field()?.value).toBe('A'.repeat(43));
  await act(async () => { window.dispatchEvent(new CustomEvent(WORKSPACE_IDENTITY_REFRESH_EVENT)); });
  expect(field()).toBeNull();
 })
 it('writes bearer credentials to the exact workspace instance and clears the secret', async () => {
  await start(); await input(t.bearer,'fictional-secret'); await click(t.saveCredentials);
  expect(commands()).toEqual([{authType:'bearer',bearerToken:'fictional-secret'}]);
  expect(mocks.fetch.mock.calls.some(([url]) => url.endsWith('/workspaces/workspace-fixture/connectors/instance-fixture/credentials'))).toBe(true);
  expect((host.querySelector('input[type=password]') as HTMLInputElement).value).toBe(''); expect(mocks.saved).toHaveBeenCalledOnce(); expect(mocks.changed).not.toHaveBeenCalled(); expect(host.textContent).toContain(t.credentialsSaved);
 });
 it('requires exact human confirmation and applies only the saved review with its assistant', async () => {
  await reviewed(); expect(commands().map(item=>item.kind)).toEqual(['connector.identity.prepare','connector.source.review']);
  await click(t.apply); const confirmation=renderToStaticMarkup(mocks.confirm.mock.calls[0][0].content);
  expect(confirmation).toContain('fictional-tenant'); expect(confirmation).toContain('record-1'); expect(confirmation).toContain('review-fixture');
  expect(commands().at(-1)).toEqual({kind:'connector.source.apply',assistantId:'assistant-fixture',reviewId:'review-fixture'});
  expectCompact();
  expect(host.textContent).toContain(t.qualified);
  expect(button(t.apply)).toBeUndefined();
  expect(button(t.manage)).toBeDefined();
  expect(host.querySelector('a')?.getAttribute('href')).toBe(personalChatHandoffPath(mocks.viewer.workspaceId,directory[0].id));
 });
 it('at phone width requires a choice and binds preparation, review and apply to a non-primary assistant', async () => {
  host.style.width = '390px';
  directory.push(second);
  await render();
  expectCompact();
  const query = new URL(mocks.fetch.mock.calls[0][0], 'https://brain.example').searchParams;
  expect(query.get('connectorInstanceId')).toBe('instance-fixture');
  expect(query.has('assistantId')).toBe(false);
  await click(t.start);
  expect(host.querySelector('input[type=password]')).toBeNull();
  await selectAssistant('Operations');
  expect(host.textContent).toContain(second.name);
  await reviewDetails();
  await click(t.apply);
  expect(mocks.changed).toHaveBeenCalledTimes(2);
  expect(mocks.saved).not.toHaveBeenCalled();
  expect(commands().map(item=>item.assistantId)).toEqual([second.id,second.id,second.id]);
  expect(mocks.confirm.mock.calls[0][0].description).toContain(second.name);
 });
 it('clears credentials and identity when switching and refuses a mismatched overview',async()=>{
  directory.push(second);
  await start(); await selectAssistant('Default');
  await input(t.bearer,'fixture-secret'); await click(t.saveCredentials); await click(t.prepare);
  expect(host.textContent).toContain('brain.example');
  await click(t.back);
  mocks.fetch.mockResolvedValue(response(overview()));
  await selectAssistant('Operations');
  expect(host.textContent).not.toContain('brain.example');
  expect(host.querySelector('input[type=password]')).toBeNull();
  expect(host.textContent).toContain(t.unavailable);
 });
 it('recovers a pending setup after reload without offering an unverified apply or assistant change', async () => {
  directory.push(second);
  mocks.source = { id: 'pending-other', connectorInstanceId: 'instance-fixture', status: 'pending', attendedProfile: 'attended_governed_read_v1', setupAssistantId: 'assistant-fixture' };
  await render();
  expectCompact();
  expect(host.textContent).toContain(t.pendingRecovery);
  expect(host.textContent).toContain('Default');
  expect(button(t.start)).toBeUndefined();
  expect(button(t.apply)).toBeUndefined();
  await click(t.revoke);
  expect(mocks.changed).toHaveBeenCalledOnce();
  expect(mocks.confirm.mock.calls[0][0].description).toContain('Default');
  expect(commands()).toEqual([{kind:'connector.source.revoke',profileId:'pending-other'}]);
 });
 it('does not apply a declined review', async () => { mocks.confirm.mockResolvedValue(false); await reviewed(); await click(t.apply); expect(commands()).toHaveLength(2); });
 it('clears secrets and reviews on authority changes and ignores late preparation', async () => {
  await start(); let resolve!:(value:unknown)=>void;
  mocks.fetch.mockImplementation((_url,init)=>init?.method==='POST'?new Promise(done=>{resolve=done;}):Promise.resolve(response(overview())));
  await click(t.prepare); await act(async()=>window.dispatchEvent(new CustomEvent(WORKSPACE_IDENTITY_REFRESH_EVENT,{detail:{workspaceId:'workspace-fixture'}})));
  await act(async()=>resolve(response({issuer:'https://stale.example',publicJwks:{keys:[]}})));
  expect(host.textContent).not.toContain('stale.example'); expect((host.querySelector('input[type=password]') as HTMLInputElement|null)?.value ?? '').toBe('');
 });
 it('blocks further writes after an uncertain apply until status reconciliation', async () => {
  await reviewed();
  mocks.fetch.mockRejectedValueOnce(new Error('network'));
  await click(t.apply);
  expect(host.textContent).toContain(t.uncertain);
  expectCompact();
  for (const action of [t.apply, t.prepare, t.start, t.revoke]) expect(button(action)).toBeUndefined();
  const count=commands().length;
  await click(t.refresh);
  expect(commands()).toHaveLength(count);
  expect(host.textContent).not.toContain(t.uncertain);
  expect(host.textContent).toContain(t.pendingRecovery);
 });
 it('revokes an abandoned pending setup before allowing a new review',async()=>{await reviewed();await click(t.revoke);expect(commands().at(-1)).toEqual({kind:'connector.source.revoke',profileId:'profile-fixture'});expect(host.textContent).toContain(t.revoked); await click(t.start); expect(host.querySelector('input[type=password]')).not.toBeNull();});
 it('drops reviews when switching instances',async()=>{await reviewed();await render(en,'en','other-instance');expect(host.textContent).not.toContain('review-fixture');expect(button(t.apply)).toBeUndefined();});
});

describe('[COMP:app-web/attended-source-setup] signed workspace catalog', () => {
 async function showTools() {
  await act(async () => root.render(<I18nProvider locale="en" dict={en}><SignedConnectorTools instanceId="instance-fixture" /></I18nProvider>));
 }
 it('links to the reviewed assistant rather than the first one, without probing tools', async () => {
  directory.push(second);
  mocks.source = {id:'profile', connectorInstanceId:'instance-fixture', status:'qualified', attendedProfile:'attended_governed_read_v1', setupAssistantId:second.id};
  await showTools();
  const link = host.querySelector('a')!;
  expect(link.textContent).toContain(second.name);
  expect(link.getAttribute('href')).toBe('/w/workspace-fixture/studio/assistants?assistant=assistant-other&tab=tools&subTab=connectors&connectorInstanceId=instance-fixture');
  expect(host.textContent).not.toContain(en.connectorToolList.noTools);
  expect(mocks.fetch.mock.calls.every(([url]) => url.includes('/management?'))).toBe(true);
 });
 it('lets a member choose explicitly without reading owner setup', async () => {
  directory.push(second);
  mocks.viewer.role = 'admin';
  await showTools();
  expect(host.querySelector('a')).toBeNull();
  await selectAssistant(second.name);
  expect(host.querySelector('a')?.textContent).toContain(second.name);
  expect(mocks.fetch).not.toHaveBeenCalled();
 });
 it('does not infer approval from a revoked review', async () => {
  mocks.source = {id:'profile', connectorInstanceId:'instance-fixture', status:'revoked', attendedProfile:'attended_governed_read_v1', setupAssistantId:directory[0].id};
  await showTools();
  expect(host.querySelector('a')).toBeNull();
 });
});

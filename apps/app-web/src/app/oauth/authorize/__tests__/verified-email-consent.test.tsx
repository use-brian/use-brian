// @vitest-environment jsdom
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach,expect,it,vi} from 'vitest';
import {en} from '@/lib/i18n/dictionaries/en';
import {VerifiedEmailConsent} from '../verified-email-consent';

vi.mock('@/lib/i18n/client',()=>({useT:()=>en}));
vi.mock('@/lib/auth-fetch',()=>({getAccessToken:()=>'native-session'}));
vi.mock('@/lib/runtime-public-config',()=>({publicRuntimeConfig:()=>({apiUrl:'https://brian.example',primaryAuthUrl:'https://login.example'})}));
vi.mock('next/navigation',()=>({useSearchParams:()=>new URLSearchParams({req:'signed-review'})}));
afterEach(()=>vi.unstubAllGlobals());

it('displays the verified mailbox and the recipient before requesting consent',async()=>{
  const details={email:'reviewer@client.example',client:'https://flow.example'};
  const fetcher=vi.fn().mockResolvedValueOnce(Response.json(details)).mockResolvedValueOnce(new Response(null,{status:403}));
  vi.stubGlobal('fetch',fetcher);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const container=document.createElement('div'), root=createRoot(container);
  try {
    await act(async()=>root.render(<VerifiedEmailConsent/>));
    expect(container.textContent).toContain(details.email);
    expect(container.textContent).toContain(details.client);
    const allow=[...container.querySelectorAll('button')].find(b=>b.textContent===en.applicationConsent.allow);
    expect(allow).toBeDefined();
    await act(async()=>allow!.click());
    const init=fetcher.mock.calls[1][1];
    expect(init.headers.Authorization).toBe('Bearer native-session');
    expect(JSON.parse(init.body)).toEqual({req:'signed-review',decision:'allow',email:details.email});
    expect(container.querySelector('[role=alert]')).not.toBeNull();
  } finally {await act(async()=>root.unmount());}
});

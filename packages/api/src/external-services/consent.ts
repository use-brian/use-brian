/** External-service consent on the shared OAuth protocol. [COMP:api/external-services] */
import { createHash } from 'node:crypto'
import { query } from '../db/client.js'
import { createDbOAuthAuthorizationStore } from '../db/oauth-authorization-store.js'
import { signOAuthState, verifyOAuthState } from '../oauth-state.js'
import type { OAuthRoutesOptions } from '../brain-mcp/oauth/routes.js'
import type { OAuthConsentRequest } from '../brain-mcp/oauth/codes.js'
import { directoryEmailEnabled, loadServiceMember } from './membership.js'
import { loadExternalServiceAccessSystem } from './context.js'
export const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
export async function loadExternalServiceSystem(id:string) {
  const result = await query<{
    accessMode: 'canonical' | 'membership'; id: string; workspaceId: string; clientId: string; revision: string; name: string;
    workspaceName: string; iconUrl: string | null; iconSeed: number; redirectUris: string[]
  }>(`SELECT s.id, s.access_mode AS "accessMode", s.workspace_id AS "workspaceId", s.oauth_client_id AS "clientId", s.revision::text,
      s.name, w.name AS "workspaceName", w.icon_url AS "iconUrl", COALESCE(w.icon_seed, 0) AS "iconSeed",
      s.redirect_uris AS "redirectUris"
    FROM external_services s JOIN workspaces w ON w.id=s.workspace_id
    JOIN oauth_clients c ON c.client_id=s.oauth_client_id AND c.revoked_at IS NULL
    WHERE s.id=$1 AND s.status='active'`, [id])
  return result.rows[0] ?? null
}
export function createExternalServiceConsentAdapter(serviceId:string,secret:string):NonNullable<OAuthRoutesOptions['applicationConsent']> {
 async function matching(request:OAuthConsentRequest) {
  const service=await loadExternalServiceSystem(serviceId)
  return service&&request.audience==='service'&&request.applicationId===serviceId&&request.applicationRevision===service.revision&&request.clientId===service.clientId&&service.redirectUris.includes(request.redirectUri)?service:null
 }
 async function review(userId:string,request:OAuthConsentRequest) {
  const service=await matching(request);if(!service)return null
  if (service.accessMode === 'membership') {
   if (request.scope !== 'read') return null
   const member = await loadServiceMember(service.workspaceId,userId)
   if (!member) return null
   const directoryEmailMembershipId = member.administrator && directoryEmailEnabled(service.workspaceId,serviceId) ? member.id : undefined
   // Older consent clients reject the expanded mode instead of understating its scope.
   const access = {accessMode:directoryEmailMembershipId ? 'membership-email' : 'membership'}
   return {service,access,directoryEmailMembershipId,review:digest({userId,request,access,memberId:member.id})}
  }
  const access=await loadExternalServiceAccessSystem(service.workspaceId,userId);if(!access)return null
  return {service,access,review:digest({userId,request,access})}
 }
 return {applicationId:serviceId,audience:'service',
  async authorize(clientId,redirectUri,scope){const s=await loadExternalServiceSystem(serviceId);return s&&(s.accessMode==='canonical'||scope==='read')&&s.clientId===clientId&&s.redirectUris.includes(redirectUri)?{revision:s.revision}:null},
  async choices(userId,request){const current=await review(userId,request);if(!current)return null
   const { workspaceId, workspaceName, iconUrl, iconSeed } = current.service
   return {
    workspaces: [{ id: workspaceId, name: workspaceName, iconUrl, iconSeed }],
    application: { id: serviceId, qualified: true, resources: [], review: signOAuthState(current.review, secret) },
    serviceAccess: current.access,
   }
  },
  async issue(input){const current=await review(input.userId,input.request);if(!current||(current.service.accessMode==='membership'&&input.scope!=='read')||input.workspaceId!==current.service.workspaceId||verifyOAuthState(input.review,secret)!==current.review)return null
   return createDbOAuthAuthorizationStore({audience:'service',serviceId}).createGrantWithCode({clientId:current.service.clientId,userId:input.userId,workspaceId:input.workspaceId,
    directoryEmailMembershipId:'directoryEmailMembershipId' in current ? current.directoryEmailMembershipId : undefined,
    scope:input.scope,codeChallenge:input.request.codeChallenge,redirectUri:input.request.redirectUri,externalServiceRevision:current.service.revision})
  },
 }
}

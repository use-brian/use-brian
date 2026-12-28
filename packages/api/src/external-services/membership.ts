/** Directory-only external services. [COMP:api/external-services] */
import {createHash} from 'node:crypto'
import {Router, type Request, type Response} from 'express'
import {z} from 'zod'
import {query} from '../db/client.js'
import {serviceCredential, serviceProfile} from './context.js'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const selection = z.union([
  z.object({id:z.string().uuid()}).strict(),
  z.object({query:z.string().max(512).trim(), limit:z.number().int().min(1).max(100)}).strict(),
])

export function directoryEmailEnabled(workspaceId:string, serviceId:string) {
  return process.env.BRIAN_DIRECTORY_EMAIL_SERVICES?.split(',').some(value=>value.trim()===workspaceId+':'+serviceId) ?? false
}

// Only the account and its active human membership take part in this proof.
export async function loadServiceMember(workspaceId:string, userId:string, profile=false) {
  const result = await query<{id:string; name:string|null; avatarUrl:string|null; administrator:boolean}>(`
    SELECT m.id, m.role IN ('owner','admin') AS administrator, CASE WHEN $3 THEN u.name END AS name,
      CASE WHEN $3 THEN u.avatar_url END AS "avatarUrl"
    FROM workspace_members m JOIN users u ON u.id=m.user_id AND u.auth_provider<>'channel'
    WHERE m.workspace_id=$1 AND m.user_id=$2`, [workspaceId,userId,profile])
  return result.rows[0]
}

const emailLabel = z.string().trim().max(320).email()
async function roster(workspaceId:string, input:z.infer<typeof selection>, emailMembership?:string) {
  const args = 'id' in input ? [workspaceId,input.id,null,1] : [workspaceId,null,input.query,input.limit]
  // Check authority before matching on an address, including for empty results.
  const result = await query<{id:string; membership:string; name:string; email:string|null}>(`
    WITH roster AS (
      SELECT m.user_id AS id,m.id AS membership,coalesce(nullif(btrim(u.name),''),m.user_id::text) AS name,
        CASE WHEN $5::uuid IS NOT NULL AND EXISTS (
          SELECT 1 FROM workspace_members viewer
          WHERE viewer.workspace_id=$1 AND viewer.id=$5 AND viewer.role IN ('owner','admin')
        ) THEN u.email END AS email
      FROM workspace_members m JOIN users u ON u.id=m.user_id AND u.auth_provider<>'channel'
      WHERE m.workspace_id=$1 AND ($2::uuid IS NULL OR m.user_id=$2)
    )
    SELECT id,membership,name,email FROM roster
      WHERE $3::text IS NULL OR id::text=lower($3) OR strpos(lower(name),lower($3))>0
        OR strpos(lower(email),lower($3))>0
      ORDER BY id LIMIT $4`, [...args,emailMembership ?? null])
  return result.rows.map(({id,membership,name,email}) => {
    const displayName = name.trim() && name.length<=512 ? name.trim() : id
    const label = emailLabel.safeParse(email)
    return {id, displayName, ...(label.success ? {email:label.data} : {}), version:digest([workspaceId,id,membership,displayName])}
  })
}

async function serve(req: Request, directory:boolean) {
  const serviceId = String(req.params.serviceId)
  const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{1,128})$/)?.[1]
  if (!token) return null
  const current = serviceCredential(token,serviceId,'membership')
  const row = await current()
  if (!row || row.scope!=='read') return null
  const {workspaceId,userId,id:authorizationId} = row
  const profile = !directory && req.query.include==='identity'
  const member = await loadServiceMember(workspaceId,userId,profile)
  if (!member) return null
  const lookup = directory ? selection.parse(req.body) : undefined
  const emailMembership = lookup && 'query' in lookup && req.query.include==='email' &&
    directoryEmailEnabled(workspaceId,serviceId) && member.administrator &&
    member.id===row.directoryEmailMembershipId ? member.id : undefined
  const result = lookup
    ? {members:await roster(workspaceId,lookup,emailMembership)}
    : {version:1,serviceId,workspaceId,userId,authorizationId,
       revision:digest([serviceId,workspaceId,userId,authorizationId,member.id]),
       ...(profile ? serviceProfile(member) : {})}
  // getByIdSystem revalidates registration, membership and revocation.
  const fresh = await current(row.accessTokenHash)
  if (emailMembership) {
    const viewer = await loadServiceMember(workspaceId,userId)
    if (!viewer?.administrator || viewer.id!==emailMembership || !directoryEmailEnabled(workspaceId,serviceId)) return null
  }
  return fresh && fresh.workspaceId===workspaceId && fresh.userId===userId && fresh.scope==='read' ? result : null
}

export function membershipRoutes(): Router {
  const router = Router({mergeParams:true})
  const handle = (directory:boolean) => async (req:Request, res:Response) => {
    const result = await serve(req,directory)
    if (!result) { res.status(401).json({error:'invalid_token'}); return }
    res.json(result)
  }
  router.get('/membership',handle(false))
  router.post('/members',handle(true))
  return router
}

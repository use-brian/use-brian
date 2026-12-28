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

// Only the account and its active human membership take part in this proof.
export async function loadServiceMember(workspaceId:string, userId:string, profile=false) {
  const result = await query<{id:string; name:string|null; avatarUrl:string|null}>(`
    SELECT m.id, CASE WHEN $3 THEN u.name END AS name,
      CASE WHEN $3 THEN u.avatar_url END AS "avatarUrl"
    FROM workspace_members m JOIN users u ON u.id=m.user_id AND u.auth_provider<>'channel'
    WHERE m.workspace_id=$1 AND m.user_id=$2`, [workspaceId,userId,profile])
  return result.rows[0]
}

async function roster(workspaceId:string, input:z.infer<typeof selection>) {
  const args = 'id' in input ? [workspaceId,input.id,null,1] : [workspaceId,null,input.query,input.limit]
  // Return the same bounded label for point reads and searches. An account
  // without a display name has an ID as its label, never a private email.
  const result = await query<{id:string; membership:string; name:string}>(`
    WITH roster AS (
      SELECT m.user_id AS id,m.id AS membership,coalesce(nullif(btrim(u.name),''),m.user_id::text) AS name
      FROM workspace_members m JOIN users u ON u.id=m.user_id AND u.auth_provider<>'channel'
      WHERE m.workspace_id=$1 AND ($2::uuid IS NULL OR m.user_id=$2)
    )
    SELECT id,membership,name FROM roster
      WHERE $3::text IS NULL OR id::text=lower($3) OR strpos(lower(name),lower($3))>0
      ORDER BY id LIMIT $4`, args)
  return result.rows.map(({id,membership,name}) => {
    const displayName = name.trim() && name.length<=512 ? name.trim() : id
    return {id, displayName, version:digest([workspaceId,id,membership,displayName])}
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
  const result = directory
    ? {members:await roster(workspaceId,selection.parse(req.body))}
    : {version:1,serviceId,workspaceId,userId,authorizationId,
       revision:digest([serviceId,workspaceId,userId,authorizationId,member.id]),
       ...(profile ? serviceProfile(member) : {})}
  // getByIdSystem revalidates registration, membership and revocation.
  const fresh = await current(row.accessTokenHash)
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

/** Account-level OAuth for a verified mailbox. Each redirect is registered by the deployment operator. */
import { createHash, randomBytes } from 'node:crypto'
import express, {Router, type RequestHandler} from 'express'
import { z } from 'zod'
import { query } from '../db/client.js'
import { signOAuthState, verifyOAuthState } from '../oauth-state.js'

const random = () => randomBytes(32).toString('base64url')
const hash = (value:string) => createHash('sha256').update(value).digest('base64url')
const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const authorize = z.object({
  response_type:z.literal('code'), scope:z.literal('email'), code_challenge_method:z.literal('S256'),
  code_challenge:opaque, state:z.string().min(1).max(256), redirect_uri:z.string().url().max(2048), client_id:z.string().url(),
})
const intent = authorize.extend({purpose:z.literal('verified-email'), exp:z.number().int()})
function registered(redirect:string, client:string) {
  const u=new URL(redirect)
  return u.protocol==='https:' && !u.hash && !u.username && !u.password && u.origin===client &&
    process.env.BRIAN_VERIFIED_EMAIL_REDIRECT_URIS?.split(',').some(uri=>uri.trim()===redirect)
}
const liveMailbox = `SELECT s.verified_mailbox AS email,s.user_id AS sub FROM auth_sessions s
  JOIN users u ON u.id=s.user_id AND u.auth_version=s.auth_version AND lower(u.email)=s.verified_mailbox
  WHERE s.revoked_at IS NULL AND s.expires_at>now() AND u.auth_provider<>'channel'`
export function verifiedEmailRoutes(options:{requireAuth:RequestHandler; signingSecret:string; webAppUrl:string}): Router {
  const router=Router()
  router.use(express.urlencoded({extended:false,limit:'8kb'}))
  function readIntent(value:unknown) {
    if(typeof value!=='string' || value.length>8192) return
    const payload=verifyOAuthState(value,options.signingSecret)
    if(!payload) return
    try {
      const parsed=intent.safeParse(JSON.parse(payload))
      if(parsed.success && parsed.data.exp>Date.now() && registered(parsed.data.redirect_uri,parsed.data.client_id)) return parsed.data
    } catch {return}
  }
  router.get('/authorize',(req,res)=>{
    const parsed=authorize.safeParse(req.query)
    if(!parsed.success || !registered(parsed.data.redirect_uri,parsed.data.client_id)){res.status(400).json({error:'invalid_request'});return}
    const next=new URL('/oauth/authorize',options.webAppUrl)
    next.searchParams.set('email','1')
    next.searchParams.set('req',signOAuthState(JSON.stringify({...parsed.data,purpose:'verified-email',exp:Date.now()+600_000}),options.signingSecret))
    res.redirect(next.href)
  })
  router.get('/consent',options.requireAuth,async(req,res)=>{
    const request=readIntent(req.query.req)
    if(!request){res.status(400).json({error:'invalid_request'});return}
    const proof=(await query<{email:string}>(liveMailbox+' AND s.id=$1 AND s.user_id=$2',[req.authSessionId,req.userId])).rows[0]
    if(!proof){res.status(403).json({error:'verified_sign_in_required'});return}
    res.json({email:proof.email,client:request.client_id})
  })
  router.post('/consent',options.requireAuth,async(req,res)=>{
    const request=readIntent(req.body?.req)
    if(!request || !['allow','deny'].includes(req.body?.decision)){res.status(400).json({error:'invalid_request'});return}
    const next=new URL(request.redirect_uri)
    next.searchParams.set('state',request.state)
    if(req.body.decision==='deny') next.searchParams.set('error','access_denied')
    else {
      const code=random()
      await query('DELETE FROM verified_email_oauth_grants WHERE expires_at<=now()')
      const created=await query(`INSERT INTO verified_email_oauth_grants(code_hash,challenge,redirect_uri,session_id,email,expires_at)
        SELECT $1,$2,$3,$4,p.email,now()+interval '2 minutes' FROM (${liveMailbox} AND s.id=$4 AND s.user_id=$5) p
        WHERE p.email=$6`,[hash(code),request.code_challenge,request.redirect_uri,req.authSessionId,req.userId,req.body.email])
      if(!created.rowCount){res.status(403).json({error:'verified_sign_in_required'});return}
      next.searchParams.set('code',code)
    }
    res.json({redirectUrl:next.href})
  })
  router.post('/token',async(req,res)=>{
    const form=z.object({grant_type:z.literal('authorization_code'),code:opaque,code_verifier:z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
      client_id:z.string().url(),redirect_uri:z.string().url()}).safeParse(req.body)
    if(!form.success || !registered(form.data.redirect_uri,form.data.client_id)){res.status(400).json({error:'invalid_request'});return}
    const input=form.data, token=random()
    const grant=await query(`UPDATE verified_email_oauth_grants SET token_hash=$1,expires_at=now()+interval '1 minute'
      WHERE code_hash=$2 AND challenge=$3 AND redirect_uri=$4 AND token_hash IS NULL AND expires_at>now()`,
      [hash(token),hash(input.code),hash(input.code_verifier),input.redirect_uri])
    if(!grant.rowCount){res.status(400).json({error:'invalid_grant'});return}
    res.json({access_token:token,token_type:'Bearer',expires_in:60,scope:'email'})
  })
  router.get('/verified-email',async(req,res)=>{
    const token=req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1]
    if(!token){res.status(401).json({error:'invalid_token'});return}
    const proof=(await query<{sub:string;email:string;redirect_uri:string}>(`WITH consumed AS
      (DELETE FROM verified_email_oauth_grants WHERE token_hash=$1 AND expires_at>now() RETURNING session_id,email,redirect_uri)
      SELECT s.user_id AS sub,c.email,c.redirect_uri FROM consumed c JOIN auth_sessions s ON s.id=c.session_id AND s.verified_mailbox=c.email
      JOIN users u ON u.id=s.user_id AND u.auth_version=s.auth_version AND lower(u.email)=c.email
      WHERE s.revoked_at IS NULL AND s.expires_at>now() AND u.auth_provider<>'channel'`,[hash(token)])).rows[0]
    if(!proof || !registered(proof.redirect_uri,new URL(proof.redirect_uri).origin)){res.status(401).json({error:'invalid_token'});return}
    res.json({sub:proof.sub,email:proof.email,email_verified:true})
  })
  return router
}

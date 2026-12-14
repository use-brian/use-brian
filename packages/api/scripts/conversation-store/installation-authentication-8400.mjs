import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {homeDepartmentPolicyRelease} from './installation-authentication-8388.mjs'
import {authenticateCrmSuccessor} from './crm-release-catalog.mjs'
import {scope,migrations,migration,floorPoliciesSql} from './department-release-scope.mjs'
export {migration}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
export async function currentInstallationAuthenticationSource({sourceRoot=fileURLToPath(new URL('../../',import.meta.url))}={}) {
 const prior=await homeDepartmentPolicyRelease.currentInstallationAuthenticationSource({sourceRoot}), evidence=JSON.parse(await readFile(new URL('department-release-8400.json',import.meta.url),'utf8'))
 for(const name of migrations)if(sha(await readFile(resolve(sourceRoot,'migrations',name)))!==evidence.pins[name])throw Error('department_release_source_changed: '+name)
 // Update the source-compiled reference body, retaining its metadata and exact ACL checks.
 const anchor='IF NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id) THEN RETURN NULL;END IF;'
 if(prior.sql.split(anchor).length!==2)throw Error('department_task_reference_anchor_changed')
 const proof=`SET LOCAL search_path=pg_catalog,public;
DO $department_policies$ BEGIN
 IF (${floorPoliciesSql}) IS DISTINCT FROM '${JSON.stringify(evidence.policies).replaceAll("'", "''")}'::jsonb THEN
  RAISE EXCEPTION 'department_floor_policies_changed'; END IF;
END $department_policies$;\n`
 const sql=proof+prior.sql.replace(anchor,anchor+"\nIF TG_OP=''UPDATE'' AND public.owned_workspace_task_focus_move_matches(OLD,NEW) THEN RETURN NULL;END IF;")
 return {...prior,sql,sourceDigest:sha(JSON.stringify([prior.sourceDigest,evidence,scope,sha(sql)])),
  crmInventory:{...prior.crmInventory,...evidence.crm},
  additionalCatalogs:[...prior.additionalCatalogs.map(entry=>({...entry,sha256:evidence.additional[entry.sha256]??entry.sha256})),{scope,sha256:evidence.department.sha256}],
  portableSuccessor:{...prior.portableSuccessor,inventory:evidence.portable,migrations:[...prior.portableSuccessor.migrations,...migrations].sort()}}
}
export async function authenticateConversationInstallation(owner,options){return authenticateCrmSuccessor(owner,await currentInstallationAuthenticationSource(options))}

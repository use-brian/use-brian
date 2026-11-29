// [COMP:api/portable-restore] Reviewed function-only Office source/authority successor.
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {authenticateCrmSuccessor} from './crm-release-catalog.mjs'
import {assertAuthenticationReadOnly} from './installation-authentication-8315.mjs'
import {currentInstallationAuthenticationSource as predecessor,conversationEvidenceCollectionClassification} from './installation-authentication-8354.mjs'

const sha=value=>createHash('sha256').update(value).digest('hex')
const migrationHashes=Object.freeze({
 '8355_pdf_intake_source_identity.sql':'1d900be49c636de768801d482adfa8b11e94f85b2289b3df968b16f1625b2017',
 '8356_pdf_session_scope_bindings.sql':'4d4a946bb3beef28c155717869954c3b84ee264c37a03ed18c82380ec34e08ae',
 '8357_pdf_canonical_file_visibility.sql':'a38641e50568791cb242c176a4785dee390e93e307b17c31dfdc7f8ccb7337d7',
 '8358_office_observation_content_identity.sql':'7f73ceb3908017759522446fde69fa22b0bc33ba96d205bbdba858250ec8de76',
})
export const officeFunctionSuccessors=Object.freeze(Object.keys(migrationHashes))
export const migration=officeFunctionSuccessors.at(-1)
const catalog={scope:{
 functions:['pdf_intake_source_version','pdf_intake_sources_current','lift_pdf_session_scope','office_canonical_file_scope_allows','read_office_observation'],
 tables:[],types:[],triggers:[],
},sha256:'6e0ef8d6126d228077852d8a8b1a03534ba762678ed3bedae838d9522f59589f'}

export function officeFunctionClassification(classification){
 const previous=conversationEvidenceCollectionClassification(classification)
 if(previous.ledgerCount!==830)throw Error('portable_office_reviewed_predecessor_changed')
 return {...previous,ledgerCount:previous.ledgerCount+officeFunctionSuccessors.length}
}

export async function readPinnedOfficeMigrations(sourceRoot){
 for(const [name,hash] of Object.entries(migrationHashes)){
  if(sha(await readFile(resolve(sourceRoot,'migrations',name)))!==hash)throw Error('office_function_migration_changed: '+name)
 }
}

export async function currentInstallationAuthenticationSource({sourceRoot=fileURLToPath(new URL('../../',import.meta.url))}={}){
 const [previous]=await Promise.all([predecessor({sourceRoot}),readPinnedOfficeMigrations(sourceRoot)])
 // These migrations do not change conversation verification. Authenticate their
 // five exact routine definitions separately; never repin a historical profile.
 assertAuthenticationReadOnly(previous.sql)
 return {...previous,additionalCatalogs:[...previous.additionalCatalogs,catalog],
  portableSuccessor:{...previous.portableSuccessor,migrations:[...previous.portableSuccessor.migrations,...officeFunctionSuccessors]},
  sourceDigest:sha(JSON.stringify({predecessor:previous.sourceDigest,migrationHashes,catalog}))}
}

export async function authenticateConversationInstallation(owner,options){
 return authenticateCrmSuccessor(owner,await currentInstallationAuthenticationSource(options))
}

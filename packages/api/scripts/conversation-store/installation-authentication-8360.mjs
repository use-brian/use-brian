// [COMP:api/portable-restore] Reviewed constraint-only connector credential successor.
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {authenticateCrmSuccessor} from './crm-release-catalog.mjs'
import {assertAuthenticationReadOnly} from './installation-authentication-8315.mjs'
import {currentInstallationAuthenticationSource as predecessor,conversationLineageDispatchClassification} from './installation-authentication-8359.mjs'

export const migration='8360_connector_credentials_type_cloudflare_service_token.sql'
const migrationSha='5b9d3603412d9a8a1e3c6846aa6cf0b232297e7806354379b07f57fbc2e4a57b'
const sha=value=>createHash('sha256').update(value).digest('hex')
// Catalog projection includes the exact CHECK definition and validation state,
// not just the migration receipt. Captured from an owned fresh PG18 fixture.
const catalog={scope:{functions:[],tables:['connector_instance'],types:[],triggers:[]},
 sha256:'dd6b387c166605d72a4d8e4c9d7f3d4008ba078c39069d5c02de22081684bd96'}

export function connectorCredentialsClassification(classification){
 const previous=conversationLineageDispatchClassification(classification)
 if(previous.ledgerCount!==835)throw Error('portable_connector_credentials_predecessor_changed')
 return {...previous,ledgerCount:previous.ledgerCount+1}
}

export async function readPinnedConnectorCredentialsMigration(sourceRoot){
 if(sha(await readFile(resolve(sourceRoot,'migrations',migration)))!==migrationSha)
  throw Error('connector_credentials_migration_changed: '+migration)
}

export async function currentInstallationAuthenticationSource({sourceRoot=fileURLToPath(new URL('../../',import.meta.url))}={}){
 const [previous]=await Promise.all([predecessor({sourceRoot}),readPinnedConnectorCredentialsMigration(sourceRoot)])
 // No executable changed: preserve the preceding verifier and all historical
 // profiles, while separately authenticating the installed relation constraint.
 assertAuthenticationReadOnly(previous.sql)
 return {...previous,migrationSha,additionalCatalogs:[...previous.additionalCatalogs,catalog],
  portableSuccessor:{...previous.portableSuccessor,migrations:[...previous.portableSuccessor.migrations,migration]},
  sourceDigest:sha(JSON.stringify({predecessor:previous.sourceDigest,migrationSha,catalog}))}
}

export async function authenticateConversationInstallation(owner,options){
 return authenticateCrmSuccessor(owner,await currentInstallationAuthenticationSource(options))
}

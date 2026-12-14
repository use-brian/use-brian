import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {authenticateCrmSuccessor} from './crm-release-catalog.mjs'
import {currentInstallationAuthenticationSource as previous, cutoverClassification, migration as cutover} from './installation-authentication-8401.mjs'

export const homeSeed = '8400_z_seed_home_departments.sql'
export const migration = '8402_finish_interim_workspace_projects.sql'
const pins = {[homeSeed]:'9e517eecd6c3990717e90ce7334f7f4c04b9e2e2368e152c295e9d5fd0faa955',[migration]:'80fef39d18b721568ce6a6a55cab1e44485f737224adbe270f871e1b49ec66e4'}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
export function homeClassification(base) {
  const prior = cutoverClassification(base)
  return {...prior, ledgerCount:prior.ledgerCount+2}
}
export async function currentInstallationAuthenticationSource({sourceRoot=fileURLToPath(new URL('../../',import.meta.url))}={}) {
  const prior = await previous({sourceRoot})
  for(const [file,pin] of Object.entries(pins)) if(sha(await readFile(resolve(sourceRoot,'migrations',file)))!==pin) throw Error('home_department_source_changed: '+file)
  const earlier = prior.portableSuccessor.migrations
  if(earlier.at(-1)!==cutover) throw Error('home_department_predecessor_changed')
  return {...prior,sourceDigest:sha(JSON.stringify([prior.sourceDigest,pins])),portableSuccessor:{...prior.portableSuccessor,
    migrations:[...earlier.slice(0,-1),homeSeed,cutover,migration]}}
}
export async function authenticateConversationInstallation(owner,options) {
  return authenticateCrmSuccessor(owner,await currentInstallationAuthenticationSource(options))
}

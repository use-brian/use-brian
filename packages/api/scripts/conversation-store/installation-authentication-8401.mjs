import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {authenticateCrmSuccessor} from './crm-release-catalog.mjs'
import {currentInstallationAuthenticationSource as previous} from './installation-authentication-8400.mjs'
import {departmentClassification} from './department-release-scope.mjs'

export const migration = '8401_all_workspace_department_project_cutover.sql'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
// Data only: same schema, one additional migration in the authenticated ledger.
export function cutoverClassification(base) {
  const prior = departmentClassification(base)
  return {...prior,ledgerCount:prior.ledgerCount+1}
}
export async function currentInstallationAuthenticationSource({sourceRoot=fileURLToPath(new URL('../../',import.meta.url))}={}) {
  const pin = sha(await readFile(resolve(sourceRoot,'migrations',migration)))
  if (pin !== 'ecb46dc6bc8e4b77fc2f16c47ff02789131f433ee416ea3de07d87b27485638b') throw Error('department_cutover_source_changed')
  const prior = await previous({sourceRoot})
  return {...prior,sourceDigest:sha(JSON.stringify([prior.sourceDigest,migration,pin])),
    portableSuccessor:{...prior.portableSuccessor,migrations:[...prior.portableSuccessor.migrations,migration]}}
}
export async function authenticateConversationInstallation(owner,options) {
  return authenticateCrmSuccessor(owner,await currentInstallationAuthenticationSource(options))
}

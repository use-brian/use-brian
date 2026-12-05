import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const memoryStatementVisitor = '8111_native_memory_statement_visitor.sql'

/** A restored installation can retain function grants after its creation
 * default has been retired. Reuse the complete 81110 roster and run its
 * narrowing within 8111's transaction, including on retries after 81110.
 */
export function retiredFunctionDefaultExecutionSql(visitor: string): string {
  const source = readFileSync(new URL('../../migrations/81110_legacy_function_execute_privileges.sql', import.meta.url), 'utf8')
  if (createHash('sha256').update(source).digest('hex') !== '3caf80819fccc0b7bd6e731be85b8c75f56061e07063b802b7f58ea92ad36227') {
    throw new Error('8111: historical function privilege repair source changed')
  }
  // Retain the immutable declaration, installed-guard check, both complete
  // roster checks and their deferred REVOKEs. Only the default-grant entry
  // condition and final default DDL belong to the original provisioning case.
  const block = source.slice(source.indexOf('DO $legacy_function_privileges$'), source.indexOf('\nCOMMIT;'))
  const beforeDefaults = block.indexOf(' IF runtime_id IS NULL THEN RETURN;')
  const installedGuard = block.indexOf(' IF EXISTS(SELECT 1 FROM public._migrations')
  const removeDefault = block.indexOf(" EXECUTE format('ALTER DEFAULT PRIVILEGES")
  // The exact 603 grant identifies the observed predecessor. Full validation
  // of its definition and every other roster entry still precedes all REVOKEs.
  const predecessor = `
 IF runtime_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM pg_proc p
  WHERE p.oid=to_regprocedure('public.scope_review_state_held(text,uuid)')
    AND makeaclitem(runtime_id,owner_id,'EXECUTE',false)=ANY(p.proacl)
 ) THEN RETURN; END IF;
 IF (SELECT count(*) FROM public._migrations WHERE name IN (
   '603_complete_scope_inventory.sql','8110_canonical_task_author_delete.sql',
   '81110_legacy_function_execute_privileges.sql'))<>3
  OR owner_id IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname=current_user)
  OR EXISTS (SELECT FROM pg_default_acl WHERE defaclrole=owner_id AND defaclobjtype='f'
   AND defaclnamespace IN (0,'public'::regnamespace)) THEN
  RAISE EXCEPTION 'Unrecognized function privilege predecessor for Memory statement migration';
 END IF;
`
  const repair = block.slice(0, beforeDefaults) + predecessor
    + block.slice(installedGuard, removeDefault) + 'END $legacy_function_privileges$;'
  return visitor.replace('BEGIN;\n', () => `BEGIN;\n${repair}\n`)
}

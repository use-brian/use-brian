# Preparing a department-owned Project migration

## All existing workspaces: no legacy Projects after success

Migration `8401_all_workspace_department_project_cutover.sql` runs on normal upgrade. Remove the obsolete `BRIAN_PROJECT_FOCUS_CLEANUP_WORKSPACE_ID` and `BRIAN_PROJECT_FOCUS_CLEANUP_OWNER_ID` settings; there is no target list. The migration locks the workspace inventory, reads the current owner of each workspace from the database, and checks for a completion receipt in **every** workspace before committing. Before cutover, `8400_z_seed_home_departments.sql` creates a real **Home** department only where there is no active department. The current workspace owner is its only human member; the normal primary-assistant rule applies. Archived departments stay archived; if the name or key is taken, a numbered Home is used. Thus an active legacy `AOGB` in a workspace with no departments becomes `Home / AOGB`, without an operator setup step. Existing active departments and personal Home preferences are unchanged. Empty catalogues complete with zero retirements.

The runner also installs the missing Home seed on earlier `8401` installations; `8402` converts any workspaces created in the interim without reprocessing completed ones. New signup and manually created workspaces initialize Home and native Project mode in the creation transaction. The Project dialog lists active departments where the creator has permanent membership. It preselects a sole eligible department; with multiple eligible departments the creator still chooses. No additional participants are preselected.

A workspace that cannot be migrated blocks the release; it is not skipped. Check that its owner membership and department read policy are current and that active departments have eligible stewards. The migration can turn on shared Projects when there are no existing shared scopes; it does not reopen deliberately disabled scopes. Existing browse-only seeds or conflicting destinations require reconciliation, not automatic deletion. Rehearse on a current staging copy before scheduling downtime.

**Schedule a database-wide maintenance window.** Drain application traffic (including readers), workers, and concurrent maintenance across all workspaces before starting. The retirement scan takes table-wide SHARE locks that block writes and ACCESS EXCLUSIVE locks when temporarily changing FORCE RLS; even unrelated workspaces’ reads can block or be blocked. Locks last until transaction end. The migration limits each lock acquisition to 5 seconds and the all-workspace cutover statement to 30 minutes. A blocker or timeout rolls back all changes made by 8401, including earlier workspaces’ changes, RLS changes and the migration ledger entry; previously committed migrations (including the Home seed) remain installed. Investigate blockers or scan cost and retry in a quiet window, rather than disabling the timeouts.

Retirement moves complete shared Project governance events to `owned_workspace_retired_project_audit_events`, keyed to the original workspace and retired Project. The migration owner can inspect the full event rows there; neither the app role nor replacement department rosters inherit access.

In the same transaction, for each workspace not yet converted: unfile legacy Project-scoped Web chats and Tasks into the workspace, provision active independent Projects in each active department, verify no live references remain, and remove the legacy catalogue. Unfiling removes the Project requirement, including hard Project labels on chats, messages and tasks, and clears a task’s Project home. It does not change private chats to shared chats or remove existing Department restrictions. IDs and content stay in place. Replays return the saved report. No per-record approval is used. The native roster comes from the intersection of the old live roster and each department's live membership, plus an eligible department steward. Project descriptions are not copied to a newly constituted audience. A migration receipt identifies the exact Project created for each source and department. An existing same-name Project is a collision, not a replacement. Unknown task Project IDs, labels, or homes stop the transaction; only verified legacy restrictions are removed.

The cutover has an end-to-end fixture on PostgreSQL 18 with the full migration chain, an ordinary migration owner, and an RLS-bound app connection. Run `node scripts/crm/department-project-cutover.mjs --pg-bin /path/to/postgres/bin` with PostgreSQL 18 and pgvector. It checks two workspaces with the same legacy Project name, rollback in both on a hidden dependency in the second processed workspace, zero legacy Projects, unfiled records with the same IDs and content, separate department rosters, shared room creation, Project Task reads under row-level security, and replay. It also checks the legacy preflight, migration of `AOGB` into Home, signup and manual creation, and an earlier 8401 installation with an archived Home and an interim Project. The private-chat case starts before migration 8203 with real frozen history. No preparatory backfill or enrollment is run: the unfiling step classifies the affected chat and authenticates its history in the same transaction. The original reader can read the preserved transcript afterward; the workspace owner cannot. An unrelated historical chat is left alone. The workflow case executes a manual branch step with production scope resolution and verifies that Finance cannot see or start the Sales workflow. It uses no model, connector or external delivery. The fixture does not exercise production data or predict the length of the production maintenance window.

Retirement checks foreign keys as well as scope fields that do not have foreign keys, including knowledge-source bindings, credential consent and saved workflow authority. Audit before-images are not live bindings. A hard legacy Project label alone is not a blocker. Unverifiable private history, independent source restrictions, surviving live references, unknown task scope, or a missing or colliding destination roll back the cutover.

For a Task created by the starter of an enrolled personal Web chat, the runner can remove a single focus-only Project association when the Task and source have no other scope requirements. A direct child must have the same source and a verified parent move in the same transaction. The migration preserves chat privacy, Task visibility fields, parent links and source IDs. A retained chat or Task still blocks the release. Investigate on a restored copy without clearing provenance or modifying cleanup receipts.

An unbound Brain OAuth consent can retain its original list of eligible Project IDs when every entry is a retiring active focus-only Project in that workspace. The list stays unchanged. Retired IDs cannot be reused and the consent grants no access to replacements. A selected Project, hard label, nested grant or other credential reference still blocks retirement.

## Check legacy data before upgrade (schema 8385)

Run the [read-only SQL preflight](../../scripts/operations/project-cutover-preflight.sql) from the repository root against a recent restored copy, using a role with complete read visibility:

```sh
psql -X -v ON_ERROR_STOP=1 "$RESTORED_DB_URL" -f scripts/operations/project-cutover-preflight.sql
```

Each row identifies a workspace, a reason, and the affected workspace, department or record ID. A timeout or permission error is **not** a clean result. A valid Project label on a chat or task is not by itself a blocker; do not remove labels or grants merely to make a check pass.

Zero rows rules out only the checks listed in the SQL. For the full check, run the release migration runner as the normal migration owner on an **isolated, writable restore**, not the live database. This exercises history authentication, source lineage, catalogue-discovered foreign keys, array/JSON scope bindings, destination conflicts, and the final inventory check. Use the same procedure for a restore already partly upgraded through 8400. The first 8401 failure reports the workspace and database reason; investigate it and rehearse again. A successful rehearsal does not predict lock waits on the live database.

## Browse-only prototype (not the final model)

Migration `8392_activate_department_project_navigation.sql` seeds the department browsing roster and relocates eligible existing work in one transaction. No review plan, confirmation screen, or manual SQL is required. Project navigation shows department-qualified names to eligible participants. Existing links, resource IDs, authorization and history are retained; work with insufficient or conflicting evidence remains under the source Project. Do not release the seed by itself.

This is a cutover of **existing work in Project navigation**, not activation of new native Project chat, authoring, or workflows. Migration `8393_manage_department_project_roster.sql` lets an eligible original Project owner manage the new browsing roster. Adding a person requires live membership in both the original Project and the destination department; adding or removing them does not affect the original roster. The underlying Project scope stays quarantined, while its browse-only destination opens existing work through canonical record readers.

## Current seed implementation

Migration `8388_seed_department_projects.sql` was a prototype that could create an empty Project for **each active Shared Project × each active department** in an explicitly selected preview workspace. The normal migration runner disables that preview. For example, Atlas gets distinct Sales / Atlas and Finance / Atlas IDs. Names are unique within each department; the original workspace-wide Project namespace remains separate. Archived departments and Projects, quarantined Projects, and focus-only Projects are not copied. This is a one-time seed, not an ongoing sync.

The seeds keep the name and reference the original Project; descriptions, icons, and linked records are not copied. Tasks, files, pages, conversations, rosters, and permissions stay where they are. The native copies are archived; migration 8392 enables their browse-only navigation. **No plan, owner review, or manual SQL is needed for this seed.**

## Optional preview for later content migration

Connect as the migration/database owner (with complete read visibility on the source tables). On a current replica or staging snapshot if available, run the preview for **one workspace and source Project ID**:

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SELECT resource_kind, resource_id, department_ids, disposition
FROM public.preview_project_department_migration(
  '<workspace UUID>'::uuid, '<source project UUID>'::uuid
)
ORDER BY resource_kind, resource_id;
ROLLBACK;
```

The preview does not return content bodies, names, or roster information. Treat the IDs and classifications as internal migration metadata. Verify the workspace and source ID separately; an empty result means no rows in the scanned families, not that the Project is empty or ready to migrate.

The current inventory covers tasks, workspace file rows, pages, and conversation roots. It uses stored department labels and explicit placement (task home, page teamspace, or conversation binding). It never infers ownership from the author's current department, a Project participant, or the Project's name. A `single_department_candidate` has one active department supported by the inspected metadata; it has **not** passed checks of history, lineage, the destination roster, or every dependent family. Held, unclassified, conflicting, and unverifiable items are not candidates. The preview does not inventory message bodies, workflow bindings, connectors, or other dependent records.

## Preview automatic routing of existing content

Run as the database owner after the seeds exist:

```sql
SELECT * FROM public.preview_automatic_project_department_routes(
  '<workspace UUID>'::uuid, '<source Project UUID>'::uuid
);
```

This preview needs no selected department list or owner approval. It maps items with one evidenced active department to the actual seeded Project for that department and original Project ID. It does not pick a destination for held, mixed, unclassified, or otherwise unverifiable items, and it flags missing seeds. The routing is read-only: it does not move the original Project, grant access, prove all underlying source and dependency scopes, or switch old links. The eventual unattended cutover should use this evidence, keep unresolved content under its original restrictions, and preserve links without choosing a department arbitrarily.

## Legacy operator prototype (not part of unattended cutover)

This earlier staging tool is not a prerequisite or approval gate for the production migration. To exercise it in development, choose the destination department IDs explicitly. Preparing the plan does not write anything. The evidence includes the original Project name, each destination's candidates, unresolved items, and a prospective roster. The roster intersects the existing Project roster with live membership in each destination department and uses the earlier expiry if either membership expires. It does not create grants. Treat the evidence, including roster IDs, as internal migration metadata.

```sql
SELECT * FROM public.prepare_project_department_split(
  '<workspace UUID>'::uuid, '<source project UUID>'::uuid,
  ARRAY['<Sales UUID>'::uuid, '<Finance UUID>'::uuid]
);
```

After obtaining the workspace owner's approval for that exact evidence, a trusted database operator can record the review. The database verifies that the supplied reviewer is a current workspace owner; it does not collect or authenticate their approval. Use a new plan UUID on first staging, and reuse it for retries of the same request. If the preview changed, fetch it again for review rather than substituting a new digest silently.

```sql
SELECT public.stage_project_department_split(
  '<workspace UUID>'::uuid, '<source project UUID>'::uuid,
  '<plan UUID>'::uuid, '<approving workspace owner UUID>'::uuid,
  ARRAY['<Sales UUID>'::uuid, '<Finance UUID>'::uuid],
  '<reviewed evidence_digest>', 'Approved department split destinations'
);
```

Staging stores the reviewed evidence and allocates provisional destination IDs in `project_department_split_plans`; it creates no Projects and changes no source rows. Those IDs are not the seeded Project IDs. The digest covers this preview only, not all content revisions or lineage, and does not authorize applying the plan.

## Unattended transfer of standalone files

Migration `8390_move_department_project_files.sql` installs a write path and runs it for already-live department destinations. The release that activates the seeded destinations must call it in the same activation transaction. It does not require an actor or approval. It moves only standalone native uploads whose source Project and single destination department are already explicit in their ACL. It rechecks the current source, destination, and file, keeps the file ID and bytes, adds the new Project requirement without removing the original Project requirement, and writes the scope audit transactionally. Files with attached or derived records, unclear scope, or no active destination stay unchanged.

## Unattended relocation in Project listings

Migration `8391_move_department_project_placements.sql` relocates evidenced tasks, pages, files, and conversations in Project browse and counts for live destinations. The activation transaction should run the standalone file mover first, then `move_department_project_placements`. A placement changes where an item is listed, not how its canonical URL, lineage, or access restrictions work. Reads recheck the current route; a stale placement stops affecting the listing. Unresolved content remains under its existing restrictions.

The browsing roster is automatically copied from the intersection of the original roster and the destination department. A read still requires the original live roster entry and a live department edge, and the content listing continues to apply original resource permissions and the destination department clearance. Room/tool retrieval and new writes are not switched by the listing migration. Do not unarchive the native scopes manually.

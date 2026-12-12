# Native Project review: do not enable scalar content by exemption

Goal and shared Page creation are not supported for native department Projects. Admission rejects visible native destinations with HTTP 409 before insertion; hidden destinations stay unavailable. The 8397 write guard also refuses native `goals.context_project_id` and
`saved_views.shared_project_id`. Do not skip the dual-label check simply because
a row has no compartments column: its restrictive content policy is installed
only for tables with a label array.

* Goal admission needs both app-role RLS and privileged readers. In particular,
  `db/goals.ts` has a transaction-client point read using `goal_crm_scope_allows`
  and a system engine read using `retainedGoalRequiredSql`; a row policy alone
  cannot protect either. Verify author, assistant, downstream execution and
  source/child visibility after department or project membership is withdrawn.
* Pages derive team labels from Teamspace and the project audience from the
  immutable `shared_project_id`. Child readers can call the security-definer
  `saved_view_root_operation_scope_allows`; an extra root table policy alone
  is not an equivalent check. Verify page tree/children, dependencies, live
  editing and published projections, including quarantined project and removed
  department membership. Reject mismatched focus or linked Teamspace rather
  than letting one scalar stand in for another.

The workspace-bound HTTP recovery/status path is intentionally not a detail,
list or roster read. The PostgreSQL cutover fixture exercises quarantine, recovery and reactivation through the real store as the app role, including stale revision, wrong actor, wrong workspace and hidden task checks. This is not an HTTP end-to-end test.
Existing workspace-access tool callers without a bound workspace still fail
closed for hidden scopes. Direct SQL grants on the pre-existing governance
functions and concurrent changes between preflight and command also need
review if permanent department membership must be enforced on all SQL calls.

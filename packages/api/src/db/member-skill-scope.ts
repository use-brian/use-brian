/** Member-facing skill rows, files and proposals. [COMP:api/skill-store] */
// Applied to the member library and its direct row/file/approval entry points.
export const MEMBER_SKILL_SCOPE = `member_operation_scope_allows(workspace_id,sensitivity,'{}'::text[],false)
  AND (scope_revision_id IS NULL OR EXISTS (
    SELECT 1 FROM workspace_skill_scope_revisions sr
    WHERE sr.id=workspace_skills.scope_revision_id AND sr.skill_id=workspace_skills.id AND NOT sr.scope_held
      AND (sr.user_id IS NULL OR sr.user_id=nullif(current_setting('app.current_user_id',true),'')::uuid)
      AND (sr.assistant_id IS NULL OR EXISTS (SELECT 1 FROM assistants a WHERE a.id=sr.assistant_id))
      AND member_operation_scope_allows(sr.workspace_id,sr.sensitivity,sr.compartments,false)
      AND NOT EXISTS (SELECT 1 FROM unnest(sr.project_ids) required(id)
        WHERE NOT EXISTS (SELECT 1 FROM workspace_projects p WHERE p.id=required.id AND p.workspace_id=sr.workspace_id))
  ))`

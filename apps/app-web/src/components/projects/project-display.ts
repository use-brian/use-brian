import type { ContextProject } from "@/lib/api/context-scopes";

/** Same Page destinations in the sidebar and recording preflight. */
export function canWriteProjectPage(project: ContextProject): boolean {
  return !project.browseOnly && project.status === "active" && project.shared?.status === "active"
    && (project.shared.myRole === "owner" || project.shared.myRole === "participant");
}

/** Disambiguate same-name Projects without changing their names or routes. */
export function projectDisplayName(project: Pick<ContextProject, "name" | "departmentName">): string {
  return project.departmentName ? `${project.name} · ${project.departmentName}` : project.name;
}

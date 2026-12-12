import type { ContextProject } from "@/lib/api/context-scopes";

/** Disambiguate same-name Projects without changing their names or routes. */
export function projectDisplayName(project: Pick<ContextProject, "name" | "departmentName">): string {
  return project.departmentName ? `${project.name} · ${project.departmentName}` : project.name;
}

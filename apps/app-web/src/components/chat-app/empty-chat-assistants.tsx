"use client";

import type { StudioAssistantSummary } from "@/lib/api/studio";
import Link from "next/link";
import { lazy, Suspense, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { format, useT } from "@/lib/i18n/client";
import { organizationHref } from "@/lib/organization-navigation";
import { useWorkspaceContext } from "@/lib/workspace-context";

const CreateAssistant = lazy(async () => ({
  default: (await import("@/app/w/[workspaceId]/studio/assistants/create-assistant-modal")).CreateAssistantModal,
}));

/** Used after a successful directory or chat roster read finds no eligible assistant. */
export function EmptyChatAssistants({ workspaceId, sharedChat = false, onCreated }: {
  workspaceId: string;
  sharedChat?: boolean;
  onCreated: (assistant: StudioAssistantSummary) => void;
}) {
  const t = useT();
  const workspace = useWorkspaceContext();
  const [creating, setCreating] = useState(false);
  if (workspace.workspaceId !== workspaceId || workspace.membershipConfirmed === false) return null;
  const canCreate = workspace.role === "owner" || workspace.role === "admin";

  return (
    <div className="mt-3 flex max-w-md flex-col items-center gap-2 text-sm">
      {canCreate ? (
        <>
          <Button type="button" variant="outline" onClick={() => setCreating(true)}>
            {t.studioPage.assistants.createTitle}
          </Button>
          {creating && (
            <Suspense fallback={null}>
              <CreateAssistant workspaceId={workspaceId}
                initialClearance={workspace.clearance === "public" ? "public" : "internal"}
                workspacePlacementOnly={sharedChat}
                onClose={() => setCreating(false)}
                onCreated={assistant => { setCreating(false); onCreated(assistant); }} />
            </Suspense>
          )}
        </>
      ) : (
        <>
          <p className="text-balance text-muted-foreground">
            {format(t.chatApp.askAdminForAssistant, { clearance: t.manage.sensitivity[workspace.clearance] })}
          </p>
          <Link className={buttonVariants({ variant: "outline" })}
            href={organizationHref(workspaceId, "people")}>
            {t.chatApp.viewWorkspaceMembers}
          </Link>
        </>
      )}
    </div>
  );
}

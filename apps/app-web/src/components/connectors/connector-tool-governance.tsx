"use client";

/** Connector tool policies in Studio and Feed. [COMP:app-web/connector-tool-governance] */
import { useEffect, useState } from "react";
import { OFFICIAL_CONNECTOR_TOOLS } from "@use-brian/shared/builtin-connectors";
import { useT } from "@/lib/i18n/client";
import { authFetch } from "@/lib/auth-fetch";
import { publicRuntimeConfig } from "@/lib/runtime-public-config";
import { ConnectorToolList, type ConnectorToolListItem, type ToolPolicy } from "./connector-tool-list";

const API_URL = publicRuntimeConfig().apiUrl ?? "";

type ToolListProps = {
  connectorId: string;
  tools: ConnectorToolListItem[];
  loading?: boolean;
};

type WorkspacePolicyProps = ToolListProps & {
  workspaceId?: string | null;
  instanceId?: string;
  onPolicyError?: () => void;
  onPolicySaved?: () => void;
};

export function ConnectorToolGovernance({
  scope,
  onPolicyChange,
  readOnly,
  unavailable,
  ...props
}: WorkspacePolicyProps & {
  scope?: string;
  readOnly?: boolean;
  unavailable?: boolean;
  onPolicyChange: (name: string, policy: ToolPolicy) => void;
}) {
  const t = useT();
  if (unavailable) return <p className="text-xs text-muted-foreground">{t.feedPage.actionPermissions.loadError}</p>;
  if (scope === "team-native") {
    return <WorkspaceConnectorToolList key={`${props.workspaceId}/${props.instanceId}`} {...props} />;
  }
  return <>
    {readOnly && <p className="mb-2 text-xs text-muted-foreground">{t.connectorToolList.connectionOwnerPolicy}</p>}
    <ConnectorToolList connectorId={props.connectorId} tools={props.tools} loading={props.loading} policyDisabled={readOnly} onPolicyChange={onPolicyChange} />
  </>;
}

/** Workspace instances use the clearance-gated workspace policy for every caller. */
export function WorkspaceConnectorToolList({
  workspaceId, instanceId, connectorId, tools, loading, onPolicyError, onPolicySaved,
}: WorkspacePolicyProps) {
  const path = workspaceId && instanceId
    ? `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/connectors/${encodeURIComponent(instanceId)}`
    : null;
  const [policies, setPolicies] = useState<Record<string, ToolPolicy> | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!path) return;
    let current = true;
    authFetch(`${path}/tool-policies`)
      .then(async response => {
        if (!response.ok) return;
        const data = await response.json() as { policies: { toolName: string; policy: ToolPolicy }[] };
        if (current) setPolicies(Object.fromEntries(data.policies.map(p => [p.toolName, p.policy])));
      })
      .catch(() => { if (current) setPolicies(null); });
    return () => { current = false; };
  }, [path]);

  async function save(toolName: string, policy: ToolPolicy) {
    if (!path || !policies || saving) return;
    setSaving(true);
    try {
      const response = await authFetch(`${path}/tools/${encodeURIComponent(toolName)}/policy`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ policy }),
      });
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) setPolicies(null);
        onPolicyError?.();
        return;
      }
      setPolicies({ ...policies, [toolName]: policy });
      onPolicySaved?.();
    } catch {
      onPolicyError?.();
    } finally {
      setSaving(false);
    }
  }

  const registry = OFFICIAL_CONNECTOR_TOOLS[connectorId] ?? [];
  const workspaceTools = tools.map(tool => ({
    ...tool,
    currentPolicy: policies && (
      policies[tool.name] ?? tool.defaultPolicy ?? registry.find(entry => entry.name === tool.name)?.defaultPolicy ?? "ask"
    ),
    minStrictness: undefined,
  }));
  return <ConnectorToolList
    connectorId={connectorId}
    tools={workspaceTools}
    loading={loading}
    policyDisabled={!path || policies === null || saving}
    onPolicyChange={save}
  />;
}

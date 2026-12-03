import type { ChannelPipelineParams } from './channel-pipeline.js'

// The route selects tools between these projections; keep option reads in turn order.
export type ChannelModelServices = Pick<ChannelPipelineParams,
  | 'provider'
  | 'configuredProviders'
  | 'resolveWorkspaceCustomLlm'
  | 'publishSessionEvent'
  | 'systemPrompt'
>

export function channelModelServices(options: ChannelModelServices) {
  return {
    provider: options.provider,
    configuredProviders: options.configuredProviders,
    resolveWorkspaceCustomLlm: options.resolveWorkspaceCustomLlm,
    publishSessionEvent: options.publishSessionEvent,
    systemPrompt: options.systemPrompt,
  }
}

export type ChannelStoreServices = Pick<ChannelPipelineParams,
  | 'memoryStore'
  | 'usageStore'
  | 'checkCreditBudget'
  | 'analytics'
  | 'connectorStore'
  | 'mcpSettingsStore'
  | 'assistantConnectorStore'
  | 'connectorGrantStore'
  | 'connectorInstanceStore'
  | 'knowledgeStore'
  | 'knowledgeCaptureRuleStore'
  | 'gdriveFilesStore'
  | 'workspaceFilesStore'
  | 'artifactPromoter'
  | 'skillStore'
  | 'workflowStore'
  | 'workspaceSkillStore'
  | 'workspaceSkillEnablementStore'
  | 'workspaceSkillFilesStore'
  | 'workerManager'
  | 'episodicStore'
  | 'sessionStateStore'
  | 'crmEmailDraftStore'
  | 'capabilityStore'
>

export function channelStoreServices(options: ChannelStoreServices) {
  return {
    memoryStore: options.memoryStore,
    usageStore: options.usageStore,
    checkCreditBudget: options.checkCreditBudget,
    analytics: options.analytics,
    connectorStore: options.connectorStore,
    mcpSettingsStore: options.mcpSettingsStore,
    assistantConnectorStore: options.assistantConnectorStore,
    connectorGrantStore: options.connectorGrantStore,
    connectorInstanceStore: options.connectorInstanceStore,
    knowledgeStore: options.knowledgeStore,
    knowledgeCaptureRuleStore: options.knowledgeCaptureRuleStore,
    gdriveFilesStore: options.gdriveFilesStore,
    workspaceFilesStore: options.workspaceFilesStore,
    artifactPromoter: options.artifactPromoter ?? null,
    skillStore: options.skillStore,
    workflowStore: options.workflowStore,
    workspaceSkillStore: options.workspaceSkillStore,
    workspaceSkillEnablementStore: options.workspaceSkillEnablementStore,
    workspaceSkillFilesStore: options.workspaceSkillFilesStore,
    workerManager: options.workerManager,
    episodicStore: options.episodicStore,
    sessionStateStore: options.sessionStateStore,
    crmEmailDraftStore: options.crmEmailDraftStore,
    capabilityStore: options.capabilityStore,
  }
}

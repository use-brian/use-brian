// NOTE: env.js is intentionally NOT re-exported here. This barrel ('.') is the
// CLIENT-SAFE / OPEN public surface — it must never pull in `env.ts`, which reads
// `process.env` (60+ secrets). Server code that needs `getEnv()`/`Env` imports the
// closed `@use-brian/shared-server` package (which re-exports this barrel + env).
// This split is load-bearing for the OSS extraction (the open package ships no
// secrets); `@use-brian/shared-server` stays in the platform, not the submodule.
// See packages/shared/CLAUDE.md → "Subpath exports".
export * from './workflow-limits.js'
export * from './transcript-format.js'
export * from './conversation-visibility.js'
export * from './transcript-citations.js'
export * from './recording-anchor.js'
export * from './live-recording.js'
export * from './live-interaction.js'
export * from './connector-registry.js'
export * from './builtin-connectors.js'
export * from './browser-extension-build.js'
export * from './tool-display-names.js'
export * from './follow-ups.js'
export * from './control-tags.js'
export * from './delivery-sanitize.js'
export * from './host-observation.js'
export * from './app-types.js'
export * from './channel-identity.js'
export * from './mini-apps.js'
export * from './home-app-tool-config.js'
export * from './workspace-modules.js'
export * from './application-platform.js'
export * from './locales.js'
export * from './emoji-reactions.js'
export * from './page-icon.js'
export * from './table-column-width.js'
export * from './doc-theme/index.js'
export * from './brand/index.js'
export * from './ingest-append-contract.js'
export * from './graph-communities.js'
export * from './assistant-charter.js'
export * from './assistant-profiles.js'
export * from './deployment-capabilities.js'
export * from './skill-groups.js'

/**
 * Sentinel assistant ID used for app-level (L1) tool policies.
 * L1 rows in mcp_tool_settings use this instead of a real assistant ID
 * so they never collide with assistant-level (L2) rows.
 */
export const APP_LEVEL_ASSISTANT_ID = '00000000-0000-0000-0000-000000000000'

export * from './feed-composition.js'
export * from './feed-capabilities.js'
export * from './feed-copy.js'
export * from './campaigns.js'
export * from './workspace-access.js'
export * from './workspace-access-mode.js'
export * from './department-isolation-coverage.js'
export * from './workspace-search.js'

export * from './feed-linkedin.js'
export { feedLinkedInPayloadSchema, feedLinkedInCloudRequestSchema, type FeedLinkedInCloudRequest } from './feed-linkedin-cloud.js'
export {CaptureConfigurationSchema,EngineeringCaptureReceiptSchema,EngineeringHistoryQuerySchema,EngineeringHistoryCommandSchema,
 type CaptureConfiguration,type EngineeringCaptureReceipt,type EngineeringHistoryQuery,type EngineeringHistoryCommand} from './engineering-history.js'

export type { AttendedConnectorSetupInput, ManagedApplication, ManagedGrant, ManagedCredential, ManagedSchema, ManagedSource, ApplicationManagementOverview, ApplicationManagementCommand, ManagementReview, ManagementGovernanceCatalog, ApplicationManagementResult } from './application-management.js'

/** Page media uses Multer, which rejects a file as soon as it reaches this size. */
export const DOC_FILE_LIMIT_BYTES = 20 * 1024 * 1024

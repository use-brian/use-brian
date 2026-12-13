/**
 * Human-readable display names for tools shown in confirmation prompts.
 *
 * Used by Telegram, Slack, Feishu/Lark, and web routes when asking users to approve
 * a tool action. Maps internal camelCase tool names to short, plain
 * English descriptions so users see "Create calendar event" instead of
 * "googleCalendarCreateEvent".
 */

/**
 * Exported so the coverage rule can be asserted in a unit test rather than
 * only by the file-grepping `pnpm check` invariant
 * (`invariants/connector-registry` → no-display-name). Read it, never mutate
 * it; `getToolDisplayName` is the accessor.
 */
export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  discoverAvailableTools: 'Check available tools',
  loadAvailableTools: 'Load available tools',
  readChatHistory: 'Check chat history',
  requestConversationContext: 'Check chat history',

  // Google Maps
  googleMapsSearchPlaces: 'Search Google Maps',
  googleMapsLookupWeather: 'Check Google Maps weather',
  googleMapsComputeRoute: 'Compute Google Maps route',

  // Google Calendar
  googleCalendarListCalendars: 'List calendars',
  googleCalendarListEventColors: 'List calendar event colours',
  googleCalendarListEvents: 'List calendar events',
  googleCalendarGetEvent: 'View calendar event',
  googleCalendarQueryFreeBusy: 'Check calendar availability',
  googleCalendarCreateEvent: 'Create calendar event',
  googleCalendarUpdateEvent: 'Update calendar event',
  googleCalendarDeleteEvent: 'Delete calendar event',

  // Gmail
  gmailListMessages: 'List emails',
  gmailGetMessage: 'Read email',
  gmailSendMessage: 'Send email',

  // Google Drive
  googleDriveListFiles: 'List Drive files',
  googleDriveGetFile: 'View Drive file info',
  googleDriveGetFileContent: 'Read Drive file',
  googleDriveCreateFile: 'Create Drive file',
  googleDriveUpdateFile: 'Update Drive file',

  // Google Docs
  googleDocsGetContent: 'Read Google Doc',
  googleDocsAppendText: 'Append to Google Doc',
  googleDocsReplaceText: 'Find & replace in Google Doc',
  googleDocsCreate: 'Create Google Doc',

  // Google Sheets
  googleSheetsGetInfo: 'View spreadsheet info',
  googleSheetsReadRange: 'Read spreadsheet data',
  googleSheetsWriteRange: 'Write to spreadsheet',
  googleSheetsAppendRows: 'Append rows to spreadsheet',
  googleSheetsCreate: 'Create Google Sheet',
  googleSheetsFormat: 'Format spreadsheet',
  googleSheetsBatchUpdate: 'Apply spreadsheet changes',

  // Google Slides
  googleSlidesGetPresentation: 'View presentation',
  googleSlidesGetSlideContent: 'Read slide content',
  googleSlidesGetThumbnail: 'Preview slide',
  googleSlidesCreateSlide: 'Create slide',
  googleSlidesUpdateSlideContent: 'Edit slide text',
  googleSlidesInsertImage: 'Insert image on slide',
  googleSlidesDeleteSlide: 'Delete slide',
  googleSlidesReorderSlides: 'Reorder slides',
  googleSlidesDuplicateSlide: 'Duplicate slide',
  googleSlidesBatchUpdate: 'Apply slides changes',
  googleSlidesCreatePresentation: 'Create Google Slides presentation',

  // Google Drive — local index of files the assistant created
  findGDriveFiles: 'Search my Google Drive files',

  // Notion
  notionSearch: 'Search Notion',
  notionGetPage: 'Read Notion page',
  notionGetDatabase: 'View Notion database',
  notionQueryDatabase: 'Query Notion database',
  notionCreatePage: 'Create Notion page',
  notionUpdatePage: 'Update Notion page',
  notionAppendBlocks: 'Append to Notion page',

  // GitHub
  githubSearchRepositories: 'Search GitHub repos',
  githubGetRepository: 'View GitHub repo',
  githubListIssues: 'List GitHub issues',
  githubGetIssue: 'View GitHub issue',
  githubListPullRequests: 'List pull requests',
  githubGetPullRequest: 'View pull request',
  githubCreateIssue: 'Create GitHub issue',
  githubCreateIssueComment: 'Comment on GitHub issue',
  githubGetFileContents: 'Read GitHub file',
  githubWriteFile: 'Write GitHub file',

  // Fathom
  fathomListMeetings: 'List Fathom meetings',
  fathomGetMeeting: 'View Fathom meeting',
  fathomGetTranscript: 'Read meeting transcript',
  fathomGetSummary: 'Read meeting summary',

  // Shopify
  shopifyGetShop: 'View store info',
  shopifyListProducts: 'List products',
  shopifyGetProduct: 'View product',
  shopifyListOrders: 'List orders',
  shopifyGetOrder: 'View order',
  shopifySearchCustomers: 'Search customers',
  shopifyGetCustomer: 'View customer',
  shopifyGetInventoryLevels: 'Check inventory',
  shopifyListCollections: 'List collections',
  shopifyListDraftOrders: 'List draft orders',
  shopifyListDiscounts: 'List discount codes',
  shopifyListAbandonedCheckouts: 'List abandoned checkouts',
  shopifyGetPayoutsSummary: 'View payouts',
  shopifyListDisputes: 'List disputes',
  shopifyListContent: 'List store content',
  shopifySalesReport: 'Run sales report',
  shopifyStorefrontFunnel: 'Check storefront funnel',
  shopifyAnalyticsQuery: 'Query store analytics',
  shopifyPreviewCustomerSegment: 'Preview customer segment',
  shopifyUpdateProduct: 'Update product',
  shopifyCreateProduct: 'Create product',
  shopifyAddProductImage: 'Add product image',
  shopifySetProductPrice: 'Set product price',
  shopifyPublishProduct: 'Publish product',
  shopifySetProductMetafields: 'Set product metafields',
  shopifySetProductOptions: 'Rename product options',
  shopifyListThemes: 'List themes',
  shopifyListProductTemplates: 'List page templates',
  shopifyReadProductTemplate: 'Read page template',
  shopifyCreateProductTemplate: 'Create page template',
  shopifySetProductTemplate: 'Set page template',
  shopifyCreateDraftOrder: 'Create draft order',
  shopifySendDraftOrderInvoice: 'Send draft order invoice',
  shopifyAddTags: 'Add Shopify tags',
  shopifyUpdateCustomer: 'Update customer',
  shopifySetInventory: 'Set inventory',
  shopifyCreateFulfillment: 'Fulfill order',
  shopifyCreateDiscountCode: 'Create discount code',
  shopifyCreateCustomerSegment: 'Create customer segment',
  shopifyCreateContent: 'Create store content',
  shopifyCancelOrder: 'Cancel order',
  shopifyRefundOrder: 'Refund order',
  shopifyCompleteDraftOrder: 'Complete draft order',

  // WordPress managed content
  wordpressGetManagedPage: 'View managed WordPress page',
  wordpressUpdatePageText: 'Update WordPress page text',
  wordpressReplacePageImage: 'Replace WordPress page image',

  // Google Search Console (read-only)
  searchConsoleListSites: 'View Search Console properties',
  searchConsoleQuery: 'Query Search Console performance',
  searchConsoleInspectUrl: 'Inspect URL in Search Console',
  searchConsoleListSitemaps: 'List Search Console sitemaps',

  // Assistant Email (AgentMail) — the assistant's own mailbox
  agentmailSendMessage: 'Send email as the assistant',
  agentmailSearchThreads: 'Search the assistant\'s mailbox',
  agentmailCreateDraft: 'Draft email as the assistant',

  // Microsoft Teams (Graph) — read-only
  msTeamsListTeams: 'List Teams teams',
  msTeamsListChannels: 'List Teams channels',
  msTeamsReadChannelMessages: 'Read Teams channel messages',
  msTeamsReadThreadReplies: 'Read Teams thread replies',
  msTeamsListChats: 'List Teams chats',
  msTeamsReadChatMessages: 'Read Teams chat messages',
  msTeamsSearchMessages: 'Search Teams messages',
  msTeamsListMembers: 'List Teams members',
  msTeamsFindPerson: 'Find a person in Teams',

  // Company mailbox (IMAP/SMTP) — the user's own corporate mailbox
  imapSearchMessages: 'Search company mailbox',
  imapGetMessage: 'Read company email',
  imapSendMessage: 'Send email from company mailbox',
  imapSaveAttachment: 'Save email attachment',
  syncMailboxNow: 'Sync company mailbox now',
  searchEmailArchive: 'Search mailbox archive',
  previewMailboxContactImport: 'Preview mailbox contacts',
  importMailboxContacts: 'Import mailbox contacts',

  // Workspace files (Q3 / company-brain §10)
  fileWrite: 'Save workspace file',
  fileAppend: 'Append to workspace file',
  fileRead: 'Read workspace file',
  startFileUpload: 'Start file upload',
  getFileUploadParts: 'Get upload links',
  completeFileUpload: 'Finish file upload',
  abortFileUpload: 'Cancel file upload',
  getFileDownload: 'Download file',
  getRecordingDownload: 'Download recording',
  fileReadBytes: 'Download workspace file',
  saveChatMedia: 'Save archived attachment',
  fileSearch: 'Search workspace files',
  fileSetMeta: 'Update file metadata',
  fileDelete: 'Delete workspace file',
  saveFileToBrain: 'Save uploaded file to brain',
  saveFileBytes: 'Save file bytes to brain',
  sendFile: 'Send a file to the chat',
  renderPdf: 'Create a PDF file',
  getIngestApplication: 'Read an ingest application',
  retryIngestApplication: 'Retry an ingest application',

  listOfficeTemplates: 'Find published Office templates',
  createOfficeArtifact: 'Create an Office artifact',
  getOfficeClassification: 'Read Office protection',
  restrictOfficeClassification: 'Add Office protection',
  retryOfficeTemplateImport: 'Retry a template import',
  resumeOfficeGeneration: 'Resume an Office draft',
  restoreOfficeVersion: 'Restore Office version',
  assignOfficeComment: 'Assign Office comment',
  resolveOfficeComment: 'Resolve Office comment',
  exportOfficeArtifact: 'Export Office file',
  changeOfficeLifecycle: 'Change Office lifecycle',
  cancelOfficeJob: 'Cancel Office work',
  applyOfficeCommands: 'Apply Office commands',
  getOfficeHistory: 'Read Office history',
  getOfficeComments: 'Read Office comments',
  getOfficeSuggestions: 'Read Office suggestions',
  listOfficeArtifacts: 'Find Office artifacts',
  getOfficeArtifact: 'Read an Office artifact',
  reviseOfficeArtifact: 'Revise an Office artifact',
  openPdfEditingSession: 'Open a PDF editing session',
  placePdfSignature: 'Place a PDF signature',
  listDocumentExtractionConnectors: 'List structured PDF connectors',
  prepareDocumentExtraction: 'Prepare structured PDF extraction',
  startDocumentExtraction: 'Start structured PDF extraction',
  readDocumentExtraction: 'Read structured PDF evidence',
  proposeOfficeEvidenceFill: 'Propose source-linked worksheet values',

  // Brand (docs/architecture/features/brand.md)
  getBrand: 'Read the brand record',
  updateBrandDraft: 'Propose a brand change',

  // Computer use (docs/architecture/engine/computer-use.md)
  browserNavigate: 'Open a page in the browser',
  browserOpenTab: 'Open a new browser tab',
  browserListTabs: 'List browser tabs',
  browserSwitchTab: 'Switch browser tabs',
  browserCloseTab: 'Close a browser tab',
  browserDiscardTask: 'Stop and discard a browser task',
  browserSnapshot: 'Look at the browser page',
  browserClick: 'Click in the browser',
  browserFillReference: 'Protected browser fill',
  browserType: 'Type in the browser',
  browserFillForm: 'Fill a form in the browser',
  browserDownloads: 'List browser downloads',
  browserReadDownload: 'Read a browser download',
  browserUploadFile: 'Upload a workspace file in the browser',
  browserCurrentUrl: 'Check the browser address',
  browserReadPage: 'Read a page in the browser',
  runBrowserSkill: 'Run a browser skill',
  saveBrowserSkill: 'Save a browser skill',
  listBrowserSkills: 'List browser skills',
  listBrowserProfiles: 'List browser profiles',
  classifyBrowserProfileDepartment: 'Change browser profile department',
  browserExplore: 'Explore a browsing flow',
  runPython: 'Run Python in the sandbox',
  loadFromWorkspace: 'Load a file into the sandbox',
  saveToWorkspace: 'Save a sandbox file to the workspace',

  // Knowledge base
  searchKnowledge: 'Search knowledge base',
  browseKnowledge: 'Browse knowledge base',
  readKnowledgeEntry: 'Read knowledge entry',
  addKnowledgeEntry: 'Add to knowledge base',

  // Scheduling
  createScheduledJob: 'Create scheduled reminder',
  updateScheduledJob: 'Update scheduled reminder',
  deleteScheduledJob: 'Delete scheduled reminder',

  // Inter-assistant
  askAssistant: 'Ask another assistant',
  listConnectedAssistants: 'List connected assistants',

  // Chat handoff
  shareCurrentWorkToWorkspace: 'Share current work to workspace',

  // Q5 Views (§16)
  renderView: 'Render a view',
  saveView: 'Save view',

  // Doc pages
  findPage: 'Find a doc page',

  // Workspace skills
  updateViewedSkill: 'Update workspace skill',
  updateBrainEntry: 'Edit Brain entry',
  findEditableBrainEntries: 'Find Brain entries',
}

/**
 * Get a human-readable display name for a tool.
 * Falls back to converting camelCase to spaced words if not in the map.
 */
export function getToolDisplayName(toolName: string): string {
  if (TOOL_DISPLAY_NAMES[toolName]) return TOOL_DISPLAY_NAMES[toolName]

  // Fallback: convert camelCase to "Camel case" (e.g. "mcp_someAction" → "Mcp some action")
  return toolName
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/^./, (c) => c.toUpperCase())
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase())
}

// ── Tool timeline helpers (Telegram/Slack status messages) ────

/**
 * Status-message form of tool names — present participle ("Saving to memory")
 * for use in tool timeline UIs (Telegram edit-in-place, Slack status).
 */
const TOOL_STATUS_NAMES: Record<string, string> = {
  discoverAvailableTools: 'Checking available tools',
  loadAvailableTools: 'Loading available tools',
  readChatHistory: 'Checking chat history',
  requestConversationContext: 'Checking chat history',
  saveMemory: 'Saving to memory',
  updateViewedSkill: 'Updating workspace skill',
  getMemory: 'Recalling memories',
  webSearch: 'Searching the web',
  googleMapsSearchPlaces: 'Searching Google Maps',
  googleMapsLookupWeather: 'Checking weather',
  googleMapsComputeRoute: 'Computing a route',
  urlReader: 'Reading a page',
  mcp_search: 'Searching tools',
  mcp_call: 'Using a tool',
  spawnWorker: 'Delegating research',
  scheduleCron: 'Setting a reminder',
  listCrons: 'Checking reminders',
  deleteCron: 'Removing a reminder',
  updateCron: 'Updating a reminder',
  notionSearch: 'Searching Notion',
  notionCreatePage: 'Creating a Notion page',
  useSkill: 'Using a skill',
  shareCurrentWorkToWorkspace: 'Creating a workspace chat',
  readCurrentSlackThread: 'Reading the Slack thread',
  // Browser / computer-use. These are fallbacks before the input arrives;
  // `describeToolInput` overrides the URL-carrying ones with the page host
  // ("Browsing news.ycombinator.com") so the timeline says WHERE, not just WHAT.
  browserNavigate: 'Opening a page',
  browserOpenTab: 'Opening a new tab',
  browserListTabs: 'Listing browser tabs',
  browserSwitchTab: 'Switching browser tabs',
  browserCloseTab: 'Closing a browser tab',
  browserDiscardTask: 'Stopping and discarding a browser task',
  browserReadPage: 'Reading a page',
  browserClick: 'Clicking in the browser',
  browserType: 'Typing in the browser',
  browserFillForm: 'Filling a form in the browser',
  browserDownloads: 'Listing browser downloads',
  browserReadDownload: 'Reading a browser download',
  browserUploadFile: 'Uploading a workspace file in the browser',
  browserSnapshot: 'Reading the page',
  browserCurrentUrl: 'Checking the page',
  runBrowserSkill: 'Running a browser task',
  saveBrowserSkill: 'Saving a browser skill',
  browserExplore: 'Exploring the web',
}

/** Curated activity label for a user-facing recap. Unknown tool names stay private. */
export function knownToolActivity(name: string): string | undefined {
  if (Object.hasOwn(TOOL_STATUS_NAMES, name)) return TOOL_STATUS_NAMES[name]
  if (Object.hasOwn(TOOL_DISPLAY_NAMES, name)) return TOOL_DISPLAY_NAMES[name]
  return undefined
}

/**
 * Get a human-readable status message for a tool (present participle form).
 * Used in Telegram/Slack tool timeline UIs. Falls back to title-casing the name.
 */
export function humanizeToolName(name: string): string {
  return TOOL_STATUS_NAMES[name] ?? name.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim()
}

/**
 * Produce a more descriptive status line from a tool's input.
 * Returns undefined if no meaningful description can be derived.
 */
export function describeToolInput(name: string, input: Record<string, unknown>): string | undefined {
  if (name === 'webSearch') {
    const q = input.query as string | undefined
    return q ? `Searching "${q}"` : undefined
  }
  if (name === 'googleMapsSearchPlaces') {
    const query = input.query as string | undefined
    return query ? `Searching Google Maps for "${query}"` : undefined
  }
  if (name === 'urlReader') {
    const url = input.url as string | undefined
    if (url) {
      try { return `Reading ${new URL(url).hostname.replace(/^www\./, '')}` } catch { return undefined }
    }
  }
  // Browser tools: show WHICH page. Only navigate/read carry a URL in their
  // input — click/type/snapshot act on the current page and keep the status
  // label (see TOOL_STATUS_NAMES). Mirrors the urlReader host rendering.
  if (name === 'browserNavigate') {
    const url = input.url as string | undefined
    if (url) {
      try { return `Browsing ${new URL(url).hostname.replace(/^www\./, '')}` } catch { return undefined }
    }
  }
  if (name === 'browserReadPage') {
    const url = input.url as string | undefined
    if (url) {
      try { return `Reading ${new URL(url).hostname.replace(/^www\./, '')}` } catch { return undefined }
    }
  }
  if (name === 'mcp_call') {
    const tool = input.tool as string | undefined
    if (tool) return tool.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
  }
  if (name === 'spawnWorker') {
    const prompt = input.prompt as string | undefined
    if (prompt) {
      const first = prompt.split(/[.\n]/)[0].trim()
      return first.length > 50 ? first.slice(0, 47) + '...' : first
    }
  }
  if (name === 'notionSearch') {
    const q = input.query as string | undefined
    return q ? `Searching Notion for "${q}"` : undefined
  }
  return undefined
}

// ── Confirmation input formatting ────────────────────────────

/** Fields to hide from confirmation prompts (IDs, internal identifiers). */
const HIDDEN_FIELDS = new Set([
  'taskId', 'eventId', 'messageId', 'pageId', 'databaseId', 'fileId',
  'issueNumber', 'pullNumber', 'commentId', 'blockId', 'entryId',
])

/** Human-friendly labels for camelCase field names. */
const FIELD_LABELS: Record<string, string> = {
  currentTitle: 'Title',
  title: 'Title',
  taskListId: 'Task list',
  status: 'Status',
  notes: 'Notes',
  due: 'Due',
  name: 'Name',
  summary: 'Summary',
  description: 'Description',
  query: 'Query',
  responseStatus: 'RSVP',
  subject: 'Subject',
  body: 'Body',
  to: 'To',
  cc: 'Cc',
  bcc: 'Bcc',
  parent: 'Parent',
}

export type ConfirmationPreviewField = {
  label: string
  value: string
}

/** Human-readable projection of one frozen tool input. Never parsed back. */
export type ConfirmationPreview = {
  fields: ConfirmationPreviewField[]
}

function confirmationFieldLabel(key: string): string {
  return FIELD_LABELS[key]
    ?? key
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .replace(/^./, (c) => c.toUpperCase())
}

function indent(text: string): string {
  return text.split('\n').map((line) => `  ${line}`).join('\n')
}

function confirmationValue(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (value === null) return 'None'
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None'
    if (value.every((item) => typeof item === 'string')) return value.join(', ')
    return value
      .map((item, index) => {
        const rendered = confirmationValue(item, depth + 1)
        return rendered.includes('\n')
          ? `${index + 1}.\n${indent(rendered)}`
          : `${index + 1}. ${rendered}`
      })
      .join('\n')
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
    if (entries.length === 0) return 'None'
    if (depth >= 4) return 'See technical details'
    return entries
      .map(([key, child]) => {
        const rendered = confirmationValue(child, depth + 1)
        return rendered.includes('\n')
          ? `${confirmationFieldLabel(key)}:\n${indent(rendered)}`
          : `${confirmationFieldLabel(key)}: ${rendered}`
      })
      .join('\n')
  }
  return String(value)
}

/**
 * Derive a readable, structured view from exact tool arguments. This is a
 * one-way presentation projection; callers must retain and execute `input`.
 */
export function buildConfirmationPreview(
  input: Record<string, unknown>,
): ConfirmationPreview {
  const entries = Object.entries(input)
    .filter(([key, value]) => value !== undefined && !HIDDEN_FIELDS.has(key))
  const priority = ['currentTitle', 'title', 'name', 'summary', 'description', 'status', 'notes']
  entries.sort((a, b) => {
    const ai = priority.indexOf(a[0])
    const bi = priority.indexOf(b[0])
    if (ai !== -1 && bi !== -1) return ai - bi
    if (ai !== -1) return -1
    if (bi !== -1) return 1
    return 0
  })
  return {
    fields: entries.map(([key, value]) => ({
      label: confirmationFieldLabel(key),
      value: confirmationValue(value),
    })),
  }
}

/**
 * Sort and format tool input entries for a confirmation prompt.
 *
 * Human-readable fields (title, name, summary) are sorted first so users
 * see what matters before IDs. Internal ID fields are hidden. Field names
 * are converted to human-friendly labels. Used by all channel routes
 * (Telegram, Slack, Feishu/Lark, WhatsApp) for consistent confirmation prompts.
 *
 * @param input   - The tool input object.
 * @param bullet  - Prefix for each line (default `"• "`).
 * @returns Array of formatted lines, e.g. `["• Title: Draft newsletter", "• Task list: @default"]`.
 *          Empty array if input is empty.
 */
export function formatConfirmationInput(
  input: Record<string, unknown>,
  bullet = '• ',
): string[] {
  return buildConfirmationPreview(input).fields.map(({ label, value }) => {
    const rendered = value.includes('\n') ? `\n${indent(value)}` : ` ${value}`
    return `${bullet}${label}:${rendered}`
  })
}

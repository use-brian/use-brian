# Workspace plugins and Page recordings

This is a first v2 port, not a v1 data importer or a drop-in API adapter. Set `DATABASE_URL` and start the Go API. An administrator installs apps from **Plugins**. New workspaces start with no plugins. Each installed app opens from the sidebar, contributes workflow actions and serves MCP at `/api/workspaces/{workspace}/mcp/{id}`. Use **Plugins → MCP tools** for the installed catalog, or `GET /api/workspaces/{workspace}/actions` for exact fields. Uninstall hides the app and blocks its tools, retaining local data for reinstall.

| ID | Tools added | What to try |
| --- | ---: | --- |
| `feed` | 13 | Create a campaign and a linked post with a channel. Submit for review, return with feedback or approve, then mark an externally published post. |
| `memory` | 5 | Save a fact, source and title, search, edit or retract it. |
| `brain` | 6 | Create a knowledge entry. **All sources** combines visible entries with installed Memory and Knowledge Graph records. |
| `graph` | 9 | Create two typed entities, then a labeled directed relationship. Open an entity to see its incoming and outgoing connections. |
| `skills` | 8 | Write a skill or import Markdown/text. Review and enable it before retrieving instructions with `useSkill`. |
| `page` | 6 additional | Record or upload audio, optionally capture live text, search saved transcripts, play audio and append the text to a Page. These are not a separate installation. |
| `google` | 35 | Open Google Workspace and choose a Calendar, Drive, Docs, Sheets, Slides or Gmail action. |
| `shopify` | 16 | Inspect the store, products, collections, orders, customers, inventory, discounts and sales or use the supported product, tagging and draft-order writes. |

## Local data and workflows

Library creates take `title` and an optional `tag` from the caller's available audiences. A workflow inherits its run's audience. Updates and state changes take the returned `id` and `expectedVersion`. Edits are revisioned. Use `offset` for the next 20 search results. Searches match substrings in the title, text or source, not semantic similarity. Retracting or archiving hides the entry from active results, not previously saved revisions or workflow history. Cross-record links require the same workspace and audience. A team member who can access a record can edit it; Feed review is an editorial state, not a separate reviewer authorization system.

- **Feed:** `saveCampaign` → `createFeedDraft` with `campaignId` → `submitFeedDraft` → `reviewFeedDraft` with `state: "approved"` or `"draft"` and optional `review`. `confirmFeedPost` records that publishing occurred elsewhere. Editing resets approval. The port does not publish to social accounts, schedule campaigns, track attribution or import the v1 editorial learning system.
- **Memory and Brain:** `saveMemory` and `addKnowledgeEntry` take `title`, `text` and optional `source`. `searchBrain` searches only currently installed sources and only visible audiences. `getMemory` and `readKnowledgeEntry` take `id` and optional `version`. There is no automatic chat injection, embedding index or background consolidation.
- **Graph:** `createEntity` takes `title` and `entityType`. `createEdge` takes `title`, `fromId` and `toId`. `listEdges` can filter on `entityId`. This is explicit graph data, not automatic entity extraction or deduplication.
- **Skills:** `proposeSkill` saves `title` and `text`; `enableSkill` enables the reviewed revision. Edits disable it. Copy the record ID from the detail form. A workflow with `useSkill` followed by an Agent can map step 1's `text` to the Agent's `text` input. Skill content is data; it grants no tool permissions and is not executed as code. Shared skills are editable by others in that audience. Review them before use. No v1 resource bundles or native skill slash commands.

Example event for a personal workflow action after installing Memory:

```json
{"trigger":"message","action":"saveMemory","data":{"title":"Review format","text":"Start with a summary.","source":"Team handbook"}}
```

## Page → Recordings

Create a Page first. Open **Recordings → New recording**, choose the destination and check its audience. Obtain consent before recording. Record a microphone in a secure context (HTTPS or loopback), upload supported audio, or enter a transcript only. The optional live mode uses browser SpeechRecognition; it may transmit audio to the browser vendor. Availability and accuracy depend on the browser and locale. It is not a server transcription job. Review the text before saving. Closing during capture stops the microphone and discards unsaved audio.

`saveRecording` attaches metadata and a transcript (up to 256 KiB) to `pageId`. Audio accepts WebM, MP4, Ogg, MP3 or WAV, up to 128 immutable parts of 512 KiB each (64 MiB). `uploadRecordingPart` and `getRecordingDownload` use `recordingId` and a zero-based `part`. Retry a failed upload with identical bytes. Metadata is saved before chunks, so an interrupted upload can leave a partial recording. `listRecordings`, `searchRecording` and `readRecordingTranscript` check the linked Page's current audience and archive status. **Append transcript to Page** makes a separate, version-checked edit. Page restoration does not roll back attachments. No speaker diarization, automatic transcription of uploaded files, server-side live streaming or background reprocessing.

## Server-side connections

Set up workspace members first. Supply `BRIAN_PLUGIN_CONNECTIONS` to the Go process as a JSON object keyed by the exact workspace ID and member ID, not display names or audience tags. Example structure with placeholders:

```json
{
  "default": {
    "Alex": {
      "google": {"clientId":"<client>","clientSecret":"<secret>","refreshToken":"<refresh>","allowWrites":false},
      "shopify": {"shop":"example.myshopify.com","accessToken":"<token>","allowWrites":false}
    }
  }
}
```

Use a deployment secret store; never put real credentials in a workflow, frontend, test fixture or committed file. Restart the API after rotation. No credentials are shared by default, and there is no fallback to another member or workspace. Anonymous requests are denied. Use a personal audience for connected workflows to avoid leaking provider results to shared run history. Installing a plugin makes its schemas discoverable; it does not connect an account. OAuth consent and token provisioning happen outside this UI.

- [Google setup, scopes and supported inputs](../backend/plugins/cloud/google/README.md). An existing access token also works. Text-only Drive content and Gmail sends; partial advanced editor operations.
- [Shopify API version, scopes and report limits](../backend/plugins/cloud/shopify/README.md). Reports cover at most 100 matching orders, not net revenue. No refund, fulfillment or storefront publishing tools.

Start read-only. `allowWrites: true` enables the supported writes for that member and provider within upstream scopes, including workflows and model-selected calls. There is **no per-call approval step**. Restrict tool allowlists and do not run untrusted workflows with connected accounts. Workflow inputs and outputs can persist in history and be passed to configured models. Treat remote content as untrusted. A remote timeout, oversize result or crash after sending a write does not establish failure. Check the upstream service before retrying; external effects are not transactional or exactly-once.

## Scheduling and events vs. v1

V2 supports [automatic schedules and event filters](workflow-triggers.md) for plugin workflows. Save a `schedule` workflow to create a timer. A `message` or `webhook` producer still needs to select a workflow and provide the fields to match, such as channel, project, tags or text. Plain chat notes do not start one.

There are no automatic source subscriptions, reminders until acknowledgment, channel delivery targets, Page action buttons or event-based resumption. Timers are part of workflow definitions, not independent jobs.

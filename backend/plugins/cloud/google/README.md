# Google Workspace connector

`Tools()` describes 35 native tools. `Call(ctx, name, args, config)` executes one operation. The caller owns workspace, member and installation authorization, write confirmation, credential storage and registration. The connector does not start a login flow. Enable the relevant Google APIs and grant the connected account only the scopes required for the tools you expose.

Pass this JSON through trusted installation configuration, **not** tool arguments:

```json
{
  "accessToken": "<OAuth access token>",
  "clientId": "<optional OAuth client ID>",
  "clientSecret": "<optional OAuth client secret>",
  "refreshToken": "<optional OAuth refresh token>",
  "allowWrites": false
}
```

An access token alone works until expiration. With all three refresh fields, the connector obtains a token when missing or retries after HTTP 401, refreshing at most once per call. Refreshed tokens are not persisted or shared. Writes, including sending email, are denied by default before any request. `allowWrites` enables **all** supported mutations within the account's Google permissions; enforce finer policies before calling.

## Coverage

Inputs follow the v1 names listed in `Tools()`; unknown arguments are rejected. Results are Google API objects at the top level, not v1 `data` wrappers. `OutputSpec` describes useful fields, not every optional provider field. List tools return one page; pass `nextPageToken` as `pageToken` with the same filters.

| Family | Reads | Writes |
| --- | --- | --- |
| `googleCalendar` | `ListCalendars`, `ListEventColors`, `ListEvents`, `GetEvent`, `QueryFreeBusy` | `CreateEvent`, `UpdateEvent`, `DeleteEvent` |
| `googleDrive` | `ListFiles`, `GetFile`, `GetFileContent` | `CreateFile`, `UpdateFile` |
| `gmail` | `ListMessages`, `GetMessage` | `SendMessage` |
| `googleDocs` | `GetContent` | `Create`, `AppendText`, `ReplaceText` |
| `googleSheets` | `GetInfo`, `ReadRange` | `Create`, `WriteRange`, `AppendRows`, `Format` |
| `googleSlides` | `GetPresentation`, `GetSlideContent`, `GetThumbnail` | `CreatePresentation`, `CreateSlide`, `UpdateSlideContent`, `DuplicateSlide`, `ReorderSlides`, `DeleteSlide` |

- Calendar defaults to `primary`. Reuse the returned `timeMin` for subsequent pages. Free/busy returns busy intervals, not computed meeting suggestions. Colors are global. Mutations target the given event ID, not a computed recurrence scope. Attendees and recurrence are whole-list replacements. Delete returns `{"deleted":true}`.
- Drive content returns `{content, mimeType}` for UTF-8 text only. Native Docs/Slides default to plain text and Sheets to first-tab CSV. File uploads are text. For structured edits, use the editor tools.
- Gmail sends plain text, e.g. `gmailSendMessage` with `{"to":["person@example.com"],"subject":"Review","body":"Please review."}`. No attachments or HTML rendering. Message reads return the native MIME payload.
- Docs reads return structured content. Sheets range writes use `RAW` for literal values. Formatting supports header bolding, freezing, wrapping and auto-resizing. Slides supports text placeholders and top-level shapes, not images or arbitrary batch requests. Example: `googleSlidesCreateSlide` with `{"presentationId":"deck-id","layout":"TITLE_AND_BODY","placeholders":{"TITLE":"Review","BODY":"Next steps"}}`.

## Operational boundaries

Only fixed HTTPS Google API and OAuth endpoints are used. No redirects or user-specified hosts. Each call has a 30-second overall deadline, 1 MiB argument budget, 8 KiB URL limit and 2 MiB per request/response body limit. Large documents, decks and emails may exceed these limits. Use narrow reads where possible. Errors omit URLs, upstream bodies and credentials. Do not log configuration, message contents or short-lived thumbnail URLs. Treat provider content as untrusted. A timeout or invalid response after a mutation does not prove failure; verify state before retrying, especially for email.

From `backend/`, run `go test -race ./plugins/cloud/google` and `go vet ./plugins/cloud/google`. Tests use a stub transport and require no credentials or network.

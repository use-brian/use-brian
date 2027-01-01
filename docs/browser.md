# Browser workflows

Browser lets workflows use the [Use Brian Browser Agent for Chrome](https://chromewebstore.google.com/detail/use-brian-browser-agent/nnmbbacnkekaoccmkmlfaghjaamgdpjn).
The Go API relays commands to the paired extension. Chrome opens workflow
tabs in your profile, with access to your existing website sessions.
There is no server-side browser or fallback.

## Connect Chrome

1. In the target workspace, open **Plugins**. An administrator can install
   **Browser** for that workspace. Install the extension in your chosen Chrome profile.
2. Select **Browser → Chrome → Connect Chrome**. This replaces the current
   pairing in that extension, including a previous v1 connection.
3. Automatic pairing works on `http://localhost` and `https://app.usebrian.ai`.
   Other hosts, including `127.0.0.1`, can use manual pairing. Open the
   extension's **Advanced connection**, copy the **Relay URL** and **Pairing code**
   from the app into the corresponding fields and select **Connect manually**.
   Keep the code private. It works once and expires in five minutes.
4. Leave Chrome running with an ordinary website open. When a workflow asks
   for control, review the request in Chrome. The extension's task approval
   settings apply. Use **Stop** to interrupt a task or **Disconnect** in the
   app to revoke the pairing.

Each pairing belongs to one workspace and member. Event metadata cannot
choose another member's connection. Before member setup, requests share the
workspace's local owner identity. Keep such deployments private to one user.
An extension can serve one workflow at a time. A busy or disconnected
extension fails the browser action. Uninstalling Browser revokes all
connections in that workspace.

## Read an article and save a summary

Install **Page**, configure a workflow model and connect Chrome. In
**Workflows**, ask the builder to read the URL in a message, summarize the
article in three sentences and save a Page with the article title and source
link. Check that the draft maps the text from `browserReadPage` to the Agent
and its summary to `renderPage`. Save the workflow as `article-to-page`.
In **Chat**, run the following command to create a real Page.

```text
/article-to-page {"url":"https://go.dev/blog/gopher"}
```

Check the action inputs and outputs in execution history and open the saved
summary in **Page**. Review a URL before running a workflow with it. The
browser can reach private sites and use signed-in sessions. Page content can
appear in run history, reach the configured model and be shared with the
audience of the resulting Page. Treat website text as untrusted input.

## Actions and data

| Actions | Behavior |
| --- | --- |
| `browserReadPage`, `browserNavigate` | Read a URL in a new task tab or navigate the current task tab. Return title, URL, tab ID, text, nodes, links and items. |
| `browserSnapshot`, `browserCurrentUrl` | Refresh references or return the current tab's URL, title and ID. Snapshots default to interactive controls. Use `full` for static text and headings. Pass `nextOffset` as `offset` until it is −1. |
| `browserClick`, `browserType`, `browserFillForm` | Activate a non-submitting control or draft changes using fresh references. Fill up to 50 distinct controls with `fill`, `select` or `check`. Keep credentials out of forms and workflow inputs. |
| `browserOpenTab`, `browserListTabs`, `browserSwitchTab`, `browserCloseTab` | Manage only tabs opened by this workflow. Use the returned `tabId`. |
| `browserDiscardTask` | End browser control for this workflow and release its task tabs. |
| `browserExplore` | With a workflow model, answer a question using up to three pages. The Agent can follow same-origin links offered by the extension. Returns text and sources. |

There is no v2 domain allowlist at server, workspace or workflow level.
Supply HTTP or HTTPS URLs without embedded credentials. Chrome and the
extension still determine which pages they can control. Settings, extension
pages and the Chrome Web Store are protected.

Observations use Chrome's accessibility tree. A snapshot contains up to
150 nodes per page. `items` contains up to 100 named list items. `links`
contains eligible link hints from the extension on the current snapshot page.
Both arrays can be empty even on a rendered website. Guard indexed mappings
such as `1/links/0/ref` with a `notEmpty` branch. A new observation replaces
previous references. The extension protocol does not provide
`browserDownloads`, file transfer or protected credential filling to these workflows.

## Deployment and recovery

Use PostgreSQL for plugin installation and workflow history. The workspace
API supports GET for status, POST for pairing and DELETE for revocation at
`/api/workspaces/{workspace}/browser/connection`. Membership and configured
request signing apply. Forward WebSocket upgrades to `/api/browser/relay`,
preserving the extension origin. Use HTTPS and WSS for hosted deployments.
The release extension ID is the default. Set `BRIAN_BROWSER_EXTENSION_ID`
only for a custom extension build.

Pairing and reconnect grants live in memory on one API instance. A session
can reconnect for up to 24 hours. Pair again after expiration or an API
restart. The server releases browser control at the end of the run.
PostgreSQL retains completed iterations, but live tabs and references cannot
be restored. Begin a new browser session with a fresh URL.

The [offline evaluation fixture](../backend/testdata/browser-runtime/) uses
synthetic pages for historical regression tests only. Production deployments
do not require Playwright, Node.js or a server-side Chrome installation for Browser.
